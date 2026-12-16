/**
 * Trail-multiplier objective for the combination bot.
 *
 * Runs the backtest-dashboard engine itself (vendored, unchanged, in ./dashboard-engine, synced by
 * scripts/sync-dashboard-engine.sh) and builds its inputs the way the dashboard's walk-forward does
 * (backtest-dashboard runTrailMultiplierOptimization.ts). Same candles + same config give the same
 * totalPnL per multiplier and the same chosen multiplier as the dashboard run.
 *
 * Dashboard objective, per reoptimization at boundary T:
 * - window [T − optimizationWindow, T), trades only inside it;
 * - candles from window start − computeWarmupBars(N, ATR) to T (openTime < T), warm-up only feeds indicators;
 * - runBacktestTotalPnL (objectiveOnly: natural book, breakout entries, ATR trail, liquidation by brackets, fees,
 *   0.1% fill buffer), trailConfirmBars 1, signal params = DEFAULT_SIGNAL_PARAMS + N;
 * - candidates from buildMultiplierCandidates, ascending; strictly higher totalPnL wins, so ties keep the smaller.
 */
import { runBacktestTotalPnL } from "./dashboard-engine/backtest/trailMultOptimization/trailMultRunBacktest.js";
import type {
  LeverageBracket,
  TailMultRunBacktestArgs,
} from "./dashboard-engine/backtest/trailMultOptimization/trailMultRunBacktest.js";
import { buildObjectiveMarketSeries } from "./dashboard-engine/backtest/trailMultOptimization/objectiveMarketSeries.js";
import { buildMultiplierCandidates } from "./dashboard-engine/backtest/trailMultOptimization/multiplierCandidates.js";
import { computeWarmupBars } from "./dashboard-engine/backtest/warmup.js";
import type { Candle, SignalParams } from "./dashboard-engine/backtest/types.js";

export type { LeverageBracket, Candle, SignalParams };

/** Copy of DEFAULT_SIGNAL_PARAMS in backtest-dashboard runTrailMultiplierOptimization.ts (see dashboard-engine/backtest/DASHBOARD_DEFAULTS.txt). */
export const DASHBOARD_DEFAULT_SIGNAL_PARAMS: SignalParams = {
  N: 2880,
  atr_len: 14,
  K: 5,
  eps: 0.0005,
  m_atr: 0.25,
  roc_min: 0.0001,
  ema_period: 10,
  need_two_closes: false,
  vol_mult: 1.3,
};
/** Copy of DEFAULT_TRAIL_CONFIRM_BARS in the same dashboard file. */
export const DASHBOARD_TRAIL_CONFIRM_BARS = 1;

/** Engine args shared by every multiplier of one reoptimization (everything but trailMultiplier). */
export type TrailObjectiveSharedArgs = Omit<TailMultRunBacktestArgs, "trailMultiplier" | "objectiveSeries">;

export type TrailObjectiveConfig = {
  symbol: string;
  /** Configured trade margin (USDT). The dashboard objective uses the run's margin, not compounded equity. */
  margin: number;
  marginPercentOfBalance?: number;
  startingBalance: number;
  leverage: number;
  signalN: number;
  trailingAtrLength: number;
  optimizationWindowMinutes: number;
  triggerBufferPercentage: number;
  tickSize: number;
  pricePrecision: number;
  leverageBrackets: LeverageBracket[];
};

export type TrailObjectiveWindow = {
  /** Reoptimization boundary T (exclusive end of the window). */
  windowEndMs: number;
  windowStartMs: number;
  /** First candle to load: window start minus warm-up bars. */
  warmupStartMs: number;
  warmupBars: number;
  signalParams: SignalParams;
};

export function trailObjectiveWindow(cfg: TrailObjectiveConfig, windowEndMs: number): TrailObjectiveWindow {
  const signalParams: SignalParams = { ...DASHBOARD_DEFAULT_SIGNAL_PARAMS, N: cfg.signalN };
  const warmupBars = computeWarmupBars(signalParams, cfg.trailingAtrLength);
  const windowStartMs = windowEndMs - cfg.optimizationWindowMinutes * 60_000;
  return {
    windowEndMs,
    windowStartMs,
    warmupStartMs: Math.max(0, windowStartMs - warmupBars * 60_000),
    warmupBars,
    signalParams,
  };
}

/** Candles the dashboard feeds the objective: openTime in [warmupStart, windowEnd), sorted. */
export function sliceObjectiveCandles(candles: Candle[], win: TrailObjectiveWindow): Candle[] {
  return candles
    .filter((c) => c.openTime >= win.warmupStartMs && c.openTime < win.windowEndMs)
    .sort((a, b) => a.openTime - b.openTime);
}

export function buildTrailObjectiveArgs(
  cfg: TrailObjectiveConfig,
  win: TrailObjectiveWindow,
  candles: Candle[],
): TrailObjectiveSharedArgs {
  if (!candles.length) throw new Error("[COMB] Objective window has no candles");
  return {
    symbol: cfg.symbol.trim().toUpperCase(),
    interval: "1m",
    requestedStartTime: new Date(win.windowStartMs).toISOString(),
    requestedEndTime: new Date(win.windowEndMs).toISOString(),
    margin: cfg.margin,
    ...(cfg.marginPercentOfBalance != null && { marginPercentOfBalance: cfg.marginPercentOfBalance }),
    startingBalance: cfg.startingBalance,
    leverage: cfg.leverage,
    candles,
    endCandle: candles[candles.length - 1],
    trailingAtrLength: cfg.trailingAtrLength,
    highestLookback: cfg.trailingAtrLength,
    trailConfirmBars: DASHBOARD_TRAIL_CONFIRM_BARS,
    signalParams: win.signalParams,
    tickSize: cfg.tickSize,
    pricePrecision: cfg.pricePrecision,
    leverageBrackets: cfg.leverageBrackets,
    triggerBufferPercentage: cfg.triggerBufferPercentage,
  };
}

export function trailMultiplierCandidates(min: number, max: number, step: number): number[] {
  return buildMultiplierCandidates(min, max, step);
}

export type TrailObjectiveResult = { trailMultiplier: number; totalPnL: number };

/** Runs the objective for several multipliers on one window, building the shared market series once. */
export function runTrailObjectiveBatch(shared: TrailObjectiveSharedArgs, multipliers: number[]): TrailObjectiveResult[] {
  const objectiveSeries = buildObjectiveMarketSeries({
    candles: shared.candles,
    signalParams: shared.signalParams,
    trailingAtrLength: shared.trailingAtrLength,
    pricePrecision: shared.pricePrecision,
    triggerBufferPercentage: shared.triggerBufferPercentage,
  });
  return multipliers.map((trailMultiplier) => ({
    trailMultiplier,
    totalPnL: runBacktestTotalPnL({ ...shared, trailMultiplier, objectiveSeries }),
  }));
}

/** Dashboard tie-break: ascending multipliers, strictly higher totalPnL wins (ties keep the smaller). */
export function pickBestTrailMultiplier(results: TrailObjectiveResult[]): TrailObjectiveResult | null {
  let best: TrailObjectiveResult | null = null;
  for (const r of [...results].sort((a, b) => a.trailMultiplier - b.trailMultiplier)) {
    if (best === null || r.totalPnL > best.totalPnL) best = r;
  }
  return best;
}
