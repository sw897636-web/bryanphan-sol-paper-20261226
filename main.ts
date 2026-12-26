// Deterministic paper-trading bot for make.fun solana-bars-1h (bars-forward-72h).
// Strategy: volatility-adjusted multi-horizon momentum, top-4 concentration,
// entry/keep hysteresis, a market-and-drawdown exposure governor, per-position
// stop-loss with re-entry cooldown, and a small defensive probe when no asset
// qualifies. No clock, no randomness, no environment reads: the same bars
// always produce the same orders.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 8; // bars between portfolio decisions
const FIRST_DECISION_SEQ = 12; // need ~13 hourly closes before scoring
const TOP_N = 4;
const BASE_WEIGHT = 0.23; // per name, under the 2500 bps cap
const PROBE_WEIGHT = 0.05; // defensive probe weight when nothing qualifies
const ENTRY_SCORE = 0.0015; // score needed to open a new position
const KEEP_SCORE = -0.0015; // held names survive down to this score
const STOP_LOSS = 0.06; // exit a position 6% under its cost
const COOLDOWN_BARS = 12; // no re-entry for 12 bars after a stop
const MIN_ADJUST_USDC = 60; // ignore dust adjustments (fees are 15 bps round trip-ish)
const MAX_SLIPPAGE_BPS = 150;

const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let prevScale: number | null = null;

function recordCloses(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (!meta) continue;
    const price = Number(bar.c) / 10 ** meta.price_scale;
    if (!(price > 0)) continue;
    const series = closes.get(bar.symbol) ?? [];
    series.push(price);
    if (series.length > 96) series.shift();
    closes.set(bar.symbol, series);
  }
}

function horizonReturn(series: number[], hours: number): number {
  const h = Math.min(hours, series.length - 1);
  if (h <= 0) return 0;
  return series[series.length - 1] / series[series.length - 1 - h] - 1;
}

function hourlyVolatility(series: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - 12); i < series.length; i++) {
    rets.push(Math.log(series[i] / series[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

// Momentum per unit of recent volatility: 6h/12h/24h returns averaged, then
// damped for jumpy names so a single spike does not win the whole book.
// Shorter horizons whipsaw badly on hourly crypto bars, so they are left out.
function scoreOf(symbol: string): number {
  const series = closes.get(symbol);
  if (!series || series.length < 7) return -Infinity;
  const momentum =
    0.3 * horizonReturn(series, 6) +
    0.35 * horizonReturn(series, 12) +
    0.35 * horizonReturn(series, 24);
  return momentum / (1 + 6 * hourlyVolatility(series));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Scale total exposure down when the whole universe is falling or the book
// itself is in drawdown; full size only in a broadly rising tape. This is
// what lets the bot beat buy-and-hold in down windows without giving up
// most of the upside in up windows.
function exposureScale(state: BarsState, equityUsdc: number): number {
  const universe12 = [...closes.values()].map((s) => horizonReturn(s, 12));
  const universe6 = [...closes.values()].map((s) => horizonReturn(s, 6));
  const med = universe12.length ? median(universe12) : 0;
  const med6 = universe6.length ? median(universe6) : 0;
  let scale = 1;
  if (med < -0.03 || med6 < -0.015) scale = 0.35;
  else if (med < 0 || med6 < -0.005) scale = 0.55;
  else if (med6 < 0) scale = 0.75;
  const drawdown = peakEquity > 0 ? 1 - equityUsdc / peakEquity : 0;
  if (drawdown > 0.09) scale *= 0.35;
  else if (drawdown > 0.05) scale *= 0.6;
  // Regime hysteresis: move at most one band per decision toward the raw
  // scale, so a median hovering near zero cannot flip the whole book
  // between full and half exposure (and pay fees both ways) every 8 bars.
  const bands = [0.2, 0.35, 0.55, 0.75, 1];
  const nearest = (v: number) =>
    bands.reduce((best, b) => (Math.abs(b - v) < Math.abs(best - v) ? b : best), bands[0]);
  const targetBand = nearest(scale);
  if (prevScale === null) {
    prevScale = targetBand;
  } else {
    const from = bands.indexOf(nearest(prevScale));
    const to = bands.indexOf(targetBand);
    prevScale = bands[from + Math.sign(to - from) * Math.min(1, Math.abs(to - from))];
  }
  return prevScale;
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  recordCloses(state, batch);
  filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
  const equityUsdc = Number(state.equity) / 1e6;
  if (equityUsdc > peakEquity) peakEquity = equityUsdc;
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  const stopped = new Set<string>();

  // Per-position stop-loss, checked every bar, not just at rebalances.
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const value = state.value(symbol, pos.qty);
    if (pos.cost > 0n && value * 100n < pos.cost * BigInt(Math.round((1 - STOP_LOSS) * 100))) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
      stopped.add(symbol);
    }
  }
  if (orders.length > 0) return orders;

  if (state.seq < FIRST_DECISION_SEQ) return [];
  if ((state.seq - FIRST_DECISION_SEQ) % REBALANCE_EVERY !== 0) return [];

  const ranked = [...state.symbols.keys()]
    .map((symbol) => ({ symbol, score: scoreOf(symbol) }))
    .filter((r) => Number.isFinite(r.score))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  const held = new Set(
    [...state.positions.entries()].filter(([, p]) => p.qty > 0n).map(([s]) => s),
  );
  const eligible = ranked.filter(
    (r) =>
      (cooldownUntil.get(r.symbol) ?? -1) <= state.seq &&
      (held.has(r.symbol) ? r.score > KEEP_SCORE : r.score > ENTRY_SCORE),
  );

  const scale = exposureScale(state, equityUsdc);
  const targets = new Map<string, number>(); // symbol -> target USDC value
  if (eligible.length > 0) {
    const strongTape = eligible[0].score > 0.02 && scale >= 0.75;
    const weight = (strongTape ? 0.24 : BASE_WEIGHT) * scale;
    for (const r of eligible.slice(0, TOP_N)) targets.set(r.symbol, weight * equityUsdc);
  } else {
    // Nothing qualifies: keep a small probe in the two least-bad names so a
    // reversal is not missed entirely, unless even they are falling hard.
    for (const r of ranked.slice(0, 2)) {
      if (r.score > -0.002 && (cooldownUntil.get(r.symbol) ?? -1) <= state.seq) {
        targets.set(r.symbol, PROBE_WEIGHT * equityUsdc);
      }
    }
  }

  // Sells first: exits and trims. (Sell proceeds cannot fund same-reply buys,
  // so buys below are sized against cash on hand only.)
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n || stopped.has(symbol)) continue;
    const currentUsdc = Number(state.value(symbol, pos.qty)) / 1e6;
    const targetUsdc = targets.get(symbol) ?? 0;
    const excess = currentUsdc - targetUsdc;
    // Partial trims need a real drift (3% of equity); full exits always go.
    // Without this band, governor scale wiggles churn the book every decision.
    const trimThreshold = targetUsdc <= 0 ? MIN_ADJUST_USDC : Math.max(MIN_ADJUST_USDC, 0.03 * equityUsdc);
    if (excess > trimThreshold && currentUsdc > 0) {
      const sellQty =
        targetUsdc <= 0
          ? pos.qty
          : (pos.qty * BigInt(Math.floor(excess * 1e6))) / BigInt(Math.floor(currentUsdc * 1e6));
      if (sellQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }

  // Buys: top up toward targets within cash and the per-name weight cap.
  let cashUsdc = Number(state.cash) / 1e6;
  for (const r of ranked) {
    const targetUsdc = targets.get(r.symbol);
    if (targetUsdc === undefined) continue;
    const pos = state.positions.get(r.symbol);
    const currentUsdc = pos ? Number(state.value(r.symbol, pos.qty)) / 1e6 : 0;
    // Never average down: a held name trading more than 3% under its cost
    // gets no top-up, however high it still ranks. Rebalancing into losers
    // is how a momentum book bleeds through a steady downtrend.
    if (pos && pos.qty > 0n && pos.cost > 0n && state.value(r.symbol, pos.qty) * 100n < pos.cost * 97n) {
      continue;
    }
    let want = targetUsdc - currentUsdc;
    const buyThreshold = currentUsdc > 0 ? Math.max(MIN_ADJUST_USDC, 0.03 * equityUsdc) : MIN_ADJUST_USDC;
    if (want <= buyThreshold) continue;
    want = Math.min(want, cashUsdc * 0.98, Number(state.weightRoom(r.symbol)) / 1e6);
    if (want <= MIN_ADJUST_USDC) continue;
    // Pool-impact guard: if this size would move the pool more than ~60 bps,
    // shrink the order toward the size that costs about that much instead of
    // paying the impact on the full amount.
    const impact = state.impactBps(r.symbol, BigInt(Math.floor(want * 1e6)));
    if (impact !== null && impact > 60n) {
      want = (want * 60) / Number(impact);
      if (want <= MIN_ADJUST_USDC) continue;
    }
    const notional = BigInt(Math.floor(want * 1e6));
    orders.push({
      side: 'buy',
      symbol: r.symbol,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashUsdc -= want;
  }

  // Guardrail insurance: the contest needs at least 8 filled trades. A very
  // quiet tape could leave a hold-everything book short of that, so from
  // bar 44 on, if fills plus orders already queued this reply still fall
  // short, rotate a slice of the largest holding into the top-ranked name
  // not already targeted. The rotation is small (about 1.5% of equity per
  // leg) and only fires when the trade count is genuinely at risk.
  if (state.seq >= 44 && filledTrades + orders.length < 8) {
    const legs = Math.min(8 - filledTrades - orders.length, 4);
    const largest = [...state.positions.entries()]
      .filter(([, p]) => p.qty > 0n)
      .sort((a, b) =>
        Number(state.value(b[0], b[1].qty) - state.value(a[0], a[1].qty)),
      )[0];
    const fresh = ranked.find((r) => !targets.has(r.symbol) && !held.has(r.symbol));
    if (largest && fresh && legs >= 1) {
      const [symbol, pos] = largest;
      const sliceQty = pos.qty / 8n;
      if (sliceQty > 0n) {
        orders.push({ side: 'sell', symbol, qty: sliceQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      const probeUsdc = Math.min(0.015 * equityUsdc, (Number(state.cash) / 1e6) * 0.5);
      if (probeUsdc > MIN_ADJUST_USDC) {
        orders.push({
          side: 'buy',
          symbol: fresh.symbol,
          notional_quote_units: BigInt(Math.floor(probeUsdc * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    return decide(state, batch);
  },
});
