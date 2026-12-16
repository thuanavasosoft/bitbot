/** Runs the compiled worker pool (dist) on the last window of a dashboard run and compares with the stored pick.
 *  From backtest-dashboard/apps/backend: npx tsx ../../../bitbot/scripts/smoke-objective-pool.ts <run-id-prefix> */
import "../../backtest-dashboard/apps/backend/src/config/env.js";
import pg from "../../backtest-dashboard/apps/backend/node_modules/pg/lib/index.js";
import { getCandlesForBacktest } from "../../backtest-dashboard/apps/backend/src/backtest/getCandlesForBacktest.js";
import { getUsdMFuturesSymbolMeta } from "../../backtest-dashboard/apps/backend/src/backtest/binance.js";
// @ts-ignore compiled output
import { runBacktestPool } from "../dist/src/bot/combination-bot/comb-trail-backtest-pool.js";
// @ts-ignore compiled output
import * as obj from "../dist/src/bot/combination-bot/comb-trail-backtest.js";

const c = new pg.Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
const { rows: [run] } = await c.query(`select r.*, o.window_results from trail_multiplier_optimization_runs r join trail_multiplier_optimization_run_results o on o.run_id=r.id where r.id::text like $1`, [process.argv[2] + "%"]);
await c.end();
const w = run.window_results[run.window_results.length - 1];
const meta = await getUsdMFuturesSymbolMeta(run.symbol);
const cfg = { symbol: run.symbol, margin: +run.margin, startingBalance: +run.starting_balance, leverage: +run.leverage, signalN: +run.signal_n, trailingAtrLength: +run.trailing_atr_length,
  optimizationWindowMinutes: +run.optimization_window_minutes, triggerBufferPercentage: +run.trigger_buffer_percentage, tickSize: meta.tickSize, pricePrecision: meta.pricePrecision,
  leverageBrackets: meta.leverageBrackets.map((b: any) => ({ notionalFloor: +b.notionalFloor, notionalCap: +b.notionalCap, initialLeverage: +b.initialLeverage, maintMarginRatio: +b.maintMarginRatio })) };
const win = obj.trailObjectiveWindow(cfg, Date.parse(w.windowEndTime));
const { candles } = await getCandlesForBacktest({ symbol: run.symbol, fetchStartMs: win.warmupStartMs, endMs: win.windowEndMs });
const shared = obj.buildTrailObjectiveArgs(cfg, win, obj.sliceObjectiveCandles(candles, win));
const t0 = Date.now();
const results = await runBacktestPool(shared, obj.trailMultiplierCandidates(+run.trail_multiplier_min_bound, +run.trail_multiplier_max_bound, +(run.step_size ?? 1)));
const best = obj.pickBestTrailMultiplier(results);
console.log(`pool (dist, worker threads) ${Date.now() - t0} ms: best ${best.trailMultiplier} / ${best.totalPnL}; dashboard ${w.bestParams.trailMultiplier} / ${w.bestValue}; ${best.trailMultiplier === w.bestParams.trailMultiplier && Math.abs(best.totalPnL - w.bestValue) < 1e-9 ? "MATCH" : "DIFF"}`);
process.exit(0);
