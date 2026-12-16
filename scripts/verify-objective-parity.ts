/**
 * Parity check: bitbot's trail-multiplier objective (comb-trail-backtest.ts) must pick the same multiplier,
 * with the same totalPnL, as a stored backtest-dashboard run at every reoptimization.
 *
 * Run from backtest-dashboard/apps/backend (it uses the dashboard's .env, DB candle cache and Binance meta):
 *   npx tsx ../../../bitbot/scripts/verify-objective-parity.ts <dashboard-run-id-prefix>
 */
import "../../backtest-dashboard/apps/backend/src/config/env.js";
import pg from "../../backtest-dashboard/apps/backend/node_modules/pg/lib/index.js";
import { getCandlesForBacktest } from "../../backtest-dashboard/apps/backend/src/backtest/getCandlesForBacktest.js";
import { getUsdMFuturesSymbolMeta } from "../../backtest-dashboard/apps/backend/src/backtest/binance.js";
import {
  buildTrailObjectiveArgs,
  pickBestTrailMultiplier,
  runTrailObjectiveBatch,
  sliceObjectiveCandles,
  trailMultiplierCandidates,
  trailObjectiveWindow,
  type TrailObjectiveConfig,
} from "../src/bot/combination-bot/comb-trail-backtest.js";

const prefix = process.argv[2];
if (!prefix) throw new Error("usage: verify-objective-parity.ts <run-id-prefix>");
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const { rows } = await client.query(
  `select r.*, o.window_results from trail_multiplier_optimization_runs r
   join trail_multiplier_optimization_run_results o on o.run_id = r.id where r.id::text like $1`,
  [prefix + "%"],
);
await client.end();
if (rows.length !== 1) throw new Error(`expected 1 run, got ${rows.length}`);
const run = rows[0];
const windows: Array<{ windowEndTime: string; bestValue: number; bestParams: { trailMultiplier: number } }> = run.window_results;
const meta = await getUsdMFuturesSymbolMeta(run.symbol);
const cfg: TrailObjectiveConfig = {
  symbol: run.symbol,
  margin: Number(run.margin),
  ...(run.margin_percent_of_balance != null && { marginPercentOfBalance: Number(run.margin_percent_of_balance) }),
  startingBalance: Number(run.starting_balance ?? 10 * Number(run.margin)),
  leverage: Number(run.leverage),
  signalN: Number(run.signal_n ?? run.trailing_atr_length),
  trailingAtrLength: Number(run.trailing_atr_length),
  optimizationWindowMinutes: Number(run.optimization_window_minutes),
  triggerBufferPercentage: Number(run.trigger_buffer_percentage ?? 0.1),
  tickSize: meta.tickSize,
  pricePrecision: meta.pricePrecision,
  // Same Number() mapping as bitbot's Binance getSymbolInfo.
  leverageBrackets: meta.leverageBrackets.map((b: any) => ({
    notionalFloor: Number(b.notionalFloor),
    notionalCap: Number(b.notionalCap),
    initialLeverage: Number(b.initialLeverage),
    maintMarginRatio: Number(b.maintMarginRatio),
  })),
};
const firstWin = trailObjectiveWindow(cfg, Date.parse(windows[0].windowEndTime));
const lastEnd = Date.parse(windows[windows.length - 1].windowEndTime);
const { candles } = await getCandlesForBacktest({ symbol: run.symbol, fetchStartMs: firstWin.warmupStartMs, endMs: lastEnd });
const candidates = trailMultiplierCandidates(Number(run.trail_multiplier_min_bound), Number(run.trail_multiplier_max_bound), Number(run.step_size ?? 1));

let sameMult = 0, samePnl = 0, maxDiff = 0;
for (const w of windows) {
  const win = trailObjectiveWindow(cfg, Date.parse(w.windowEndTime));
  const shared = buildTrailObjectiveArgs(cfg, win, sliceObjectiveCandles(candles, win));
  const best = pickBestTrailMultiplier(runTrailObjectiveBatch(shared, candidates))!;
  const diff = Math.abs(best.totalPnL - w.bestValue);
  maxDiff = Math.max(maxDiff, diff);
  if (best.trailMultiplier === w.bestParams.trailMultiplier) sameMult++;
  if (diff < 1e-6) samePnl++;
  if (best.trailMultiplier !== w.bestParams.trailMultiplier || diff >= 1e-6) {
    console.log(`MISMATCH ${w.windowEndTime}: bitbot ${best.trailMultiplier} / ${best.totalPnL}  dashboard ${w.bestParams.trailMultiplier} / ${w.bestValue}`);
  }
}
console.log(`run ${prefix} ${run.symbol}: ${windows.length} reoptimizations, same multiplier ${sameMult}, same totalPnL ${samePnl}, max |ΔPnL| ${maxDiff}`);
process.exit(sameMult === windows.length && samePnl === windows.length ? 0 : 1);
