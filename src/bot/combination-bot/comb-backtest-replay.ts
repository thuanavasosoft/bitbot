/**
 * Replays the backtest-dashboard walk-forward up to "now" and reports the position it would still hold.
 *
 * Same loop as the dashboard's runTrailMultiplierOptimization.ts, on the same vendored engine: reoptimizations on
 * the origin + k * interval grid, the multiplier of each segment from the window ending at its slot, and with
 * keepPositionOnReopt a position that outlives its slot (the next segment then starts when it closes).
 * Pure and synchronous: it runs in comb-backtest-replay-worker.ts.
 */
import { runBacktestWithReturns } from "./dashboard-engine/backtest/trailMultOptimization/trailMultRunBacktest.js";
import type {
  OpenPositionSnapshot,
  TailMultRunBacktestArgs,
} from "./dashboard-engine/backtest/trailMultOptimization/trailMultRunBacktest.js";
import {
  latestOptimizationBoundaryMs,
  nextOptimizationBoundaryMs,
} from "./dashboard-engine/backtest/trailMultOptimization/optimizationSchedule.js";
import {
  DASHBOARD_TRAIL_CONFIRM_BARS,
  buildTrailObjectiveArgs,
  pickBestTrailMultiplier,
  runTrailObjectiveBatch,
  trailObjectiveWindow,
  type Candle,
  type TrailObjectiveConfig,
} from "./comb-trail-backtest";

const MINUTE_MS = 60_000;
/** First look-ahead past a slot for a kept position. Doubled while the position is still open. */
const KEEP_LOOKAHEAD_MS = 24 * 60 * MINUTE_MS;

/** Strategy settings the forward run needs on top of the objective config. */
export type ReplayStrategyArgs = Partial<
  Pick<
    TailMultRunBacktestArgs,
    | "marginPercentBasis"
    | "stopLossPercentage"
    | "takeProfitPercentage"
    | "partialUpnlTpAmountPercent"
    | "partialTpSrRangePercent"
    | "partialTpRocThreshold"
    | "partialTpReaddRomPercent"
    | "partialTpRepeatCycle"
    | "scaleInMinUnrealizedPnlPercent"
    | "scaleInMarginPercent"
    | "badEntryFilters"
    | "trailTightenCutPercent"
    | "trailTightenCutMode"
    | "trailTightenMinMfePercent"
    | "trailTightenMinStallMinutes"
    | "trailTightenMaxRocClose"
  >
>;

/** Where a segment starts, with the PnL booked before it. A later replay can continue from here. */
export type ReplayCursor = { startMs: number; naturalPnl: number; virtualPnl: number };

export type ReplayArgs = {
  objective: TrailObjectiveConfig;
  strategy: ReplayStrategyArgs;
  multiplierCandidates: number[];
  keepPositionOnReopt: boolean;
  /** Reoptimization grid origin. */
  originMs: number;
  intervalMs: number;
  /** Exclusive end; the last candle opens one minute earlier. */
  endMs: number;
  from: ReplayCursor;
  /** Known [slotMs, multiplier] pairs. They are not optimized again. */
  knownMultipliers: Array<[number, number]>;
};

export type ReplayTrade = {
  side: "long" | "short";
  entryMs: number;
  entryPrice: number;
  exitMs: number;
  exitReason: string;
  virtualExitReason?: string;
};

export type ReplayOpenPosition = OpenPositionSnapshot & {
  trailMultiplier: number;
  /** A reoptimization slot passed while the position was kept open. */
  keptThroughReopt: boolean;
  /** Best price since entry (long: high, short: low) and the candle that set it. */
  bestPrice: number;
  bestPriceMs: number;
};

export type ReplayResult = {
  openPosition: ReplayOpenPosition | null;
  /** Start of the last segment: the point to continue from when more candles arrive. */
  lastSegment: ReplayCursor;
  multipliers: Array<[number, number]>;
  trades: ReplayTrade[];
};

function lowerBound(candles: Candle[], openMs: number): number {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].openTime < openMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Candles with openTime in [startMs, endMs). */
function sliceRange(candles: Candle[], startMs: number, endMs: number): Candle[] {
  return candles.slice(lowerBound(candles, startMs), lowerBound(candles, endMs));
}

/** First candle a replay from `startMs` reads: the optimization window of its slot, or the signal warm-up. */
export function replayFirstCandleMs(args: Pick<ReplayArgs, "objective" | "originMs" | "intervalMs">, startMs: number): number {
  const slotMs = latestOptimizationBoundaryMs({ cursorMs: startMs, originMs: args.originMs, intervalMs: args.intervalMs });
  return trailObjectiveWindow(args.objective, slotMs).warmupStartMs;
}

export function replayBacktest(args: ReplayArgs, candles: Candle[]): ReplayResult {
  const { objective, strategy, keepPositionOnReopt, originMs, intervalMs, endMs, multiplierCandidates } = args;
  if (!(args.from.startMs < endMs)) throw new Error("Replay range is empty");
  if (!multiplierCandidates.length) throw new Error("Replay has no trail multiplier candidates");

  const multipliers = new Map<number, number>(args.knownMultipliers);
  const trades: ReplayTrade[] = [];
  const startingBalance = objective.startingBalance;

  const multiplierAt = (slotMs: number): number => {
    if (multiplierCandidates.length === 1) return multiplierCandidates[0];
    const known = multipliers.get(slotMs);
    if (known != null) return known;
    const win = trailObjectiveWindow(objective, slotMs);
    const shared = buildTrailObjectiveArgs(objective, win, sliceRange(candles, win.warmupStartMs, win.windowEndMs));
    const best = pickBestTrailMultiplier(runTrailObjectiveBatch(shared, multiplierCandidates));
    const mult = best?.trailMultiplier ?? multiplierCandidates[0];
    multipliers.set(slotMs, mult);
    return mult;
  };

  const runSegment = (cursor: ReplayCursor, scheduledEndMs: number, tradeUntilMs: number, trailMultiplier: number) => {
    const { signalParams, warmupBars } = trailObjectiveWindow(objective, cursor.startMs);
    const segmentCandles = sliceRange(candles, cursor.startMs - warmupBars * MINUTE_MS, tradeUntilMs);
    const percent = objective.marginPercentOfBalance;
    return runBacktestWithReturns({
      ...strategy,
      symbol: objective.symbol,
      interval: "1m",
      requestedStartTime: new Date(cursor.startMs).toISOString(),
      requestedEndTime: new Date(scheduledEndMs).toISOString(),
      margin: objective.margin,
      ...(percent != null && { marginPercentOfBalance: percent }),
      ...(strategy.marginPercentBasis === "virtual_independent" && {
        virtualStartingBalance: startingBalance + cursor.virtualPnl,
      }),
      startingBalance: startingBalance + cursor.naturalPnl,
      leverage: objective.leverage,
      candles: segmentCandles,
      endCandle: segmentCandles[segmentCandles.length - 1],
      trailingAtrLength: objective.trailingAtrLength,
      highestLookback: objective.trailingAtrLength,
      trailMultiplier,
      trailConfirmBars: DASHBOARD_TRAIL_CONFIRM_BARS,
      signalParams,
      tickSize: objective.tickSize,
      pricePrecision: objective.pricePrecision,
      leverageBrackets: objective.leverageBrackets,
      triggerBufferPercentage: objective.triggerBufferPercentage,
      omitPositionTrackers: true,
      ...(keepPositionOnReopt && { reoptDueMs: scheduledEndMs, keepPositionOnReopt: true, tradeUntilMs }),
    });
  };

  let cursor = args.from;
  let lastSegment = cursor;
  let openPosition: ReplayOpenPosition | null = null;

  while (cursor.startMs < endMs) {
    lastSegment = cursor;
    openPosition = null;
    const segmentStartMs = cursor.startMs;
    // With one candidate and positions kept, reoptimizations change nothing: one segment to the end.
    const scheduledEndMs =
      keepPositionOnReopt && multiplierCandidates.length === 1
        ? endMs
        : nextOptimizationBoundaryMs({ cursorMs: segmentStartMs, endMs, originMs, intervalMs });

    let nextMs = scheduledEndMs;
    if (lowerBound(candles, segmentStartMs) < lowerBound(candles, scheduledEndMs)) {
      const trailMultiplier = multiplierAt(
        latestOptimizationBoundaryMs({ cursorMs: segmentStartMs, originMs, intervalMs }),
      );
      let lookaheadMs = KEEP_LOOKAHEAD_MS;
      let tradeUntilMs = keepPositionOnReopt ? Math.min(endMs, scheduledEndMs + lookaheadMs) : scheduledEndMs;
      let run = runSegment(cursor, scheduledEndMs, tradeUntilMs, trailMultiplier);
      while (keepPositionOnReopt && run.openPositionAtEnd && tradeUntilMs < endMs) {
        lookaheadMs *= 2;
        tradeUntilMs = Math.min(endMs, scheduledEndMs + lookaheadMs);
        run = runSegment(cursor, scheduledEndMs, tradeUntilMs, trailMultiplier);
      }

      if (keepPositionOnReopt) nextMs = Math.min(endMs, run.nextCursorMs);
      if (nextMs <= segmentStartMs) nextMs = Math.min(endMs, segmentStartMs + MINUTE_MS);

      for (const p of run.summary.pnlHistory) {
        trades.push({
          side: p.side,
          entryMs: p.entryTimestampMs ?? 0,
          entryPrice: p.entryFillPrice ?? 0,
          exitMs: p.exitTimestampMs,
          exitReason: p.exitReason,
          ...(p.virtualExitReason != null && { virtualExitReason: p.virtualExitReason }),
        });
      }

      const open = run.openPositionAtEnd;
      if (open && nextMs >= endMs) {
        let bestPrice = open.side === "long" ? -Infinity : Infinity;
        let bestPriceMs = open.entryMs;
        for (let i = lowerBound(candles, open.entryMs); i < candles.length && candles[i].openTime < endMs; i++) {
          const price = open.side === "long" ? candles[i].high : candles[i].low;
          if (open.side === "long" ? price > bestPrice : price < bestPrice) {
            bestPrice = price;
            bestPriceMs = candles[i].openTime;
          }
        }
        openPosition = {
          ...open,
          trailMultiplier,
          keptThroughReopt: keepPositionOnReopt && scheduledEndMs < endMs,
          bestPrice,
          bestPriceMs,
        };
      }

      cursor = {
        startMs: nextMs,
        naturalPnl: cursor.naturalPnl + run.summary.totalPnL,
        virtualPnl: cursor.virtualPnl + (run.summary.totalVirtualPnL ?? run.summary.totalPnL),
      };
    } else {
      cursor = { ...cursor, startMs: nextMs };
    }
  }

  return { openPosition, lastSegment, multipliers: [...multipliers.entries()], trades };
}
