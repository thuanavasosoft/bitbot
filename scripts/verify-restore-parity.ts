/**
 * Parity check for the restart restore: comb-backtest-replay.ts must reproduce a stored backtest-dashboard run,
 * and a replay cut at a random minute must report the position the run held at that minute.
 * Read-only on the dashboard database. Uses Binance only for the leverage brackets.
 * Set CANDLE_CACHE_DIR to keep the candles between runs of this script.
 *
 * Run from backtest-dashboard/apps/backend:
 *   npx tsx --tsconfig ../../../bitbot/tsconfig.json ../../../bitbot/scripts/verify-restore-parity.ts <run-id-prefix> [cuts]
 */
import "../../backtest-dashboard/apps/backend/src/config/env.js";
import { getDb } from "../../backtest-dashboard/apps/backend/src/db/client.js";
import { getCandlesInRange } from "../../backtest-dashboard/apps/backend/src/db/candlesRepo.js";
import { getTrailMultiplierOptimizationRunById } from "../../backtest-dashboard/apps/backend/src/db/trailMultiplierOptimizationRepo.js";
import { getUsdMFuturesSymbolMeta } from "../../backtest-dashboard/apps/backend/src/backtest/binance.js";
import { promises as fs } from "fs";
import { sql } from "../../backtest-dashboard/apps/backend/node_modules/drizzle-orm/index.js";
import { replayBacktest, replayFirstCandleMs, type ReplayArgs } from "../src/bot/combination-bot/comb-backtest-replay.js";
import { CANDLE_COLUMNS, candlesFromColumns } from "../src/bot/combination-bot/comb-replay-candles.js";
import { trailMultiplierCandidates } from "../src/bot/combination-bot/comb-trail-backtest.js";

const prefix = process.argv[2];
const cuts = Number(process.argv[3] ?? 20);
if (!prefix) throw new Error("usage: verify-restore-parity.ts <run-id-prefix> [cuts]");
const found: any = await (getDb() as any).execute(
  sql`select id from trail_multiplier_optimization_runs where id::text like ${prefix + "%"}`,
);
const ids = (found.rows ?? found).map((r: any) => r.id);
if (ids.length !== 1) throw new Error(`expected 1 run, got ${ids.length}`);
const { run, result }: any = await getTrailMultiplierOptimizationRunById(ids[0]);

const meta = await getUsdMFuturesSymbolMeta(run.symbol);
const leverageBrackets = meta.leverageBrackets as any;

const num = (v: unknown) => (v == null ? undefined : Number(v));
const ms = (v: any) => (typeof v === "number" ? v : new Date(v).getTime());
const startMs = ms(run.startTimeMs);
const endMs = ms(run.endTimeMs);
const loop = run.optimizationLoopStartTimeMs;
const originMs = loop ? Math.floor(ms(loop) / 60_000) * 60_000 : startMs;
const keep = run.closePositionOnReopt === false;
const summary = result.overallResult;
const stored: any[] = summary.pnlHistory;
const percent = num(run.marginPercentOfBalance);
const strategy: any = {
  marginPercentBasis: percent && run.marginPercentBasis === "virtual_independent" ? "virtual_independent" : undefined,
  badEntryFilters: run.badEntryFilters ?? undefined,
  partialTpRepeatCycle: run.partialTpRepeatCycle ?? undefined,
  trailTightenCutMode: run.trailTightenCutMode ?? undefined,
};
for (const k of [
  "stopLossPercentage", "takeProfitPercentage", "partialUpnlTpAmountPercent", "partialTpSrRangePercent",
  "partialTpRocThreshold", "partialTpReaddRomPercent", "scaleInMinUnrealizedPnlPercent", "scaleInMarginPercent",
  "trailTightenCutPercent", "trailTightenMinMfePercent", "trailTightenMinStallMinutes", "trailTightenMaxRocClose",
  "trailTightenRocThreshold", "trailTightenMinBlueLinePnlPercent",
  "badEntryLongROCHighThreshold", "badEntryShortROCLowThreshold", "badEntryMinUnrealizedPnlPercent",
]) if (run[k] != null) strategy[k] = Number(run[k]);
for (const k of Object.keys(strategy)) if (strategy[k] === undefined) delete strategy[k];

const args: ReplayArgs = {
  objective: {
    symbol: run.symbol,
    margin: Number(run.margin),
    ...(percent != null && { marginPercentOfBalance: percent }),
    startingBalance: Number(run.startingBalance ?? 10 * Number(run.margin)),
    leverage: Number(run.leverage),
    signalN: Number(run.signalN ?? run.trailingAtrLength),
    trailingAtrLength: Number(run.trailingAtrLength),
    optimizationWindowMinutes: Number(run.optimizationWindowMinutes),
    triggerBufferPercentage: Number(run.triggerBufferPercentage ?? 0.1),
    tickSize: meta.tickSize,
    pricePrecision: meta.pricePrecision,
    leverageBrackets,
  },
  strategy,
  multiplierCandidates: trailMultiplierCandidates(
    Number(run.trailMultiplierMinBound),
    Number(run.trailMultiplierMaxBound),
    Number(run.stepSize ?? 1),
  ),
  keepPositionOnReopt: keep,
  originMs,
  intervalMs: Number(run.updateIntervalMinutes) * 60_000,
  endMs,
  from: { startMs, naturalPnl: 0, virtualPnl: 0 },
  knownMultipliers: [],
};
const firstMs = replayFirstCandleMs(args, startMs);
const cacheDir = process.env.CANDLE_CACHE_DIR;
const cacheFile = cacheDir && `${cacheDir}/${run.symbol}-${firstMs}-${endMs}.bin`;
let columns: Float64Array | undefined;
if (cacheFile) {
  const buf = await fs.readFile(cacheFile).catch(() => null);
  if (buf) columns = new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) as ArrayBuffer);
}
if (!columns) {
  // Eight ranges at once: the database is remote.
  const span = Math.ceil((endMs - firstMs) / 8 / 60_000) * 60_000;
  const parts = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      getCandlesInRange({ symbol: run.symbol, interval: "1m", startMs: firstMs + i * span, endMs: Math.min(endMs, firstMs + (i + 1) * span) }),
    ),
  );
  const rows = parts.flat();
  columns = new Float64Array(rows.length * CANDLE_COLUMNS);
  rows.forEach((c, i) => columns!.set([c.openTime, c.open, c.high, c.low, c.close, c.volume], i * CANDLE_COLUMNS));
  if (cacheFile) await fs.writeFile(cacheFile, new Uint8Array(columns.buffer));
}
const candles = candlesFromColumns(columns);

const t0 = Date.now();
const full = replayBacktest(args, candles);
const fullSec = ((Date.now() - t0) / 1000).toFixed(1);
const key = (t: any) => `${t.side} ${t.entryMs ?? t.entryTimestampMs} ${t.entryPrice ?? t.entryFillPrice} ${t.exitMs ?? t.exitTimestampMs} ${t.exitReason} ${t.virtualExitReason ?? "-"}`;
const n = Math.max(stored.length, full.trades.length);
let same = 0;
let shown = 0;
for (let i = 0; i < n; i++) {
  const a = stored[i] && key(stored[i]);
  const b = full.trades[i] && key(full.trades[i]);
  if (a === b) same++;
  else if (shown++ < 3) console.log(`  trade ${i}\n    dashboard ${a}\n    replay    ${b}`);
}
console.log(`${prefix} ${run.symbol} keep=${keep} candidates=${args.multiplierCandidates.length} candles=${candles.length} (${fullSec}s): same trades ${same}/${n}`);

// Cut points. close mode: replay only from the latest slot, with its multiplier known, like the live bot.
const known = full.multipliers;
let ok = 0;
let open = 0;
let virtual = 0;
let kept = 0;
for (let i = 0; i < cuts; i++) {
  const cut = startMs + Math.floor(((i + 0.37) / cuts) * (endMs - startMs) / 60_000) * 60_000;
  if (cut <= startMs) continue;
  let from = args.from;
  if (!keep) {
    const slot = originMs + Math.floor((cut - originMs) / args.intervalMs) * args.intervalMs;
    from = { startMs: Math.max(startMs, slot === cut ? slot - args.intervalMs : slot), naturalPnl: 0, virtualPnl: 0 };
  }
  const r = replayBacktest({ ...args, from, endMs: cut, knownMultipliers: known }, candles);
  const held = stored.find((t) => t.entryTimestampMs < cut && t.exitTimestampMs >= cut);
  const p = r.openPosition;
  const virtualGone = held?.virtualExitTimestampMs != null && held.virtualExitTimestampMs < cut;
  const match =
    (!held && !p) ||
    (held && p && p.side === held.side && p.entryMs === held.entryTimestampMs && p.entryPrice === held.entryFillPrice &&
      (p.virtualExitReason != null) === virtualGone);
  if (match) ok++;
  else console.log(`  cut ${new Date(cut).toISOString()} dashboard ${held ? key(held) : "flat"} replay ${p ? `${p.side} ${p.entryMs} ${p.entryPrice} ${p.virtualExitReason ?? "-"}` : "flat"}`);
  if (p) open++;
  if (p?.virtualExitReason) virtual++;
  if (p?.keptThroughReopt) kept++;
}
console.log(`  cuts matched ${ok}/${cuts} (open ${open}, of which virtually closed ${virtual}, kept through a reopt ${kept})`);
process.exit(same === n && ok === cuts ? 0 : 1);
