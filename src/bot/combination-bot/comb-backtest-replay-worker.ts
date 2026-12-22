/** Worker thread entry for comb-backtest-replay.ts, so a long replay does not stall the other symbols. */
import { parentPort, workerData } from "worker_threads";
import { replayBacktest, type ReplayArgs, type ReplayResult } from "./comb-backtest-replay";
import { candlesFromColumns } from "./comb-replay-candles";

export type ReplayWorkerData = { args: ReplayArgs; columns: Float64Array };
export type ReplayWorkerMessage = { ok: true; result: ReplayResult } | { ok: false; error: string };

if (parentPort) {
  const { args, columns } = workerData as ReplayWorkerData;
  let message: ReplayWorkerMessage;
  try {
    message = { ok: true, result: replayBacktest(args, candlesFromColumns(columns)) };
  } catch (error) {
    message = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  parentPort.postMessage(message);
}
