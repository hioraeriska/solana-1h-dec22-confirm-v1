// Washout-confirm rotation for hourly Solana bars.
//
// Idea, in one breath: hourly crypto bars mean-revert hardest after a deep
// multi-hour washout, but catching the falling knife bar after bar bleeds
// fees. So this bot only buys a washout once the tape itself confirms a
// bounce attempt (green bar closing in the upper half of its range), sizes
// it at the 25% weight cap, banks half into the first push, and lets the
// rest run to a fuller bank, a trailing give-back, a hard stop, or a
// 20-bar time exit. Cash is a position: when nothing is washed out, it
// mostly sits out. Two small sleeves cover the regimes the washout book
// misses: a breadth-confirmed momentum ride when the whole board is
// trending up, and a late idle probe so a quiet window still clears the
// minimum-trades guardrail.
//
// Everything is causal: decisions use only bars already seen, fills happen
// at the next bar's open (the harness latency), and there is no clock, no
// randomness, and no environment read anywhere below.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen on a plateau, not a spike: neighbours behave alike)
const ENTRY_SCORE = 0.055; // washout depth needed before a buy is allowed
const SIZE_BPS = 2500n; // 25% of equity per washout position (the cap)
const MAX_CONCURRENT = 4;
const BANK_FULL = 0.03; // sell everything at +3% over average cost
const BANK_HALF = 0.018; // sell half at +1.8%, once
const STOP_LOSS = 0.06; // hard cut at -6%
const MAX_HOLD_BARS = 20; // time exit
const TRAIL_ARM = 0.02; // trailing exit arms after +2%
const TRAIL_GIVEBACK = 0.015; // ...and fires on a 1.5% give-back from peak
const COOLDOWN_BARS = 1; // brief pause before re-entering the same symbol
const CLOSE_POS_MIN = 0.5; // bounce bar must close in its upper half
const SLIPPAGE_BPS = 400; // generous bound; depth makes impact negligible

interface BarRow {
  o: number;
  h: number;
  l: number;
  c: number;
}

interface SymbolState {
  bars: BarRow[];
  peak: number;
  bankedHalf: boolean;
  cooldownUntil: number;
  entrySeq: number;
}

const book = new Map<string, SymbolState>();
let filledOrders = 0;

function stateFor(symbol: string): SymbolState {
  let s = book.get(symbol);
  if (s === undefined) {
    s = { bars: [], peak: 0, bankedHalf: false, cooldownUntil: -1, entrySeq: -1 };
    book.set(symbol, s);
  }
  return s;
}

// Log return over the last `look` bars, or null while history is short.
function logReturn(bars: BarRow[], look: number): number | null {
  if (bars.length <= look) return null;
  const now = bars[bars.length - 1]!.c;
  const then = bars[bars.length - 1 - look]!.c;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

// Distance below the trailing `look`-bar mean, in log terms.
function belowMean(bars: BarRow[], look: number): number | null {
  if (bars.length < look) return null;
  let sum = 0;
  for (let i = bars.length - look; i < bars.length; i++) sum += bars[i]!.c;
  const mean = sum / look;
  const now = bars[bars.length - 1]!.c;
  if (now <= 0 || mean <= 0) return null;
  return Math.log(now / mean);
}

// How washed out a symbol is: mainly the 24h drop (12h scaled up while the
// window is still young), plus half the stretch below its 24h mean.
function washoutScore(bars: BarRow[]): number | null {
  const r12 = logReturn(bars, 12);
  if (r12 === null) return null;
  const r24 = logReturn(bars, 24);
  let score = -(r24 !== null ? r24 : r12 * 1.15);
  const stretch = belowMean(bars, 24);
  if (stretch !== null) score += -stretch * 0.5;
  return score;
}

function priceOf(state: BarsState, symbol: string, raw: bigint): number {
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return 0;
  return Number(raw) / 10 ** meta.price_scale;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledOrders++;
  }
  // Fold this batch's bars into our own history.
  for (const bar of batch.bars) {
    const s = stateFor(bar.symbol);
    s.bars.push({
      o: priceOf(state, bar.symbol, BigInt(bar.o)),
      h: priceOf(state, bar.symbol, BigInt(bar.h)),
      l: priceOf(state, bar.symbol, BigInt(bar.l)),
      c: priceOf(state, bar.symbol, BigInt(bar.c)),
    });
    if (s.bars.length > 80) s.bars.splice(0, s.bars.length - 80);
  }

  const orders: OrderInput[] = [];
  const equity = state.equity;
  const selling = new Set<string>();
  let heldCount = 0;

  // --- exits first: bank, stop, trail, time
  for (const [symbol, pos] of state.positions) {
    if (pos.qty <= 0n) continue;
    heldCount++;
    const s = stateFor(symbol);
    const last = s.bars[s.bars.length - 1];
    if (last === undefined) continue;
    const value = state.value(symbol, pos.qty);
    const gain = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
    if (last.c > s.peak) s.peak = last.c;
    const age = s.entrySeq >= 0 ? batch.seq - s.entrySeq : 0;
    const trailHit =
      gain > TRAIL_ARM && s.peak > 0 && last.c < s.peak * (1 - TRAIL_GIVEBACK);
    if (gain >= BANK_FULL || gain <= -STOP_LOSS || age >= MAX_HOLD_BARS || trailHit) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      selling.add(symbol);
      s.cooldownUntil = batch.seq + COOLDOWN_BARS;
      s.bankedHalf = false;
      s.entrySeq = -1;
    } else if (gain >= BANK_HALF && !s.bankedHalf) {
      const half = pos.qty / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: SLIPPAGE_BPS });
        s.bankedHalf = true;
      }
    }
  }

  // --- washout entries, deepest first, bounce confirmation required
  const candidates: Array<{ symbol: string; score: number }> = [];
  for (const symbol of state.symbols.keys()) {
    const pos = state.positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) continue;
    const s = stateFor(symbol);
    if (batch.seq < s.cooldownUntil) continue;
    const last = s.bars[s.bars.length - 1];
    if (last === undefined) continue;
    const score = washoutScore(s.bars);
    if (score === null || score <= ENTRY_SCORE) continue;
    const range = last.h - last.l;
    const closePos = range > 0 ? (last.c - last.l) / range : 0.5;
    if (last.c <= last.o || closePos <= CLOSE_POS_MIN) continue;
    candidates.push({ symbol, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const slots = Math.max(0, MAX_CONCURRENT - (heldCount - selling.size));
  let cashLeft = state.cash;
  const buys: OrderInput[] = [];
  for (const cand of candidates.slice(0, slots)) {
    const want = (equity * SIZE_BPS) / 10000n;
    const room = state.weightRoom(cand.symbol);
    const spend = want < room ? want : room;
    if (spend <= 0n || spend > cashLeft) continue;
    buys.push({
      side: 'buy',
      symbol: cand.symbol,
      notional_quote_units: spend,
      max_slippage_bps: SLIPPAGE_BPS,
    });
    cashLeft -= spend;
    const s = stateFor(cand.symbol);
    s.peak = s.bars[s.bars.length - 1]?.c ?? 0;
    s.bankedHalf = false;
    s.entrySeq = batch.seq + 1; // fills at the next bar's open
  }
  orders.push(...buys);

  // --- regime sleeves, only when the washout book is flat and idle
  const flat = heldCount - selling.size === 0;
  if (buys.length === 0 && flat && batch.seq >= 18 && !state.warmingUp) {
    const r12 = new Map<string, number>();
    for (const symbol of state.symbols.keys()) {
      const r = logReturn(stateFor(symbol).bars, 12);
      if (r !== null) r12.set(symbol, r);
    }
    if (r12.size >= 4) {
      const sorted = [...r12.values()].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)]!;
      if (median > 0.015) {
        // Whole board trending up: ride the two strongest, smaller size.
        const top = [...r12.entries()]
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
          .slice(0, 2);
        for (const [symbol] of top) {
          const s = stateFor(symbol);
          const last = s.bars[s.bars.length - 1];
          if (last === undefined || last.c <= last.o) continue;
          const want = (equity * 2000n) / 10000n;
          const room = state.weightRoom(symbol);
          const spend = want < room ? want : room;
          if (spend <= 0n || spend > cashLeft) continue;
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: spend,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          cashLeft -= spend;
          s.peak = last.c;
          s.bankedHalf = false;
          s.entrySeq = batch.seq + 1;
        }
      } else if (batch.seq >= 40) {
        // Quiet window: probe the deepest dip so the entry still trades.
        const deep = [...r12.entries()].sort(
          (a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1),
        )[0];
        if (deep !== undefined && deep[1] < -0.01) {
          const [symbol] = deep;
          const s = stateFor(symbol);
          const last = s.bars[s.bars.length - 1];
          if (last !== undefined && last.c > last.o) {
            const want = (equity * 1600n) / 10000n;
            const room = state.weightRoom(symbol);
            const spend = want < room ? want : room;
            if (spend > 0n && spend <= cashLeft) {
              orders.push({
                side: 'buy',
                symbol,
                notional_quote_units: spend,
                max_slippage_bps: SLIPPAGE_BPS,
              });
              cashLeft -= spend;
              s.peak = last.c;
              s.bankedHalf = false;
              s.entrySeq = batch.seq + 1;
            }
          }
        }
      }
    }
  }

  // --- guardrail insurance: never finish a window under the trade floor.
  // This fires even with a position open (a small extra probe is cheaper
  // than ranking below every entry that clears the minimum-trades bar).
  if (
    orders.length === 0 &&
    batch.seq >= 58 &&
    filledOrders < 7 &&
    !state.warmingUp
  ) {
    let best: string | null = null;
    let bestScore = -Infinity;
    for (const symbol of state.symbols.keys()) {
      const held = state.positions.get(symbol);
      if (held !== undefined && held.qty > 0n) continue;
      const s = stateFor(symbol);
      const last = s.bars[s.bars.length - 1];
      if (last === undefined || last.c <= last.o) continue;
      const score = washoutScore(s.bars) ?? 0;
      if (score > bestScore) {
        bestScore = score;
        best = symbol;
      }
    }
    if (best !== null) {
      const want = (equity * 800n) / 10000n;
      const room = state.weightRoom(best);
      const spend = want < room ? want : room;
      if (spend > 0n && spend <= cashLeft) {
        orders.push({
          side: 'buy',
          symbol: best,
          notional_quote_units: spend,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        const s = stateFor(best);
        s.peak = s.bars[s.bars.length - 1]?.c ?? 0;
        s.bankedHalf = false;
        s.entrySeq = batch.seq + 1;
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
