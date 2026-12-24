// Core-and-breakout paper bot for the Solana 1H bars replay
// (agent-fun/bars-replay/v1, decided on closed bars only; orders fill at the
// next bar's open under the harness's latency, fee, slippage and impact model).
//
// Identity: a half-weight equal core basket across the whole universe keeps
// the bot exposed to a broad move it cannot time, while a volatility-regime
// breakout satellite concentrates the rest only when breadth confirms it.
//   - Core: CORE_GROSS split equally over every symbol, rebalanced back
//     toward target every REBALANCE_BARS bars (drift band, so small wiggles
//     do not churn fees).
//   - Satellite: at each rebalance, symbols are ranked cross-sectionally by
//     10h momentum, 3h momentum, 10h-high breakout distance and EMA5/EMA13
//     trend (z-scored), minus a penalty for ATR% above a soft cap. Breadth
//     (share of symbols with positive 6h momentum) sets the satellite gross:
//     strong breadth concentrates into the top 3, middling breadth into the
//     top 2 at lower gross, weak breadth holds no satellite at all.
//   - Risk: the satellite excess over the core weight carries an ATR
//     trailing stop (peak close since entry minus ATR_MULT x ATR14) and a
//     hard stop versus average cost; the core itself is never stop-sold, so
//     a shakeout cannot flatten the basket. Per-symbol target weight is
//     capped well under the harness weight cap, orders carry a slippage
//     cap, and rotation sells fund their replacement buys on the next bar
//     (the harness does not let a sell fund a same-reply buy), via a
//     one-bar top-up toward the same target weights.
//   - Deterministic: no clock, no environment, no randomness; ties break by
//     universe order. History is built only from bars already delivered
//     (warm-up bars included, trading only after them).

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// ---- strategy parameters (own choices, tuned on the dev window) ----
const CORE_GROSS = 0.45; // equal-weight core basket, fraction of equity
const SAT_GROSS_HI = 0.35; // satellite gross when breadth is strong
const SAT_GROSS_MID = 0.18; // satellite gross when breadth is middling
const SAT_TOP_HI = 3;
const SAT_TOP_MID = 2;
const BREADTH_HI = 0.71; // >= 5 of 7 symbols with positive 6h momentum
const BREADTH_MID = 0.42; // >= 3 of 7
const REBALANCE_BARS = 12; // half-day rotation cadence
const DRIFT = 0.06; // weight band before a rebalance trade is worth its fees
const ATR_MULT = 2.6; // trailing-stop distance in ATR14 units
const HARD_STOP = 0.04; // satellite excess exits at -4% versus average cost
const MAX_TARGET_WEIGHT = 0.24; // per-symbol cap, under the 25% harness cap
const MAX_SLIPPAGE_BPS = 250;
const MIN_TRADE_QUOTE = 10; // USDC; the harness minimum is far below this
const W_MOM10 = 1.0;
const W_MOM3 = 0.7;
const W_BREAKOUT = 0.6;
const W_TREND = 0.9;
const VOL_SOFT = 0.012; // ATR% above this is penalised in the ranking
const VOL_PENALTY = 8.0;
const INCUMBENT_BONUS = 0.35; // hysteresis: holding a name is worth this score
const MIN_MOM6 = -0.002; // satellite candidates need near-flat or better 6h
const SEED_MIN_BAR_RET = -0.002; // first-bar satellite candidates

interface Candle { o: number; h: number; l: number; c: number }
interface Features {
  close: number;
  mom3: number;
  mom6: number;
  mom10: number;
  trend: number;
  atr: number;
  atrPct: number;
  breakout: number;
  barRet: number;
  rangePos: number;
}

const history = new Map<string, Candle[]>();
const peakClose = new Map<string, number>();
const entryBar = new Map<string, number>();
let pendingTarget: Map<string, number> | null = null;

function ema(closes: number[], period: number): number {
  const alpha = 2 / (period + 1);
  let value = closes[0]!;
  for (let i = 1; i < closes.length; i++) value = alpha * closes[i]! + (1 - alpha) * value;
  return value;
}

function featuresFor(symbol: string): Features | null {
  const bars = history.get(symbol);
  if (!bars || bars.length === 0) return null;
  const closes = bars.map((b) => b.c);
  const close = closes[closes.length - 1]!;
  const mom = (n: number): number => {
    const k = Math.min(n, closes.length - 1);
    return k > 0 ? close / closes[closes.length - 1 - k]! - 1 : 0;
  };
  let atr = close * 0.01;
  if (bars.length > 1) {
    const ranges: number[] = [];
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i]!;
      const prevClose = bars[i - 1]!.c;
      ranges.push(Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose)));
    }
    const tail = ranges.slice(-14);
    atr = tail.reduce((a, x) => a + x, 0) / tail.length;
  }
  const prior = bars.slice(-11, -1);
  const breakout = prior.length > 0 ? close / Math.max(...prior.map((b) => b.h)) - 1 : 0;
  const last = bars[bars.length - 1]!;
  const range = Math.max(1e-12, last.h - last.l);
  return {
    close,
    mom3: mom(3),
    mom6: mom(6),
    mom10: mom(10),
    trend: ema(closes, 5) / ema(closes, 13) - 1,
    atr,
    atrPct: atr / close,
    breakout,
    barRet: close / last.o - 1,
    rangePos: (close - last.l) / range,
  };
}

function zScores(symbols: string[], pick: (s: string) => number): Map<string, number> {
  const values = symbols.map(pick);
  const mean = values.reduce((a, x) => a + x, 0) / values.length;
  const variance = values.reduce((a, x) => a + (x - mean) ** 2, 0) / values.length;
  const sd = Math.sqrt(variance) || 1e-9;
  return new Map(symbols.map((s, i) => [s, (values[i]! - mean) / sd]));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

await runBars({
  onBatch(state, batch) {
    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const scale = 10 ** info.price_scale;
      const candle: Candle = {
        o: Number(BigInt(bar.o)) / scale,
        h: Number(BigInt(bar.h)) / scale,
        l: Number(BigInt(bar.l)) / scale,
        c: Number(BigInt(bar.c)) / scale,
      };
      const bars = history.get(bar.symbol) ?? [];
      bars.push(candle);
      history.set(bar.symbol, bars);
    }
    if (state.warmingUp) return [];
    const k = state.seq - state.warmupBars;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    if (equity <= 0) return [];

    const feats = new Map<string, Features>();
    for (const symbol of symbols) {
      const f = featuresFor(symbol);
      if (f) feats.set(symbol, f);
    }
    const priced = symbols.filter((s) => feats.has(s));
    if (priced.length === 0) return [];

    // Track entries and peak closes for the trailing stop.
    for (const symbol of priced) {
      const held = state.positions.get(symbol);
      if (held && held.qty > 0n) {
        if (!entryBar.has(symbol)) {
          entryBar.set(symbol, k);
          peakClose.set(symbol, feats.get(symbol)!.close);
        }
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, feats.get(symbol)!.close));
      } else {
        entryBar.delete(symbol);
        peakClose.delete(symbol);
      }
    }
    const weightOf = (symbol: string): number => {
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) return 0;
      return Number(state.value(symbol, held.qty)) / quoteScale / equity;
    };
    const buyOrders = (target: Map<string, number>, band: number): OrderInput[] => {
      const orders: OrderInput[] = [];
      let cashLeft = cash;
      for (const symbol of priced) {
        const want = target.get(symbol) ?? 0;
        const need = (want - weightOf(symbol)) * equity;
        if (need <= band * equity || cashLeft <= MIN_TRADE_QUOTE) continue;
        const spend = Math.min(need, cashLeft, MAX_TARGET_WEIGHT * equity);
        if (spend < MIN_TRADE_QUOTE) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend * quoteScale)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
      return orders;
    };

    // Next-bar top-up: yesterday's rotation sells have filled and funded cash.
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buyOrders(target, 0.03);
    }

    const orders: OrderInput[] = [];
    const stopped = new Set<string>();
    const coreWeight = CORE_GROSS / priced.length;

    // ATR trailing / hard stop on the satellite excess over the core weight.
    for (const symbol of priced) {
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) continue;
      if (k - (entryBar.get(symbol) ?? k) < 1) continue;
      const f = feats.get(symbol)!;
      const info = state.symbols.get(symbol)!;
      const qtyUnits = Number(held.qty) / 10 ** info.qty_scale;
      const avgCost = qtyUnits > 0 ? Number(held.cost) / quoteScale / qtyUnits : f.close;
      const trail = (peakClose.get(symbol) ?? f.close) - ATR_MULT * f.atr;
      if (f.close >= trail && f.close / avgCost - 1 >= -HARD_STOP) continue;
      const curWeight = weightOf(symbol);
      if (curWeight <= coreWeight + 0.02) continue; // core is never stop-sold
      const sellQty = (held.qty * BigInt(Math.round(((curWeight - coreWeight) / curWeight) * 1_000_000))) / 1_000_000n;
      if (sellQty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      stopped.add(symbol);
    }

    const isRebalance = k % REBALANCE_BARS === 0 || k === 1;
    if (!isRebalance) return orders;

    // Cross-sectional breakout ranking.
    const zMom10 = zScores(priced, (s) => feats.get(s)!.mom10);
    const zMom3 = zScores(priced, (s) => feats.get(s)!.mom3);
    const zBreak = zScores(priced, (s) => feats.get(s)!.breakout);
    const zTrend = zScores(priced, (s) => feats.get(s)!.trend);
    const score = new Map<string, number>();
    for (const symbol of priced) {
      const f = feats.get(symbol)!;
      if (k === 0) {
        score.set(symbol, f.barRet * 20 + f.rangePos * 0.2);
      } else {
        const volPenalty = Math.max(0, f.atrPct - VOL_SOFT) * VOL_PENALTY;
        const incumbent = state.positions.has(symbol) ? INCUMBENT_BONUS : 0;
        score.set(
          symbol,
          W_MOM10 * zMom10.get(symbol)! +
            W_MOM3 * zMom3.get(symbol)! +
            W_BREAKOUT * zBreak.get(symbol)! +
            W_TREND * zTrend.get(symbol)! -
            volPenalty +
            incumbent,
        );
      }
    }
    const ranked = [...priced].sort((a, b) => score.get(b)! - score.get(a)! || priced.indexOf(a) - priced.indexOf(b));

    // Breadth regime sets the satellite gross.
    const breadth =
      k >= 3
        ? priced.filter((s) => feats.get(s)!.mom6 > 0).length / priced.length
        : priced.filter((s) => feats.get(s)!.barRet > 0).length / priced.length;
    const medMom6 = k >= 3 ? median(priced.map((s) => feats.get(s)!.mom6)) : median(priced.map((s) => feats.get(s)!.barRet));
    let satGross = 0;
    let satTop = 0;
    if (breadth >= BREADTH_HI && medMom6 > 0) {
      satGross = SAT_GROSS_HI;
      satTop = SAT_TOP_HI;
    } else if (breadth >= BREADTH_MID) {
      satGross = SAT_GROSS_MID;
      satTop = SAT_TOP_MID;
    }

    const candidates: string[] = [];
    for (const symbol of ranked) {
      if (candidates.length >= satTop) break;
      if (stopped.has(symbol)) continue;
      const f = feats.get(symbol)!;
      const eligible = k === 0 ? f.barRet > SEED_MIN_BAR_RET : f.mom6 > MIN_MOM6 || f.breakout > 0;
      if (eligible) candidates.push(symbol);
    }

    const target = new Map<string, number>();
    for (const symbol of priced) target.set(symbol, coreWeight);
    if (candidates.length > 0 && satGross > 0) {
      const each = satGross / candidates.length;
      for (const symbol of candidates) {
        target.set(symbol, Math.min(MAX_TARGET_WEIGHT, coreWeight + each));
      }
    }

    // Trim anything above target by more than the drift band.
    for (const symbol of priced) {
      if (stopped.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) continue;
      const curWeight = weightOf(symbol);
      const want = target.get(symbol) ?? 0;
      if (curWeight - want <= DRIFT) continue;
      const sellQty = (held.qty * BigInt(Math.round(((curWeight - want) / curWeight) * 1_000_000))) / 1_000_000n;
      if (sellQty <= 0n) continue;
      orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    orders.push(...buyOrders(target, DRIFT));
    // If sells went out, their proceeds only land next bar: top up then.
    if (orders.some((o) => o.side === 'sell')) pendingTarget = target;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
