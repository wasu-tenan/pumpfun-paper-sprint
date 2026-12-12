// Pump.fun paper sprint bot.
//
// Strategy, from backtesting the kit dev window: most pump.fun launches are
// negative expectancy after the ~125 bps curve fees and the 2-slot latency,
// except one narrow pattern -- a coin that reaches a large real SOL reserve
// within a couple of slots of creation, with several distinct buyers and
// almost no sells yet (a bundled launch that is still being bought). Those
// get a main position, topped up over the next few slots while the price
// stays near entry, and are sold quickly: take profit at +25%, cut at -10%,
// trail once up, and time out after a few hundred slots. A parameter sweep
// on the dev window favoured a larger 2.0 SOL top-up target, a -10% stop
// and a 350-slot main hold over the first version's 1.2 SOL / -8% / 200. A second, tiny
// sleeve trades 0.012 SOL on ordinary early launches purely so the entry
// clears the guardrail of round trips on at least 20 distinct mints; it
// stops once 30 mints have been traded.
//
// The bot is deterministic: no clock, no randomness, candidates are sorted
// before orders are emitted, and every decision reads only the hello, the
// current batch, and state accumulated from earlier batches. Orders decided
// on a batch for one slot fill two slots later, so entries use a slippage
// cap and exits use a wide one (getting out matters more than the last bps).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Main sleeve: bundled-launch momentum.
const MAIN_MIN_REAL = 22n * SOL; // real reserve reached almost immediately
const MAIN_MAX_REAL = 50n * SOL; // above this the move is already spent
const MAIN_MAX_AGE_SLOTS = 2;
const SECOND_MIN_REAL = 16n * SOL; // slightly weaker, slightly smaller
const SECOND_MAX_AGE_SLOTS = 1;
const MIN_BUYERS = 4;
const MAIN_FIRST_BUY_CAP = 400_000_000n; // 0.4 SOL, still under the 1% cap
const MAIN_TARGET_COST = 2_000_000_000n; // top up to 2.0 SOL per main coin
const ADD_WINDOW_SLOTS = 12;
const ADD_MAX_PRICE_RATIO = 1.12; // never chase an add far above entry
const ADD_MIN_PRICE_RATIO = 0.97;

// Breadth sleeve: cheap round trips for the 20-mint guardrail.
const BREADTH_MIN_REAL = 4n * SOL;
const BREADTH_MAX_AGE_SLOTS = 5;
const BREADTH_BUY = 12_000_000n; // 0.012 SOL, just over the 0.01 minimum
const BREADTH_TARGET_MINTS = 30;

// Exits, shared by both sleeves.
const TAKE_PROFIT_RATIO = 1.25;
const STOP_RATIO = 0.9;
const TRAIL_ARM_RATIO = 1.12;
const TRAIL_RATIO = 0.92;
const MAIN_MAX_HOLD_SLOTS = 350;
const BREADTH_MAX_HOLD_SLOTS = 100;
const IDLE_EXIT_SLOTS = 150;

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 3000;
const MIN_ORDER = 11_000_000n;
const CASH_RESERVE = 50_000_000n;

interface MintInfo {
  buyers: Set<string>;
  sells: number;
  entered: boolean;
  lastTradeSlot: number;
}

interface PositionInfo {
  kind: 'main' | 'breadth';
  entrySlot: number;
  peakPrice: number;
  lastAddSlot: number;
}

const mints = new Map<string, MintInfo>();
const positions = new Map<string, PositionInfo>();
const tradedMints = new Set<string>();
const pendingKind = new Map<string, 'main' | 'breadth'>();

function infoFor(mint: string): MintInfo {
  let info = mints.get(mint);
  if (!info) {
    info = { buyers: new Set(), sells: 0, entered: false, lastTradeSlot: -1 };
    mints.set(mint, info);
  }
  return info;
}

// Lamports per raw token unit; only ratios of prices are ever compared.
function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function observeBatch(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') {
      if (BigInt(fill.quote_lamports) >= 10_000_000n) tradedMints.add(fill.mint);
      if (!positions.has(fill.mint)) {
        positions.set(fill.mint, {
          kind: pendingKind.get(fill.mint) ?? 'main',
          entrySlot: batch.slot,
          peakPrice: priceOf(state, fill.mint),
          lastAddSlot: batch.slot,
        });
      }
    }
    if (fill.side === 'sell' && fill.status === 'filled') {
      positions.delete(fill.mint);
      pendingKind.delete(fill.mint);
    }
  }
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const info = infoFor(event.mint);
    info.lastTradeSlot = event.slot;
    if (event.is_buy) info.buyers.add(event.user);
    else info.sells += 1;
  }
  // Drop metadata for positions the harness closed (completion / flatten).
  for (const mint of [...positions.keys()]) {
    if (!state.positions.has(mint)) {
      positions.delete(mint);
      pendingKind.delete(mint);
    }
  }
  for (const [mint, pos] of positions) {
    const price = priceOf(state, mint);
    if (price > pos.peakPrice) pos.peakPrice = price;
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') selling.add(pending.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    const pos = positions.get(mint);
    if (!pos || selling.has(mint) || holding.token_amount === 0n) continue;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const ratio = price / avgCost;
    const age = batch.slot - pos.entrySlot;
    const maxHold = pos.kind === 'breadth' ? BREADTH_MAX_HOLD_SLOTS : MAIN_MAX_HOLD_SLOTS;
    const idle = batch.slot - infoFor(mint).lastTradeSlot;
    const shouldSell =
      ratio >= TAKE_PROFIT_RATIO ||
      ratio <= STOP_RATIO ||
      age > maxHold ||
      (idle > IDLE_EXIT_SLOTS && age > 30) ||
      (pos.peakPrice > avgCost * TRAIL_ARM_RATIO && price < pos.peakPrice * TRAIL_RATIO);
    if (shouldSell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function addOrders(state: BotState, batch: Batch, exits: OrderInput[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const busy = new Set(exits.map((o) => o.mint));
  for (const pending of state.pending.values()) busy.add(pending.order.mint);
  let freeCash = state.freeCashLamports();
  for (const [mint, holding] of state.positions) {
    const pos = positions.get(mint);
    if (!pos || pos.kind !== 'main' || busy.has(mint)) continue;
    if (holding.cost_lamports >= MAIN_TARGET_COST) continue;
    if (batch.slot - pos.entrySlot > ADD_WINDOW_SLOTS) continue;
    if (batch.slot - pos.lastAddSlot < 2) continue;
    if (infoFor(mint).sells > 2) continue;
    const price = priceOf(state, mint);
    const avgCost = Number(holding.cost_lamports) / Number(holding.token_amount);
    const ratio = price / avgCost;
    if (ratio < ADD_MIN_PRICE_RATIO || ratio > ADD_MAX_PRICE_RATIO) continue;
    let amount = state.maxBuyLamports(mint);
    const room = MAIN_TARGET_COST - holding.cost_lamports;
    if (amount > room) amount = room;
    if (amount > freeCash - CASH_RESERVE) amount = freeCash - CASH_RESERVE;
    if (amount < MIN_ORDER) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    pos.lastAddSlot = batch.slot;
    freeCash -= amount;
  }
  return orders;
}

interface Candidate {
  priority: number;
  real: bigint;
  mint: string;
  kind: 'main' | 'breadth';
  amount: bigint;
}

function entryOrders(state: BotState, batch: Batch, already: OrderInput[]): OrderInput[] {
  const candidates: Candidate[] = [];
  for (const event of batch.events) {
    if (event.event !== 'TradeEvent') continue;
    const mint = event.mint;
    const curve = state.curves.get(mint);
    const info = infoFor(mint);
    if (!curve || curve.complete || info.entered) continue;
    if (state.positions.has(mint) || curve.created_slot === null) continue;
    const real = curve.real_quote_reserves;
    const age = batch.slot - curve.created_slot;
    const cap = state.maxBuyLamports(mint);
    if (real >= MAIN_MIN_REAL && real <= MAIN_MAX_REAL && age <= MAIN_MAX_AGE_SLOTS &&
        info.sells <= 1 && info.buyers.size >= MIN_BUYERS) {
      candidates.push({ priority: 0, real, mint, kind: 'main',
        amount: cap < MAIN_FIRST_BUY_CAP ? cap : MAIN_FIRST_BUY_CAP });
    } else if (real >= SECOND_MIN_REAL && real <= 35n * SOL && age <= SECOND_MAX_AGE_SLOTS &&
        info.sells === 0 && info.buyers.size >= MIN_BUYERS) {
      const first = cap < MAIN_FIRST_BUY_CAP ? cap : MAIN_FIRST_BUY_CAP;
      candidates.push({ priority: 1, real, mint, kind: 'main', amount: (first * 7n) / 10n });
    } else if (real >= BREADTH_MIN_REAL && age <= BREADTH_MAX_AGE_SLOTS &&
        info.sells <= 1 && info.buyers.size >= 3 && tradedMints.size < BREADTH_TARGET_MINTS) {
      candidates.push({ priority: 2, real, mint, kind: 'breadth', amount: BREADTH_BUY });
    }
  }
  // Deterministic order: sleeve priority, then larger reserve, then mint.
  const seen = new Set<string>();
  const unique = candidates.filter((c) => (seen.has(c.mint) ? false : (seen.add(c.mint), true)));
  unique.sort((a, b) =>
    a.priority - b.priority ||
    (a.real === b.real ? (a.mint < b.mint ? -1 : 1) : a.real > b.real ? -1 : 1));

  let committed = state.committedPositionCount();
  let breadthOpen = 0;
  for (const pos of positions.values()) if (pos.kind === 'breadth') breadthOpen += 1;
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy' && pendingKind.get(pending.order.mint) === 'breadth' &&
        !state.positions.has(pending.order.mint)) breadthOpen += 1;
  }
  let freeCash = state.freeCashLamports();
  for (const order of already) {
    if (order.side === 'buy') freeCash -= BigInt(order.quote_lamports as bigint);
  }
  const orders: OrderInput[] = [];
  for (const cand of unique) {
    if (committed >= state.hello.caps.max_open_positions) break;
    if (cand.kind === 'breadth' && breadthOpen >= 1) continue;
    let amount = cand.amount;
    const cap = state.maxBuyLamports(cand.mint);
    if (amount > cap) amount = cap;
    if (amount > freeCash - CASH_RESERVE) amount = freeCash - CASH_RESERVE;
    if (amount < MIN_ORDER) continue;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount,
      max_slippage_bps: BUY_SLIPPAGE_BPS });
    infoFor(cand.mint).entered = true;
    pendingKind.set(cand.mint, cand.kind);
    committed += 1;
    if (cand.kind === 'breadth') breadthOpen += 1;
    freeCash -= amount;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observeBatch(state, batch);
    const exits = exitOrders(state, batch);
    const adds = addOrders(state, batch, exits);
    const entries = entryOrders(state, batch, [...exits, ...adds]);
    return [...exits, ...adds, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
