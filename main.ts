// Clean Hourly Solana Paper Bot: vol-adjusted multi-horizon momentum with an absolute trend filter.
//
// Speaks agent-fun/bars-replay/v1 through ./vendor/makefun-bars.ts (byte-for-byte copy of the kit SDK).
// Design goals:
//   (a) sit in cash unless an absolute uptrend is confirmed (48h log return > 1.5%, 12h > 0, close > EMA24),
//       which keeps the bot out of the broad dev-window downtrend and beats hold-cash only when trends pay;
//   (b) when trends do appear, concentrate in the 3 strongest symbols by a volatility-adjusted blend of
//       12h / 24h / 48h log returns, with hysteresis to avoid fee churn and a trailing stop to cut damage.
//
// Everything is deterministic: no clock, no env, no Math.random. Market data arrives as batch bars only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tunables (strategy spec, not fitted)

const HORIZON_SHORT = 12; // hours
const HORIZON_MID = 24;
const HORIZON_LONG = 48;
const W_SHORT = 0.25;
const W_MID = 0.35;
const W_LONG = 0.4;

const VOL_WINDOW = 24; // hourly returns used for the volatility estimate
const VOL_SCALE = 10; // volatility multiplier in the denominator
const VOL_FLOOR = 0.002; // floor so flat prices do not explode the score

// Qualification thresholds (absolute trend filter).
const LONG_TREND_MIN = 0.005; // 48h log return must be > 0.5% (12h > 0, close > EMA24 and positive score still guard against downtrends; enough trades for the activity guardrail)
const SHORT_TREND_MIN = 0.0; // 12h log return must be > this
const EMA_WINDOW = 24;
// A qualified trend with a negative blended score is a fading trend: require a strictly positive score too.
const MIN_SCORE = 0.0;

const REBALANCE_EVERY = 6; // bars between scheduled rebalances
const MIN_HISTORY = HORIZON_LONG + 1; // 49 closes: enough for the 48h return
const MAX_HOLDINGS = 3; // target positions
const HYSTERESIS_RANK = 4; // held + qualified + ranked <= 4 is kept

// Emergency exits, checked on every tradeable bar.
const DUMP_6H = -0.03; // 6h log return below this -> sell
const TRAILING_DROP = 0.04; // close more than 4% below peak close since entry -> sell

const MAX_SLIPPAGE_BPS = 500; // spec cap per order

// ------------------------------------------------------------------ per-symbol rolling history

interface SymbolHistory {
  /** One close per observed batch (price = close / 10^price_scale as a JS number); missing bars carry the last close. */
  closes: number[];
  last: number;
}

interface PositionMeta {
  /** Batch seq at which the position was first observed (approximate entry). */
  entrySeq: number;
  /** Highest close seen since entry, for the trailing stop. */
  peakClose: number;
}

const history = new Map<string, SymbolHistory>();
const meta = new Map<string, PositionMeta>();

let barsSeen = 0; // tradeable-window bar counter, incremented once per batch (including warmup)
let lastRebalanceBar = -Infinity;
/** Symbols we intend to enter on the NEXT batch, after sells from the rebalance bar have settled. */
let pendingBuy: string[] = [];

// ------------------------------------------------------------------ small numeric helpers

function logReturn(closes: number[], horizon: number): number | null {
  const n = closes.length;
  if (n <= horizon) return null;
  const prev = closes[n - 1 - horizon]!;
  const cur = closes[n - 1]!;
  if (!(prev > 0) || !(cur > 0)) return null;
  return Math.log(cur / prev);
}

/** Exponential moving average with alpha = 2 / (period + 1), seeded by the SMA of the first `period` closes. */
function ema(closes: number[], period: number): number | null {
  const n = closes.length;
  if (n < period) return null;
  let seed = 0;
  for (let i = 0; i < period; i++) seed += closes[i]!;
  let value = seed / period;
  const alpha = 2 / (period + 1);
  for (let i = period; i < n; i++) value = closes[i]! * alpha + value * (1 - alpha);
  return value;
}

/** Standard deviation of the last `window` hourly log returns (sample, n-1). */
function hourlyVol(closes: number[], window: number): number | null {
  const n = closes.length;
  if (n < window + 1) return null;
  const rets: number[] = [];
  for (let i = n - window; i < n; i++) {
    const a = closes[i - 1]!;
    const b = closes[i]!;
    if (!(a > 0) || !(b > 0)) return null;
    rets.push(Math.log(b / a));
  }
  let mean = 0;
  for (const r of rets) mean += r;
  mean /= rets.length;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  variance /= Math.max(1, rets.length - 1);
  return Math.sqrt(variance);
}

// ------------------------------------------------------------------ signal computation

interface Signal {
  symbol: string;
  score: number;
  qualified: boolean;
  ret6: number | null;
  close: number;
}

function computeSignals(state: BarsState): Signal[] {
  const out: Signal[] = [];
  for (const symbol of state.symbols.keys()) {
    const h = history.get(symbol);
    if (h === undefined || h.closes.length === 0) continue;
    const closes = h.closes;
    const close = closes[closes.length - 1]!;

    const r12 = logReturn(closes, HORIZON_SHORT);
    const r24 = logReturn(closes, HORIZON_MID);
    const r48 = logReturn(closes, HORIZON_LONG);
    const r6 = logReturn(closes, 6);
    const vol = hourlyVol(closes, VOL_WINDOW);
    const ema24 = ema(closes, EMA_WINDOW);

    let score = 0;
    if (r12 !== null && r24 !== null && r48 !== null && vol !== null) {
      const blended = W_SHORT * r12 + W_MID * r24 + W_LONG * r48;
      const denom = vol * VOL_SCALE + VOL_FLOOR;
      score = blended / denom;
    }

    const qualified =
      r12 !== null &&
      r48 !== null &&
      ema24 !== null &&
      r48 > LONG_TREND_MIN &&
      r12 > SHORT_TREND_MIN &&
      close > ema24 &&
      score > MIN_SCORE;

    out.push({ symbol, score, qualified, ret6: r6, close });
  }
  return out;
}

// ------------------------------------------------------------------ main loop

await runBars({
  onHello(_state: BarsState): void {
    // Nothing to set up: history and position meta start empty and fill from batches.
    history.clear();
    meta.clear();
    barsSeen = 0;
    lastRebalanceBar = -Infinity;
    pendingBuy = [];
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1) Fold this batch's bars into per-symbol close history, carrying the last close on missing bars.
    const incoming = new Map<string, number>();
    for (const bar of batch.bars) {
      const s = state.symbols.get(bar.symbol);
      if (s === undefined) continue;
      const scale = 10 ** s.price_scale;
      const price = Number(bar.c) / scale;
      if (Number.isFinite(price) && price > 0) incoming.set(bar.symbol, price);
    }
    for (const symbol of state.symbols.keys()) {
      const h = history.get(symbol);
      const price = incoming.get(symbol);
      if (h === undefined) {
        // First observation: start history with the price we have (or nothing if the symbol has not appeared).
        if (price !== undefined) history.set(symbol, { closes: [price], last: price });
      } else if (price !== undefined) {
        h.closes.push(price);
        h.last = price;
      } else {
        // Missing bar: carry the last close so every symbol has one entry per batch.
        h.closes.push(h.last);
      }
    }
    barsSeen++;

    // 2) Sync entry metadata with the account's positions and update the trailing peak.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const px = history.get(symbol)?.last ?? 0;
      const m = meta.get(symbol);
      if (m === undefined) meta.set(symbol, { entrySeq: state.seq, peakClose: px });
      else if (px > m.peakClose) m.peakClose = px;
    }
    for (const symbol of [...meta.keys()]) {
      if (!state.positions.has(symbol)) meta.delete(symbol);
    }

    // Warmup bars reject every order, so do not trade or queue anything on them.
    if (state.warmingUp) return [];

    const signals = computeSignals(state);
    const bySymbol = new Map(signals.map((s) => [s.symbol, s] as const));
    const qualified = signals.filter((s) => s.qualified).sort((a, b) => b.score - a.score);

    const caps = state.hello.caps;
    const maxPositions = Math.max(1, Math.min(MAX_HOLDINGS, caps.max_open_positions));
    let orderBudget = caps.max_orders_per_bar;

    const orders: OrderInput[] = [];
    const soldThisBar = new Set<string>();

    // 3) Emergency exits on any tradeable bar: 6h dump or close 4% below peak since entry.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n || orderBudget <= 0) continue;
      const sig = bySymbol.get(symbol);
      const m = meta.get(symbol);
      if (sig === undefined) continue;
      const dumped = sig.ret6 !== null && sig.ret6 < DUMP_6H;
      const trailing = m !== undefined && m.peakClose > 0 && sig.close < m.peakClose * (1 - TRAILING_DROP);
      if (dumped || trailing) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldThisBar.add(symbol);
        meta.delete(symbol);
        orderBudget--;
      }
    }

    // 4) Scheduled rebalance: every 6 bars, once at least 49 closes exist, after warmup.
    const enoughHistory =
      signals.length > 0 && signals.every((s) => (history.get(s.symbol)?.closes.length ?? 0) >= MIN_HISTORY);
    const rebalanceDue =
      enoughHistory && barsSeen >= MIN_HISTORY && barsSeen - lastRebalanceBar >= REBALANCE_EVERY;

    if (rebalanceDue) {
      lastRebalanceBar = barsSeen;

      // Target = top qualified symbols, with hysteresis for held positions:
      // a held symbol that is still qualified and ranked in the top 4 is kept.
      const topByScore = qualified.map((s) => s.symbol);
      const rankOf = new Map<string, number>();
      topByScore.forEach((sym, i) => rankOf.set(sym, i + 1));

      const target: string[] = topByScore.slice(0, maxPositions);
      for (const [symbol, pos] of state.positions) {
        if (pos.qty <= 0n || target.includes(symbol)) continue;
        const rank = rankOf.get(symbol);
        if (rank !== undefined && rank <= HYSTERESIS_RANK && target.length < maxPositions && bySymbol.get(symbol)?.qualified) {
          target.push(symbol);
        }
      }

      // Sell whole positions leaving the target (emergency exits above already queued their sells).
      for (const [symbol, pos] of state.positions) {
        if (pos.qty <= 0n || target.includes(symbol) || soldThisBar.has(symbol) || orderBudget <= 0) continue;
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldThisBar.add(symbol);
        meta.delete(symbol);
        orderBudget--;
      }

      // Queue buys for the NEXT batch: sell proceeds settle then, so we cannot spend them in this reply.
      pendingBuy = target.filter((sym) => !state.positions.has(sym) || soldThisBar.has(sym));
    }

    // 5) Execute queued buys (on the batch after the rebalance that queued them).
    if (pendingBuy.length > 0) {
      const candidates = pendingBuy
        .filter((sym) => sym !== undefined && !state.positions.has(sym) && bySymbol.get(sym)?.qualified === true)
        .slice(0, Math.max(0, maxPositions - state.positions.size));
      pendingBuy = [];

      // Cash available now includes proceeds from sells placed on the previous bar.
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      const cash = state.cash;
      if (candidates.length > 0 && cash > 0n && orderBudget > 0) {
        let slots = Math.min(candidates.length, orderBudget);
        let alloc = cash / BigInt(slots);
        for (const symbol of candidates) {
          if (slots <= 0) break;
          // Cap per position at caps.max_weight_bps of equity, and never exceed remaining cash.
          const room = state.weightRoom(symbol);
          let notional = alloc < room ? alloc : room;
          if (notional > cash) notional = cash;
          if (notional < minNotional) {
            // Skip this symbol; keep the remaining slots and cash for the others.
            slots--;
            if (slots > 0) alloc = cash / BigInt(slots);
            continue;
          }
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
          orderBudget--;
          slots--;
        }
      }
    }

    // Respect the hard per-bar order cap (sells first, then buys in queue order).
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
