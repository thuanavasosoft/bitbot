/**
 * After a process restart, puts the bot back on the position the backtest holds right now.
 *
 * The backtest starts at OPTIMIZATION_LOOP_START_TIME and is replayed on the dashboard engine
 * (comb-backtest-replay.ts). Then it is compared with the exchange:
 *
 *   backtest          exchange      result
 *   flat              flat          wait for a breakout
 *   open              same side     manage the exchange position
 *   open              flat          follow it virtually, no order
 *   left virtually    flat          follow it virtually, no order
 *   anything else     open          pause the symbol and alert; nothing is closed automatically
 */
import path from "path";
import { createHash } from "crypto";
import { promises as fs } from "fs";
import { fileURLToPath } from "url";
import { Worker } from "worker_threads";
import BigNumber from "bignumber.js";
import ExchangeService from "@/services/exchange-service/exchange-service";
import type { IPosition } from "@/services/exchange-service/exchange-type";
import { calcLiquidationPrice } from "@/utils/maths.util";
import type CombBotInstance from "./comb-bot-instance";
import type { CombSignalResult, JustManuallyClosedBy } from "./comb-types";
import { badEntryMfePullbackFraction, matchingBadEntryFilters } from "./comb-bad-entry-filters";
import { withRetries, isTransientError } from "./comb-retry";
import { toDashboardBadEntryFilters } from "./comb-tools-rc";
import { getLatestCombOptimizationSlotMs } from "./comb-utils";
import { trailMultiplierCandidates } from "./comb-trail-backtest";
import {
  replayFirstCandleMs,
  type ReplayArgs,
  type ReplayCursor,
  type ReplayOpenPosition,
  type ReplayResult,
  type ReplayStrategyArgs,
} from "./comb-backtest-replay";
import type { ReplayWorkerData, ReplayWorkerMessage } from "./comb-backtest-replay-worker";
import { isCandleDbEnabled, readCandlesFromDb } from "./comb-candle-db";
import { loadReplayCandles, writeFileAtomic } from "./comb-replay-candles";

const MINUTE_MS = 60_000;
const REPLAY_ATTEMPTS = 3;
const REPLAY_RETRY_MS = 15_000;
/** Each pass replays the minutes that closed during the previous one. */
const MAX_CATCH_UP_PASSES = 6;
/** Average entry further than this from the backtest entry is reported: it may be another trade. */
const ENTRY_GAP_WARN_PERCENT = 1;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

export type RestoreAction = "flat" | "adopt" | "virtual" | "mismatch";

export function decideRestore(
  backtest: Pick<ReplayOpenPosition, "side" | "virtualExitReason"> | null,
  exchange: Pick<IPosition, "side"> | undefined,
): RestoreAction {
  if (!exchange) return backtest ? "virtual" : "flat";
  if (!backtest || backtest.virtualExitReason != null || backtest.side !== exchange.side) return "mismatch";
  return "adopt";
}

/** Why the exchange is flat while the backtest still follows this position. */
export function restoredVirtualReason(
  p: Pick<ReplayOpenPosition, "virtualOpenSkipped" | "virtualExitReason">,
): JustManuallyClosedBy {
  if (p.virtualOpenSkipped) return "skip_virtual_open";
  switch (p.virtualExitReason) {
    case "stop_loss":
      return "margin_stop_loss";
    case "take_profit":
      return "hard_take_profit";
    case "bad_signal":
      return "bad_signal";
    case "trail_cut":
      return "trail_cut";
    default:
      return "restored_virtual";
  }
}

/**
 * Notional to buy back after a partial take profit, or null when the exchange size does not show that cut.
 * The backtest can have cut while the bot was down; buying back then would oversize the position.
 */
export function confirmedPartialNotional(args: {
  exchangeNotional: number;
  fullNotional: number;
  amountPercent: number;
}): number | null {
  const { exchangeNotional, fullNotional, amountPercent } = args;
  if (!(fullNotional > 0) || !(amountPercent > 0) || !(amountPercent < 100)) return null;
  const expected = fullNotional * (1 - amountPercent / 100);
  // Tolerance is a quarter of the cut, so a full-size position never passes.
  if (Math.abs(exchangeNotional - expected) > fullNotional * (amountPercent / 100) * 0.25) return null;
  return fullNotional * (amountPercent / 100);
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** One replay at a time across symbols: each holds a full candle history in memory. */
let replayQueue: Promise<unknown> = Promise.resolve();
function runReplayQueued(data: ReplayWorkerData): Promise<ReplayResult> {
  const run = replayQueue.then(() => runReplayWorker(data));
  replayQueue = run.catch(() => undefined);
  return run;
}

function runReplayWorker(data: ReplayWorkerData): Promise<ReplayResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "comb-backtest-replay-worker.js"), { workerData: data, execArgv: [] });
    worker.once("message", (message: ReplayWorkerMessage) => {
      if (message.ok) resolve(message.result);
      else reject(new Error(message.error));
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Replay worker exited with code ${code} and no result`)));
  });
}

class CombPositionRestore {
  /** True once this process has matched the bot with the backtest. Later entries into "starting" skip it. */
  done = false;

  constructor(private bot: CombBotInstance) {}

  fetchExchangePosition(): Promise<IPosition | undefined> {
    return withRetries(() => ExchangeService.getPosition(this.bot.symbol), {
      label: "[COMB] getPosition (restore)",
      retries: 5,
      minDelayMs: 5000,
      isTransientError,
      onRetry: ({ label, error }) => console.warn(`${label} retrying:`, error),
    });
  }

  /** "paused": the caller must move to the stopped state. /resume_symbol runs the restore again. */
  async run(): Promise<"flat" | "restored" | "paused"> {
    const bot = this.bot;
    const originMs = bot.optimizationLoopStartTimeMs;
    if (originMs == null || originMs >= Date.now() - MINUTE_MS) {
      const exchange = await this.fetchExchangePosition();
      if (exchange) {
        return this.pause(exchange, "OPTIMIZATION_LOOP_START_TIME is not set or not in the past, so there is no backtest to compare it with.");
      }
      this.done = true;
      return "flat";
    }

    bot.queueMsg(
      `🔄 Checking which position the backtest holds now (start ${iso(originMs)}, prevent close on reopt ${bot.preventReoptClose ? "ON" : "OFF"}).` +
        (bot.preventReoptClose && !isCandleDbEnabled() ? " The first start downloads the whole candle history and can take several minutes." : ""),
    );

    let replay: ReplayResult | undefined;
    let failure = "";
    for (let attempt = 1; attempt <= REPLAY_ATTEMPTS && !replay; attempt++) {
      try {
        replay = await this.replay(originMs);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        console.error(`[COMB] restore replay failed symbol=${bot.symbol} attempt=${attempt}:`, error);
        if (attempt < REPLAY_ATTEMPTS) await new Promise((r) => setTimeout(r, REPLAY_RETRY_MS));
      }
    }

    // Read after the replay: it can take minutes.
    const exchange = await this.fetchExchangePosition();
    // Paused or removed meanwhile: check again on the next start.
    if (bot.isStopped) return "paused";
    if (!replay) {
      if (exchange) return this.pause(exchange, `The backtest replay failed: ${failure}`);
      this.announce(
        `⚠️ ${bot.symbol}: the backtest replay failed, so the bot starts without a position and waits for a new breakout. ` +
          `It may enter while the backtest still holds one.\nError: ${failure}`,
      );
      this.done = true;
      return "flat";
    }

    const held = replay.openPosition;
    const action = decideRestore(held, exchange);
    console.log(
      `[COMB] restore symbol=${bot.symbol} action=${action} backtest=${held ? `${held.side}@${held.entryPrice} ${iso(held.entryMs)} virtualExit=${held.virtualExitReason ?? "none"}` : "flat"} exchange=${exchange ? `${exchange.side}@${exchange.avgPrice} size=${exchange.size}` : "flat"}`,
    );
    if (action === "mismatch") {
      return this.pause(
        exchange!,
        !held
          ? "The backtest holds no position now."
          : held.side !== exchange!.side
            ? `The backtest is ${held.side.toUpperCase()} since ${iso(held.entryMs)}.`
            : `The backtest already closed its ${held.side.toUpperCase()} (${held.virtualExitReason}) at ${iso(held.virtualExitTimestampMs ?? held.entryMs)}.`,
      );
    }

    this.done = true;
    if (!held) {
      bot.queueMsg("✅ The backtest holds no position now. Waiting for a breakout.");
      return "flat";
    }
    this.apply(held, exchange);
    return "restored";
  }

  // ---------------------------------------------------------------- replay

  private async replay(originMs: number): Promise<ReplayResult> {
    const bot = this.bot;
    const keep = bot.preventReoptClose;
    const intervalMs = bot.updateIntervalMinutes * MINUTE_MS;
    const base = this.buildReplayArgs(originMs, intervalMs);
    // Kept positions chain across reoptimizations, so only those need the whole history (and the cache).
    const files = keep ? this.cacheFiles(base) : undefined;
    const known = new Map<number, number>(files ? await this.readMultipliers(files.multipliers) : []);

    let from: ReplayCursor = { startMs: originMs, naturalPnl: 0, virtualPnl: 0 };
    let result: ReplayResult | undefined;
    for (let pass = 0; pass < MAX_CATCH_UP_PASSES; pass++) {
      const endMs = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
      if (result && endMs <= from.startMs) break;

      // A slot can pass during a long replay. Its multiplier is also the live one.
      const slotMs = getLatestCombOptimizationSlotMs(originMs, bot.updateIntervalMinutes, endMs)!;
      if (bot.currTrailMultiplier == null || slotMs > bot.lastOptimizationAtMs) {
        await bot.combUtils.updateCurrTrailMultiplier();
        if (bot.currTrailMultiplier != null) bot.trailingStopMultiplier = bot.currTrailMultiplier;
      }
      if (bot.currTrailMultiplier != null) known.set(bot.lastOptimizationAtMs, bot.currTrailMultiplier);

      if (!keep) {
        // Every slot closes the position, so nothing before the latest slot matters.
        if (slotMs === endMs) return { openPosition: null, lastSegment: { ...from, startMs: slotMs }, multipliers: [], trades: [] };
        from = { startMs: slotMs, naturalPnl: 0, virtualPnl: 0 };
      }

      const args: ReplayArgs = { ...base, endMs, from, knownMultipliers: [...known.entries()] };
      const columns = await loadReplayCandles({
        fetchCandles: (startMs, toMs) =>
          withRetries(() => ExchangeService.getCandles(bot.symbol, new Date(startMs), new Date(toMs), "1Min"), {
            label: "[COMB] getCandles (restore)",
            retries: 5,
            minDelayMs: 5000,
            isTransientError,
            onRetry: ({ label, error }) => console.warn(`${label} retrying:`, error),
          }),
        ...(isCandleDbEnabled() && {
          readHistory: (startMs: number, toMs: number) => readCandlesFromDb(bot.symbol, startMs, toMs),
        }),
        startMs: replayFirstCandleMs(args, from.startMs),
        endMs,
        cacheFile: files?.candles,
      });
      result = await runReplayQueued({ args, columns });
      from = result.lastSegment;
      for (const [slot, mult] of result.multipliers) known.set(slot, mult);

      if (Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS === endMs) break;
    }
    if (files) {
      await writeFileAtomic(files.multipliers, JSON.stringify([...known.entries()])).catch((error) =>
        console.warn(`[COMB] could not write multiplier cache symbol=${bot.symbol}:`, error),
      );
    }
    return result!;
  }

  private buildReplayArgs(originMs: number, intervalMs: number): Omit<ReplayArgs, "endMs" | "from" | "knownMultipliers"> {
    const bot = this.bot;
    const percentMode = bot.tradeMarginMode === "percent_balance" && bot.marginPercentOfBalance != null;
    const { min, max } = bot.trailMultiplierBounds;
    const step = Number.isFinite(bot.trailBoundStepSize) && bot.trailBoundStepSize > 0 ? bot.trailBoundStepSize : 1;
    const strategy: ReplayStrategyArgs = {
      ...(percentMode && { marginPercentBasis: "virtual_independent" as const }),
      ...(bot.isMarginStopLossEnabled() && { stopLossPercentage: bot.marginStopLossPercent }),
      ...(bot.isHardTakeProfitEnabled() && { takeProfitPercentage: bot.hardTakeProfitPercent }),
      ...(bot.badEntryFilters.length > 0 && { badEntryFilters: toDashboardBadEntryFilters(bot.badEntryFilters) }),
      ...(bot.isPartialTakeProfitEnabled() && {
        partialUpnlTpAmountPercent: bot.partialTpAmountPercent,
        partialTpSrRangePercent: bot.partialTpSrRangePercent,
        partialTpRocThreshold: bot.partialTpRocThreshold,
        partialTpReaddRomPercent: bot.partialTpReaddRomPercent,
        partialTpRepeatCycle: bot.partialTpRepeatCycle,
      }),
      ...(bot.isScaleInEnabled() && {
        scaleInMinUnrealizedPnlPercent: bot.scaleInMinUnrealizedPnlPercent,
        scaleInMarginPercent: bot.scaleInMarginPercent,
      }),
      ...(bot.isTrailCutEnabled() && {
        trailTightenCutPercent: bot.trailCutPercent,
        trailTightenCutMode: bot.trailCutMode,
        ...(bot.trailCutMinMfePercent != null && { trailTightenMinMfePercent: bot.trailCutMinMfePercent }),
        ...(bot.trailCutStallMinutes != null && { trailTightenMinStallMinutes: bot.trailCutStallMinutes }),
        ...(bot.trailCutMaxRocClose != null && { trailTightenMaxRocClose: bot.trailCutMaxRocClose }),
      }),
    };
    return {
      objective: bot.combUtils.buildObjectiveConfig(),
      strategy,
      multiplierCandidates: trailMultiplierCandidates(min, max, step),
      keepPositionOnReopt: bot.preventReoptClose,
      originMs,
      intervalMs,
    };
  }

  /** Candles depend only on the symbol; multipliers also on everything the objective reads. */
  private cacheFiles(base: ReturnType<CombPositionRestore["buildReplayArgs"]>): { candles: string; multipliers: string } {
    const dir = path.join(process.cwd(), ".cache", "comb-restore");
    const market = `${process.env.EXCHANGE_ADAPTER || "binance"}${process.env.IS_TESTNET === "true" ? "-testnet" : ""}-${this.bot.symbol}`;
    const hash = createHash("sha256")
      .update(JSON.stringify([base.objective, base.multiplierCandidates, base.originMs, base.intervalMs]))
      .digest("hex")
      .slice(0, 16);
    return { candles: path.join(dir, `${market}-1m.bin`), multipliers: path.join(dir, `${market}-mult-${hash}.json`) };
  }

  private async readMultipliers(file: string): Promise<Array<[number, number]>> {
    try {
      const rows = JSON.parse(await fs.readFile(file, "utf8")) as unknown;
      return Array.isArray(rows) ? rows.filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1])) : [];
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------- apply

  private apply(held: ReplayOpenPosition, exchange: IPosition | undefined): void {
    const bot = this.bot;
    const position = exchange ?? this.buildVirtualPosition(held);
    const notes: string[] = [];

    bot.currActivePosition = position;
    bot.justManuallyClosedBy = exchange ? undefined : restoredVirtualReason(held);
    bot.virtualCloseNetPnl = undefined;
    bot.isClosingPosition = false;
    bot.isFinalizingPosition = false;
    // A virtual position has no PnL left to book.
    bot.isPnlRecorded = !exchange;
    if (!exchange) bot.lastNetPnl = 0;
    bot.nextEntryAllowedAtMs = undefined;
    bot.virtualTrailMultiplier = undefined;
    bot.virtualTrailDynamic = false;
    // Kept through a reoptimization: the position stays on the multiplier it was opened with.
    bot.temporaryTrailMultiplier = held.keptThroughReopt ? held.trailMultiplier : undefined;

    bot.entryCandleOpenMs = held.entryMs;
    bot.lastEntryTime = held.entryMs;
    bot.entryWsPrice = { price: exchange ? exchange.avgPrice : held.entryPrice, time: new Date(held.entryMs) };
    bot.lastEntrySignal = this.toEntrySignal(held);

    // An add moved the exchange average, so the original entry is only known from the backtest.
    const averageMoved = held.scaleInDone || (held.partialCycleDidPartial && !held.partialReaddArmed);
    const entryPrice = exchange && !averageMoved ? exchange.avgPrice : held.entryPrice;
    if (bot.isEquitySizingEnabled()) {
      bot.currPositionTradeMargin = exchange
        ? new BigNumber(exchange.size).abs().times(exchange.avgPrice).div(bot.leverage).toNumber()
        : bot.margin;
    }
    bot.beginPartialCycle(entryPrice);

    bot.resetTrailingStopTracking();
    bot.beginTrailCut(held.breakoutLevel);
    if (bot.isTrailCutEnabled()) {
      bot.trailCutBestPrice = held.bestPrice;
      bot.trailCutStallSinceMs = held.bestPriceMs;
      if (exchange && held.trailTightened) {
        bot.trailCutTightened = true;
        bot.trailCutArmedFromAdverse = held.trailCutArmedFromAdverse;
        if (held.trailCutStop != null) {
          const buffer = bot.triggerBufferPercentage / 100 || 0;
          bot.trailCutStop = {
            side: held.side,
            rawLevel: held.trailCutStop,
            bufferedLevel: held.trailCutStop * (held.side === "long" ? 1 + buffer : 1 - buffer),
          };
        }
      }
    }

    if (exchange) {
      const closeFilters = matchingBadEntryFilters(bot.badEntryFilters, bot.lastEntrySignal, held.side).filter(
        (f) => f.action === "virtual_close",
      );
      bot.isBadEntrySignal = closeFilters.length > 0;
      bot.badEntryCloseArmed = held.badEntryCloseArmed;
      bot.badEntryMfePercent = held.badEntryMfePercent;
      bot.badEntryArmedPullbackFracs = [...held.badEntryArmedPullbackFracs];
      bot.badEntryArmedFilterIdx = held.badEntryCloseArmed
        ? closeFilters
            .filter((f) => held.badEntryArmedPullbackFracs.includes(badEntryMfePullbackFraction(f)))
            .map((f) => bot.badEntryFilters.indexOf(f))
        : [];

      if (held.scaleInDone) {
        // Never add late: the backtest price is gone.
        bot.scaleInDone = true;
        bot.scaleInFillPrice = held.scaleInFillPrice;
        notes.push("The backtest already scaled in. If that happened while the bot was down, the exchange size is smaller; it will not be added now.");
      }
      if (held.partialCycleDidPartial) {
        bot.partialCycleDidPartial = true;
        bot.partialScaleOutCount = 1;
        if (held.partialReaddArmed) this.restorePartialReadd(held, exchange, notes);
      }
      const gap = Math.abs(exchange.avgPrice / held.entryPrice - 1) * 100;
      if (!averageMoved && gap > ENTRY_GAP_WARN_PERCENT) {
        notes.push(`⚠️ The exchange entry is ${gap.toFixed(2)}% away from the backtest entry. Check that it is the same trade.`);
      }
    }
    bot.updateCurrStopLossFromPosition();
    bot.updateCurrTakeProfitFromPosition();
    bot.updateCurrPartialReaddPriceFromPosition();

    this.announce(
      `${exchange ? "♻️" : "👻"} ${bot.symbol}: ${held.side.toUpperCase()} position restored after restart\n` +
        `Backtest entry: ${new BigNumber(held.entryPrice).decimalPlaces(bot.pricePrecision).toString()} at ${iso(held.entryMs)}\n` +
        (exchange
          ? `Exchange: size ${exchange.size} · entry ${exchange.avgPrice}\nThe bot manages this position again.\n`
          : `Exchange: no position. The bot follows it virtually, without an order` +
            (held.virtualExitReason ? ` (the backtest closed it: ${held.virtualOpenSkipped ? "skipped by an entry filter" : held.virtualExitReason})` : "") +
            `. No new entry until it ends.\n`) +
        `Trail multiplier: ×${bot.getEffectiveTrailMultiplier()}` +
        (notes.length ? `\n${notes.join("\n")}` : ""),
    );
  }

  private restorePartialReadd(held: ReplayOpenPosition, exchange: IPosition, notes: string[]): void {
    const bot = this.bot;
    // With percent sizing the entry margin is lost in the restart, so the cut cannot be confirmed.
    const notional =
      bot.isEquitySizingEnabled() || held.scaleInDone
        ? null
        : confirmedPartialNotional({
            exchangeNotional: Math.abs(exchange.size) * exchange.avgPrice,
            fullNotional: bot.margin * bot.leverage,
            amountPercent: bot.partialTpAmountPercent ?? 0,
          });
    if (notional == null) {
      notes.push("⚠️ The backtest took a partial profit and waits to buy it back. The exchange size does not confirm that cut, so the bot will not buy back.");
      return;
    }
    bot.partialReaddArmed = true;
    bot.partialCycleClosedNotional = notional;
  }

  private buildVirtualPosition(held: ReplayOpenPosition): IPosition {
    const bot = this.bot;
    const notional = new BigNumber(bot.margin).times(bot.leverage);
    return {
      id: -Date.now(),
      symbol: bot.symbol,
      size: notional
        .div(held.entryPrice)
        .decimalPlaces(bot.symbolInfo?.basePrecision ?? 8, BigNumber.ROUND_DOWN)
        .toNumber(),
      side: held.side,
      notional: notional.toNumber(),
      leverage: bot.leverage,
      unrealizedPnl: 0,
      realizedPnl: 0,
      avgPrice: held.entryPrice,
      liquidationPrice: bot.leverage > 1 ? calcLiquidationPrice(held.side, held.entryPrice, bot.leverage) : 0,
      maintenanceMargin: notional.times(bot.symbolInfo?.maintenanceMarginRate ?? 0).toNumber(),
      initialMargin: bot.margin,
      marginMode: "virtual",
      createTime: held.entryMs,
      updateTime: held.entryMs,
    };
  }

  private toEntrySignal(held: ReplayOpenPosition): CombSignalResult | null {
    const signal = held.entrySignal;
    if (!signal) return null;
    return {
      resistance: signal.resistance,
      support: signal.support,
      atr: signal.atr,
      resistanceCandleTsMs: signal.resistanceCandleTsMs,
      supportCandleTsMs: signal.supportCandleTsMs,
      roc: signal.roc,
      stdDev: signal.stdDev,
    };
  }

  /**
   * Keep the exchange position untouched and hold the symbol. Paused, not stopped, so that /resume_symbol
   * runs the whole check again.
   */
  private pause(exchange: IPosition, why: string): "paused" {
    const bot = this.bot;
    this.announce(
      `🚨 ${bot.symbol}: the exchange position does not match the backtest. The symbol is paused.\n` +
        `Exchange: ${exchange.side.toUpperCase()} size ${exchange.size} · entry ${exchange.avgPrice}\n${why}\n` +
        `The bot did not close it and does NOT manage it: no stop loss, no trailing stop.\n` +
        `Close it on the exchange, then send /resume_symbol ${bot.symbol} in the general channel.`,
    );
    bot.stopInstance("exchange position does not match the backtest", true);
    return "paused";
  }

  private announce(message: string): void {
    this.bot.queueMsgPriority(message);
    this.bot.combinationBot.queueGeneralMessage(`[COMB] ${message}`);
  }
}

export default CombPositionRestore;
