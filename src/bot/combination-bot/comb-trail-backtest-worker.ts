/**
 * Worker thread entry for trail backtest. Receives shared args + trail multiplier,
 * runs runTrailBacktest, posts back { trailMultiplier, totalPnL }.
 * Used by comb-trail-backtest-pool to parallelize optimization across CPU cores.
 */

import { parentPort } from "worker_threads";
import { runTrailBacktest } from "./comb-trail-backtest";
import type { TrailBacktestArgs } from "./comb-trail-backtest-types";

export type TrailBacktestWorkerRunPayload = {
  type: "runBatch";
  sharedArgs: Omit<TrailBacktestArgs, "trailMultiplier">;
  jobs: Array<{ jobId: number; trailMultiplier: number }>;
};

export type TrailBacktestWorkerResultPayload = {
  type: "batchResult";
  results: Array<{ jobId: number; trailMultiplier: number; totalPnL: number }>;
};

export type TrailBacktestWorkerErrorPayload = {
  type: "error";
  jobId: number;
  trailMultiplier: number;
  error: string;
};

function runBatch(payload: TrailBacktestWorkerRunPayload): void {
  const { sharedArgs, jobs } = payload;
  const results: Array<{ jobId: number; trailMultiplier: number; totalPnL: number }> = [];

  for (const { jobId, trailMultiplier } of jobs) {
    try {
      const backtestResult = runTrailBacktest({
        ...sharedArgs,
        trailMultiplier,
        withLogs: true,
      });
      results.push({
        jobId,
        trailMultiplier,
        totalPnL: backtestResult.totalPnL,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      parentPort?.postMessage({
        type: "error",
        jobId,
        trailMultiplier,
        error: errorMessage,
      } satisfies TrailBacktestWorkerErrorPayload);
    }
  }

  parentPort?.postMessage({
    type: "batchResult",
    results,
  } satisfies TrailBacktestWorkerResultPayload);
  process.exit(0);
}

parentPort?.on("message", (payload: TrailBacktestWorkerRunPayload) => {
  if (payload.type === "runBatch") {
    runBatch(payload);
  }
});
