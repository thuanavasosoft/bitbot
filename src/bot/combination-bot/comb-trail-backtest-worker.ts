/**
 * Worker thread entry for the trail-multiplier objective. Receives the shared args of one window and a batch of
 * multipliers, runs the dashboard engine (comb-trail-backtest.ts), posts back { trailMultiplier, totalPnL }.
 * Used by comb-trail-backtest-pool to parallelize optimization across CPU cores.
 */

import { parentPort } from "worker_threads";
import { runTrailObjectiveBatch, type TrailObjectiveSharedArgs } from "./comb-trail-backtest";

export type TrailBacktestWorkerRunPayload = {
  type: "runBatch";
  sharedArgs: TrailObjectiveSharedArgs;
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
  try {
    const out = runTrailObjectiveBatch(sharedArgs, jobs.map((j) => j.trailMultiplier));
    parentPort?.postMessage({
      type: "batchResult",
      results: jobs.map((j, i) => ({ jobId: j.jobId, trailMultiplier: j.trailMultiplier, totalPnL: out[i].totalPnL })),
    } satisfies TrailBacktestWorkerResultPayload);
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    for (const j of jobs) {
      parentPort?.postMessage({
        type: "error",
        jobId: j.jobId,
        trailMultiplier: j.trailMultiplier,
        error: errorMessage,
      } satisfies TrailBacktestWorkerErrorPayload);
    }
  }
  process.exit(0);
}

parentPort?.on("message", (payload: TrailBacktestWorkerRunPayload) => {
  if (payload.type === "runBatch") {
    runBatch(payload);
  }
});
