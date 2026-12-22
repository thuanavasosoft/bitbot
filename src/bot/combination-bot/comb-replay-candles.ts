/**
 * Closed 1m candles for the restart replay, as a flat Float64Array: [openTime, open, high, low, close, volume] per bar.
 * Long histories are cached on disk, so only the first restart loads them: from the candle database when it is
 * configured (comb-candle-db.ts), with the exchange for whatever is missing there.
 */
import { promises as fs } from "fs";
import path from "path";
import { CANDLE_COLUMNS } from "./comb-candle-db";
import type { Candle } from "./comb-trail-backtest";
import type { ICandleInfo } from "@/services/exchange-service/exchange-type";

const MINUTE_MS = 60_000;
export { CANDLE_COLUMNS };
/** One 1500-candle Binance request per chunk (its adapter re-reads 100 minutes before the start). */
const CHUNK_MINUTES = 1400;
/** Pause between chunks, shared by all symbols: about 1200 of Binance's 2400 request weight per minute. */
const CHUNK_PAUSE_MS = 500;
/** The newest bars are not cached: the exchange can still correct them. */
const CACHE_SETTLE_MS = 5 * MINUTE_MS;

/** The last day always comes from the exchange: a stored bar can have been saved before it closed. */
const HISTORY_SETTLE_MS = 24 * 60 * MINUTE_MS;

/** Sorted columns with openTime in [startMs, endMs). Holes are filled from the exchange. */
export type ReadHistory = (startMs: number, endMs: number) => Promise<Float64Array>;
export type FetchCandles = (startMs: number, endMs: number) => Promise<ICandleInfo[]>;

export function candlesFromColumns(columns: Float64Array): Candle[] {
  const out: Candle[] = new Array(columns.length / CANDLE_COLUMNS);
  for (let i = 0, o = 0; i < out.length; i++, o += CANDLE_COLUMNS) {
    out[i] = {
      openTime: columns[o],
      closeTime: columns[o] + MINUTE_MS - 1,
      open: columns[o + 1],
      high: columns[o + 2],
      low: columns[o + 3],
      close: columns[o + 4],
      volume: columns[o + 5],
    };
  }
  return out;
}

function firstOpen(c: Float64Array): number {
  return c[0];
}
function lastOpen(c: Float64Array): number {
  return c[c.length - CANDLE_COLUMNS];
}

/** Rows with openTime in [startMs, endMs). */
export function sliceColumns(columns: Float64Array, startMs: number, endMs: number): Float64Array {
  const bound = (ms: number): number => {
    let lo = 0;
    let hi = columns.length / CANDLE_COLUMNS;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (columns[mid * CANDLE_COLUMNS] < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo * CANDLE_COLUMNS;
  };
  return columns.slice(bound(startMs), bound(endMs));
}

function concatColumns(parts: Float64Array[]): Float64Array {
  const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

let fetchQueue: Promise<unknown> = Promise.resolve();
function queued<T>(task: () => Promise<T>): Promise<T> {
  const run = fetchQueue.then(task);
  fetchQueue = run.catch(() => undefined).then(() => new Promise((r) => setTimeout(r, CHUNK_PAUSE_MS)));
  return run;
}

async function download(fetchCandles: FetchCandles, startMs: number, endMs: number): Promise<Float64Array> {
  const parts: Float64Array[] = [];
  for (let from = startMs; from < endMs; from += CHUNK_MINUTES * MINUTE_MS) {
    const to = Math.min(endMs, from + CHUNK_MINUTES * MINUTE_MS);
    const raw = await queued(() => fetchCandles(from, to));
    const byOpen = new Map<number, ICandleInfo>();
    for (const c of raw) if (c && c.openTime >= from && c.openTime < to) byOpen.set(c.openTime, c);
    const rows = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime);
    const part = new Float64Array(rows.length * CANDLE_COLUMNS);
    rows.forEach((c, i) =>
      part.set([c.openTime, c.openPrice, c.highPrice, c.lowPrice, c.closePrice, c.volume], i * CANDLE_COLUMNS),
    );
    parts.push(part);
  }
  return concatColumns(parts);
}

/** Missing ranges of [startMs, endMs). Holes less than one request apart are joined. */
export function missingRanges(columns: Float64Array, startMs: number, endMs: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const add = (from: number, to: number) => {
    const last = out[out.length - 1];
    if (last && to - last[0] <= CHUNK_MINUTES * MINUTE_MS) last[1] = to;
    else out.push([from, to]);
  };
  let expected = startMs;
  for (let o = 0; o < columns.length; o += CANDLE_COLUMNS) {
    if (columns[o] > expected) add(expected, columns[o]);
    expected = columns[o] + MINUTE_MS;
  }
  if (expected < endMs) add(expected, endMs);
  return out;
}

async function load(
  fetchCandles: FetchCandles,
  readHistory: ReadHistory | undefined,
  startMs: number,
  endMs: number,
): Promise<Float64Array> {
  const historyEnd = endMs - HISTORY_SETTLE_MS;
  if (!readHistory || historyEnd <= startMs) return download(fetchCandles, startMs, endMs);
  let history: Float64Array;
  try {
    history = await readHistory(startMs, historyEnd);
  } catch (error) {
    console.warn("[COMB] candle database failed, using the exchange:", error instanceof Error ? error.message : error);
    return download(fetchCandles, startMs, endMs);
  }
  const parts: Float64Array[] = [];
  let from = startMs;
  for (const [missingFrom, missingTo] of missingRanges(history, startMs, endMs)) {
    parts.push(sliceColumns(history, from, missingFrom), await download(fetchCandles, missingFrom, missingTo));
    from = missingTo;
  }
  parts.push(sliceColumns(history, from, endMs));
  return concatColumns(parts);
}

async function readColumns(file: string): Promise<Float64Array | null> {
  try {
    const buf = await fs.readFile(file);
    if (!buf.length || buf.length % (CANDLE_COLUMNS * 8) !== 0) return null;
    return new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) as ArrayBuffer);
  } catch {
    return null;
  }
}

/** Write then rename, so another bot process never reads a half-written file. */
export async function writeFileAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

/**
 * Candles with openTime in [startMs, endMs). Throws when the newest bar or more than 0.1% of the range is missing,
 * because a replay on incomplete candles can end in the wrong position.
 */
export async function loadReplayCandles(args: {
  fetchCandles: FetchCandles;
  /** Optional faster source for old candles. */
  readHistory?: ReadHistory;
  startMs: number;
  endMs: number;
  /** Omit to skip the disk cache. */
  cacheFile?: string;
}): Promise<Float64Array> {
  const { fetchCandles, readHistory, startMs, endMs, cacheFile } = args;
  let columns = cacheFile ? await readColumns(cacheFile) : null;
  // A cache that does not touch the requested range would leave a hole.
  if (columns && (lastOpen(columns) + MINUTE_MS < startMs || firstOpen(columns) > endMs)) columns = null;

  let changed = false;
  if (!columns) {
    columns = await load(fetchCandles, readHistory, startMs, endMs);
    changed = true;
  } else {
    const head = startMs < firstOpen(columns) ? await load(fetchCandles, readHistory, startMs, firstOpen(columns)) : null;
    const tailFrom = lastOpen(columns) + MINUTE_MS;
    const tail = tailFrom < endMs ? await load(fetchCandles, readHistory, tailFrom, endMs) : null;
    if (head?.length || tail?.length) {
      columns = concatColumns([head ?? new Float64Array(0), columns, tail ?? new Float64Array(0)]);
      changed = true;
    }
  }

  const result = sliceColumns(columns, startMs, endMs);
  if (!result.length || lastOpen(result) !== endMs - MINUTE_MS) {
    throw new Error(`candle ${new Date(endMs - MINUTE_MS).toISOString()} is not available yet`);
  }
  const expected = (endMs - startMs) / MINUTE_MS;
  const missing = expected - result.length / CANDLE_COLUMNS;
  if (missing > expected * 0.001) throw new Error(`${missing} of ${expected} candles are missing`);

  if (cacheFile && changed) {
    const settled = sliceColumns(columns, 0, endMs - CACHE_SETTLE_MS);
    await writeFileAtomic(cacheFile, new Uint8Array(settled.buffer, settled.byteOffset, settled.byteLength)).catch((error) =>
      console.warn(`[COMB] could not write candle cache ${cacheFile}:`, error),
    );
  }
  return result;
}
