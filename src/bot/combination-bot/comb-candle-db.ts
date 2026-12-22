/**
 * Optional read-only access to the dashboard's `candles` table, so the restart replay does not download a long
 * history from the exchange. Off when DATABASE_URL is empty. DATABASE_URL, DATABASE_SSL and
 * DATABASE_SSL_REJECT_UNAUTHORIZED mean the same as in the dashboard (its src/db/client.ts).
 */
import { Pool } from "pg";

const MINUTE_MS = 60_000;
export const CANDLE_COLUMNS = 6;
const PARALLEL_READS = 4;
const QUERY_TIMEOUT_MS = 60_000;

let pool: Pool | undefined;

/** The dashboard stores Binance mainnet futures candles only. */
export function isCandleDbEnabled(): boolean {
  return (
    !!process.env.DATABASE_URL?.trim() &&
    (process.env.EXCHANGE_ADAPTER || "binance").toLowerCase() === "binance" &&
    process.env.IS_TESTNET !== "true"
  );
}

/** Same rules as the dashboard. An sslmode in the URL still wins over this, also there. */
function databaseSsl(): { rejectUnauthorized: boolean } | false | undefined {
  const mode = process.env.DATABASE_SSL?.trim().toLowerCase() ?? "";
  const reject = process.env.DATABASE_SSL_REJECT_UNAUTHORIZED?.trim().toLowerCase() ?? "";
  const rejectUnauthorized = !["false", "0", "no", "n", "off"].includes(reject);
  if (["require", "true", "1", "yes", "on"].includes(mode) || !rejectUnauthorized) return { rejectUnauthorized };
  return ["disable", "false", "0", "no", "off"].includes(mode) ? false : undefined;
}

function getPool(): Pool {
  if (pool) return pool;
  pool = new Pool({
    connectionString: process.env.DATABASE_URL!.trim(),
    ssl: databaseSsl(),
    max: PARALLEL_READS,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    query_timeout: QUERY_TIMEOUT_MS,
    // The bot must never write here, whatever the account allows.
    options: "-c default_transaction_read_only=on",
  });
  // Without a listener, a dropped idle connection would end the process.
  pool.on("error", (error) => console.warn("[COMB] candle database idle connection error:", error.message));
  return pool;
}

/** Stored 1m candles with openTime in [startMs, endMs), sorted. Can have holes. */
export async function readCandlesFromDb(symbol: string, startMs: number, endMs: number): Promise<Float64Array> {
  const db = getPool();
  const span = Math.max(MINUTE_MS, Math.ceil((endMs - startMs) / PARALLEL_READS / MINUTE_MS) * MINUTE_MS);
  const parts = await Promise.all(
    Array.from({ length: PARALLEL_READS }, async (_, i) => {
      const from = startMs + i * span;
      const to = Math.min(endMs, from + span);
      if (from >= to) return [];
      const { rows } = await db.query<Array<string | number>>({
        rowMode: "array",
        text: `select open_time_ms, open, high, low, close, volume from candles
               where symbol = $1 and interval = '1m' and open_time_ms >= $2 and open_time_ms < $3
               order by open_time_ms`,
        values: [symbol, from, to],
      });
      return rows;
    }),
  );
  const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0) * CANDLE_COLUMNS);
  let o = 0;
  for (const rows of parts) for (const row of rows) for (let k = 0; k < CANDLE_COLUMNS; k++) out[o++] = Number(row[k]);
  return out;
}
