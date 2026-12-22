import ExchangeService from "@/services/exchange-service/exchange-service";
import { runBacktestPool } from "./comb-trail-backtest-pool";
import {
  buildTrailObjectiveArgs,
  pickBestTrailMultiplier,
  sliceObjectiveCandles,
  trailMultiplierCandidates,
  trailObjectiveWindow,
  type TrailObjectiveConfig,
} from "./comb-trail-backtest";
import { withRetries, isTransientError } from "./comb-retry";
import BigNumber from "bignumber.js";
import { formatFeeAwarePnLLine } from "@/utils/strings.util";
import { calc_UnrealizedPnl } from "@/utils/maths.util";
import type CombBotInstance from "./comb-bot-instance";
import type { CombSignalParams } from "./comb-types";
import type { ICandleInfo, IPosition } from "@/services/exchange-service/exchange-type";

export const COMB_DEFAULT_SIGNAL_PARAMS: Omit<CombSignalParams, "N"> = {
  atr_len: 14,
  K: 5,
  ema_period: 10,
};

const MS_PER_MINUTE_COMB_OPT = 60_000;

/**
 * Latest reoptimization slot on the grid `startTime + k * interval`.
 * If `now` is before `startTime`, returns `startTime - interval` so the next due is `startTime`.
 */
export function getLatestCombOptimizationSlotMs(
  startTimeMs: number,
  updateIntervalMinutes: number,
  nowMs: number
): number | undefined {
  const intervalMs = updateIntervalMinutes * MS_PER_MINUTE_COMB_OPT;
  if (!Number.isFinite(startTimeMs) || startTimeMs <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return undefined;
  }
  if (nowMs < startTimeMs) return startTimeMs - intervalMs;
  const k = Math.floor((nowMs - startTimeMs) / intervalMs);
  return startTimeMs + k * intervalMs;
}

/** When an optimization-loop start time is configured, treat last opt as the latest grid slot. */
export function snapCombLastOptimizationToSchedule(bot: CombBotInstance, nowMs: number = Date.now()): void {
  const startMs = bot.optimizationLoopStartTimeMs;
  if (startMs == null || startMs <= 0) return;
  const slot = getLatestCombOptimizationSlotMs(startMs, bot.updateIntervalMinutes, nowMs);
  if (slot == null) return;
  bot.lastOptimizationAtMs = slot;
}

/**
 * Remaining ms until the next optimization fire. Uses `lastOptimizationAtMs + interval + 1s`, matching
 * `comb-optimization-loop` log line and `updateCurrTrailMultiplier` timing (not UTC minute snapping),
 * so the countdown moves smoothly with `nowMs`.
 */
export function getCombNextOptimizationRemainingMs(
  lastOptimizationAtMs: number,
  updateIntervalMinutes: number,
  nowMs: number
): number {
  const intervalMs = updateIntervalMinutes * MS_PER_MINUTE_COMB_OPT;
  if (lastOptimizationAtMs > 0) {
    const nextFireMs = lastOptimizationAtMs + intervalMs + 1000;
    return Math.max(0, nextFireMs - nowMs);
  }
  const nextDueMs = Math.ceil(nowMs / MS_PER_MINUTE_COMB_OPT) * MS_PER_MINUTE_COMB_OPT;
  const nextFireMs = nextDueMs + 1000;
  return Math.max(0, nextFireMs - nowMs);
}

/** E.g. `11h59m` — same style as "Last optimized" lines. */
export function formatDurationAsHoursMinutes(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  return `${hours}h${minutes}m`;
}

/**
 * Candle/info line: last optimization age plus countdown to next reoptimization (e.g. 11h59m).
 * `nowForAgeMs` should match the chart message timestamp (typically minute-floored `Date` used elsewhere in the watcher).
 */
export function formatCombOptimizationAgeMessage(bot: CombBotInstance, nowForAgeMs: number): string {
  const remainingMs = getCombNextOptimizationRemainingMs(
    bot.lastOptimizationAtMs,
    bot.updateIntervalMinutes,
    nowForAgeMs
  );
  const nextIn = formatDurationAsHoursMinutes(Math.floor(remainingMs / 1000));
  if (bot.lastOptimizationAtMs > 0) {
    const elapsedMs = nowForAgeMs - bot.lastOptimizationAtMs;
    const totalSeconds = Math.floor(elapsedMs / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return `\nLast optimized: ${hours}h${minutes}m\nNext reoptimization in: ${nextIn}`;
  }
  return `\nLast optimized: N/A\nNext reoptimization in: ${nextIn}`;
}

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

export type CombTickRoundMode = "up" | "down" | "half";

/** Quantize a price to `pricePrecision` decimal places (exchange price precision, not tick grid). */
export function quantizePriceByPrecision(price: number, pricePrecision: number, mode: CombTickRoundMode = "half"): number {
  if (!Number.isFinite(price)) return price;
  if (!Number.isFinite(pricePrecision) || pricePrecision < 0) return price;
  const p = new BigNumber(price);
  const rm =
    mode === "up"
      ? BigNumber.ROUND_CEIL
      : mode === "down"
        ? BigNumber.ROUND_FLOOR
        : BigNumber.ROUND_HALF_UP;
  return p.decimalPlaces(pricePrecision, rm).toNumber();
}

/** Last traded price when available; falls back to mark price (e.g. when LTP is not implemented). */
export async function getLtpOrMarkPrice(symbol: string): Promise<number> {
  try {
    return await ExchangeService.getLTPPrice(symbol);
  } catch {
    return await ExchangeService.getMarkPrice(symbol);
  }
}

class CombUtils {
  constructor(private bot: CombBotInstance) { }

  /** What the trail-multiplier objective reads. Also used by the restart replay. */
  buildObjectiveConfig(): TrailObjectiveConfig {
    return {
      symbol: this.bot.symbol,
      margin: this.bot.configuredMargin,
      ...(this.bot.tradeMarginMode === "percent_balance" &&
        this.bot.marginPercentOfBalance != null && { marginPercentOfBalance: this.bot.marginPercentOfBalance }),
      startingBalance: this.bot.startingBalance ?? this.bot.configuredMargin * 10,
      leverage: this.bot.leverage,
      signalN: this.bot.nSignal,
      trailingAtrLength: this.bot.trailingAtrLength,
      optimizationWindowMinutes: this.bot.optimizationWindowMinutes,
      triggerBufferPercentage: this.bot.triggerBufferPercentage,
      tickSize: this.bot.symbolInfo?.tickSize ?? this.bot.tickSize,
      pricePrecision: this.bot.pricePrecision,
      leverageBrackets: this.bot.symbolInfo?.leverageBrackets ?? [],
    };
  }

  async updateCurrTrailMultiplier(): Promise<void> {
    const startOptimizationDate = new Date();
    this.bot.queueMsg(`🚂 Updating current trail multiplier... at ${toIso(startOptimizationDate.getTime())}`);

    const endFetchCandles = new Date();
    endFetchCandles.setSeconds(0);
    endFetchCandles.setMilliseconds(0);
    this.bot.lastOptimizationAtMs = endFetchCandles.getTime();
    snapCombLastOptimizationToSchedule(this.bot, endFetchCandles.getTime());
    // Window end is the reoptimization boundary (the grid slot when OPTIMIZATION_LOOP_START_TIME is set),
    // exactly like the dashboard walk-forward. See comb-trail-backtest.ts.
    const windowEndMs = this.bot.lastOptimizationAtMs;
    const objectiveCfg = this.buildObjectiveConfig();
    if (!objectiveCfg.leverageBrackets.length) {
      console.warn(`[COMB] ${this.bot.symbol}: no leverage brackets from the exchange; objective liquidation may differ from the dashboard.`);
    }
    const win = trailObjectiveWindow(objectiveCfg, windowEndMs);
    const filteredCandles = await this._fetchObjectiveCandles(win.warmupStartMs, windowEndMs);
    const objectiveCandles = sliceObjectiveCandles(
      filteredCandles.map((c) => ({
        openTime: c.openTime,
        closeTime: c.closeTime,
        open: c.openPrice,
        high: c.highPrice,
        low: c.lowPrice,
        close: c.closePrice,
        volume: c.volume,
      })),
      win,
    );
    const expectedBars = Math.round((windowEndMs - win.warmupStartMs) / 60_000);
    if (objectiveCandles.length !== expectedBars) {
      console.warn(`[COMB] ${this.bot.symbol}: objective has ${objectiveCandles.length} candles, expected ${expectedBars} (exchange gaps?).`);
    }

    const { min: multMin, max: multMax } = this.bot.trailMultiplierBounds;
    const step = Number.isFinite(this.bot.trailBoundStepSize) && this.bot.trailBoundStepSize > 0 ? this.bot.trailBoundStepSize : 1;
    const trailMultipliers = trailMultiplierCandidates(multMin, multMax, step);
    const sharedArgs = buildTrailObjectiveArgs(objectiveCfg, win, objectiveCandles);

    const results = await runBacktestPool(sharedArgs, trailMultipliers);
    const best = pickBestTrailMultiplier(results);
    const bestTrailMultiplier = best?.trailMultiplier ?? multMin;
    const bestTotalPnL = best?.totalPnL ?? Number.NEGATIVE_INFINITY;

    this.bot.currTrailMultiplier = bestTrailMultiplier;

    const finishedOptimizationDate = new Date();
    const durationMs = finishedOptimizationDate.getTime() - startOptimizationDate.getTime();
    console.log(
      `[COMB] updateCurrTrailMultiplier done symbol=${this.bot.symbol} candles=${filteredCandles.length} steps=${trailMultipliers.length} bestMult=${bestTrailMultiplier} bestPnL=${bestTotalPnL.toFixed(3)} durationMs=${durationMs}`
    );
    this.bot.queueMsg(`🚇 Updated Current Trail Multiplier at ${toIso(finishedOptimizationDate.getTime())}:
New trail multiplier: ${this.bot.currTrailMultiplier}
Total pnl: ${bestTotalPnL.toFixed(3)} USDT
Candles used: ${filteredCandles.length}
Optimization duration: ${(finishedOptimizationDate.getTime() - startOptimizationDate.getTime()).toLocaleString()} ms`);
  }

  /**
   * Loads [startMs, endMs) straight from the exchange (not the live ring buffer, whose newest bar can still be
   * forming), and waits briefly for the last closed bar (endMs − 1m), which Binance sometimes returns late.
   */
  private async _fetchObjectiveCandles(startMs: number, endMs: number): Promise<ICandleInfo[]> {
    const lastOpenMs = endMs - 60_000;
    let candles: ICandleInfo[] = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const raw = await withRetries(
        () => ExchangeService.getCandles(this.bot.symbol, new Date(startMs), new Date(endMs), "1Min"),
        {
          label: "[COMB] getCandles (objective)",
          retries: 5,
          minDelayMs: 5000,
          isTransientError,
          onRetry: ({ attempt: a, delayMs, error, label }) =>
            console.warn(`${label} retrying (attempt=${a}, delayMs=${delayMs}):`, error),
        }
      );
      const byOpen = new Map<number, ICandleInfo>();
      for (const c of raw) {
        if (c != null && c.openTime != null && c.openTime >= startMs && c.openTime < endMs) byOpen.set(c.openTime, c);
      }
      candles = [...byOpen.values()].sort((a, b) => a.openTime - b.openTime);
      if (candles.length && candles[candles.length - 1].openTime >= lastOpenMs) return candles;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    console.warn(`[COMB] ${this.bot.symbol}: last objective candle ${toIso(lastOpenMs)} still missing after retries.`);
    return candles;
  }

  async getExchFreeUsdtBalance(): Promise<BigNumber> {
    const balances = await withRetries(
      () => ExchangeService.getBalances(),
      {
        label: "[COMB] getBalances",
        retries: 5,
        minDelayMs: 5000,
        isTransientError,
        onRetry: ({ attempt, delayMs, error, label }) =>
          console.warn(`${label} retrying (attempt=${attempt}, delayMs=${delayMs}):`, error),
      }
    );
    const usdt = balances.find((item) => item.coin === "USDT");
    return new BigNumber(usdt?.free ?? 0);
  }

  /** USDT balance including frozen (free + frozen). */
  async getExchTotalUsdtBalance(): Promise<BigNumber> {
    const balances = await withRetries(
      () => ExchangeService.getBalances(),
      {
        label: "[COMB] getBalances",
        retries: 5,
        minDelayMs: 5000,
        isTransientError,
        onRetry: ({ attempt, delayMs, error, label }) =>
          console.warn(`${label} retrying (attempt=${attempt}, delayMs=${delayMs}):`, error),
      }
    );
    const usdt = balances.find((item) => item.coin === "USDT");
    const free = usdt?.free ?? 0;
    const frozen = usdt?.frozen ?? 0;
    return new BigNumber(free).plus(frozen);
  }

  private async _getOrderFees(symbol: string, clientOrderId?: string): Promise<BigNumber | null> {
    if (!clientOrderId) return null;
    const trades = await withRetries(
      () => ExchangeService.getTradeList(symbol, clientOrderId),
      {
        label: "[COMB] getTradeList",
        retries: 3,
        minDelayMs: 2000,
        isTransientError,
        onRetry: ({ attempt, delayMs, error, label }) =>
          console.warn(`${label} retrying (attempt=${attempt}, delayMs=${delayMs}):`, error),
      }
    );
    if (!trades?.length) return null;
    return trades.reduce((sum, t) => sum.plus(t.fee?.amt ?? 0), new BigNumber(0));
  }

  /**
   * Fetches close-order trades from /fapi/v1/userTrades.
   * Exchange `realizedPnl` is only a cross-check — calculated PnL uses entry vs fill.
   */
  private async _getPnLAndFeesFromCloseTrades(
    symbol: string,
    clientOrderId: string
  ): Promise<{ exchangeGrossPnl: BigNumber | null; closeFees: BigNumber; vwap: BigNumber | null } | null> {
    const trades = await withRetries(
      () => ExchangeService.getTradeList(symbol, clientOrderId),
      {
        label: "[COMB] getTradeList (close)",
        retries: 3,
        minDelayMs: 2000,
        isTransientError,
        onRetry: ({ attempt, delayMs, error, label }) =>
          console.warn(`${label} retrying (attempt=${attempt}, delayMs=${delayMs}):`, error),
      }
    );
    if (!trades?.length) return null;

    const hasRealizedPnl = trades.some((t) => t.realizedPnl != null);
    const exchangeGrossPnl = hasRealizedPnl
      ? trades.reduce((sum, t) => sum.plus(t.realizedPnl ?? 0), new BigNumber(0))
      : null;
    const closeFees = trades.reduce(
      (sum, t) => sum.plus(t.fee?.amt ?? 0),
      new BigNumber(0)
    );
    const qty = trades.reduce((sum, t) => sum.plus(t.quantity ?? 0), new BigNumber(0));
    const notional = trades.reduce(
      (sum, t) => sum.plus(new BigNumber(t.price ?? 0).times(t.quantity ?? 0)),
      new BigNumber(0)
    );
    const vwap = qty.gt(0) && notional.isFinite() ? notional.div(qty) : null;
    return { exchangeGrossPnl, closeFees, vwap };
  }

  /** Gross PnL from this instance's entry vs the actual close fill (same formula as live uPnL). */
  private _fillBasedGrossPnl(position: IPosition, exitPrice: number): BigNumber | null {
    if (!Number.isFinite(exitPrice) || exitPrice <= 0) return null;
    if (!Number.isFinite(position.avgPrice) || !Number.isFinite(position.size)) return null;
    const gross = new BigNumber(calc_UnrealizedPnl(position, exitPrice));
    return gross.isFinite() ? gross : null;
  }

  async broadcastToCopyTraders(msg: string): Promise<void> {
    return;
    try {
      console.log("broadcastToCopyTraders: ", msg);
      this.bot.queueMsg(`🚀 broadcastToCopyTraders async: ${msg}`);
      // await this.bot.combinationBot.combWsServerService.broadcastMsg(msg);
      // await this.bot.combinationBot.combMsgBrokerService.publishFanout(msg);
    } catch (error) {
      console.log(error);
      this.bot.queueMsg(`[COMB] broadcastToCopyTraders error: ${String(error)}`);
    }
  }

  async handlePnL(
    PnL: number,
    _isLiquidated: boolean,
    icon?: string,
    slippage?: number,
    timeDiffMs?: number,
    closedPositionId?: number,
    /** When set, the message adds a summary of the position's path (filters, scale-in, partial TP). */
    exitReason?: string,
  ): Promise<number> {
    if (this.bot.isPnlRecorded) {
      const msg = `⚠️ [${this.bot.symbol}] Duplicate PnL recording blocked for position ${closedPositionId ?? "N/A"} — PnL was already recorded by a concurrent close trigger. Only the first close counts.`;
      console.log(`[COMB] handlePnL skipped: isPnlRecorded=true for ${this.bot.symbol} closedPositionId=${closedPositionId ?? "N/A"}`);
      this.bot.queueMsg(msg);
      return this.bot.lastNetPnl ?? 0;
    }
    this.bot.isPnlRecorded = true;

    const fallbackGrossPnl = new BigNumber(PnL);
    const openFees = await this._getOrderFees(this.bot.symbol, this.bot.lastOpenClientOrderId);

    let grossPnl: BigNumber;
    let closeFees: BigNumber;
    let grossSource: "liquidation" | "fill" | "close_trades" | "snapshot";

    const fromTrades = this.bot.lastCloseClientOrderId
      ? await this._getPnLAndFeesFromCloseTrades(this.bot.symbol, this.bot.lastCloseClientOrderId)
      : null;

    const wsFill = this.bot.resolveWsPrice?.price;
    const tradeVwap = fromTrades?.vwap?.toNumber();
    const exitPrice =
      typeof wsFill === "number" && Number.isFinite(wsFill) && wsFill > 0
        ? wsFill
        : typeof tradeVwap === "number" && Number.isFinite(tradeVwap) && tradeVwap > 0
          ? tradeVwap
          : undefined;
    const position = this.bot.currActivePosition;
    const fillBasedGross =
      !_isLiquidated && this.bot.lastCloseClientOrderId && position && exitPrice != null
        ? this._fillBasedGrossPnl(position, exitPrice)
        : null;

    if (_isLiquidated) {
      // A liquidated position loses its whole margin; after a scale-in that is the combined margin.
      const liquidatedMargin = this.bot.scaleInDone
        ? this.bot.currPositionTradeMargin ?? position?.initialMargin ?? this.bot.margin
        : this.bot.margin;
      grossPnl = new BigNumber(-liquidatedMargin);
      closeFees = openFees ?? new BigNumber(0);
      grossSource = "liquidation";
    } else if (fillBasedGross != null) {
      grossPnl = fillBasedGross;
      closeFees = fromTrades?.closeFees
        ?? (await this._getOrderFees(this.bot.symbol, this.bot.lastCloseClientOrderId))
        ?? new BigNumber(0);
      grossSource = "fill";
    } else if (fromTrades?.exchangeGrossPnl != null) {
      grossPnl = fromTrades.exchangeGrossPnl;
      closeFees = fromTrades.closeFees;
      grossSource = "close_trades";
    } else {
      grossPnl = fallbackGrossPnl;
      closeFees = fromTrades?.closeFees
        ?? (await this._getOrderFees(this.bot.symbol, this.bot.lastCloseClientOrderId))
        ?? new BigNumber(0);
      grossSource = "snapshot";
    }

    const tradeFees = (openFees ?? new BigNumber(0)).plus(closeFees);
    const feeEstimate = tradeFees;
    const netPnl = grossPnl.minus(tradeFees);

    const exchangeGross = fromTrades?.exchangeGrossPnl;
    const exchangeDiverged =
      grossSource === "fill" &&
      exchangeGross != null &&
      exchangeGross.isFinite() &&
      exchangeGross.minus(grossPnl).abs().gt(1);
    if (exchangeDiverged) {
      const warn =
        `[COMB] handlePnL fill/exchange mismatch symbol=${this.bot.symbol} ` +
        `entry=${position?.avgPrice} exit=${exitPrice} side=${position?.side} size=${position?.size} ` +
        `fillGross=${grossPnl.toFixed(4)} exchangeGross=${exchangeGross!.toFixed(4)} — using fill-based`;
      console.warn(warn);
      this.bot.queueMsg(
        `⚠️ Fill-based PnL used (entry vs close fill). Exchange close-trade realized was ${exchangeGross!.toFixed(4)} USDT.`
      );
    }

    const normalize = (v: BigNumber) =>
      !v.isFinite() ? undefined : v.abs().lt(1e-8) ? 0 : v.decimalPlaces(6, BigNumber.ROUND_HALF_UP).toNumber();

    const roundedGross = normalize(grossPnl);
    const roundedFees = normalize(feeEstimate);
    const roundedNet = normalize(netPnl);

    this.bot.updateLastTradeMetrics({
      closedPositionId,
      grossPnl: roundedGross,
      feeEstimate: roundedFees,
      netPnl: roundedNet,
    });

    this.bot.totalActualCalculatedProfit = new BigNumber(this.bot.totalActualCalculatedProfit).plus(netPnl).toNumber();

    const feeAwareLine = formatFeeAwarePnLLine({
      grossPnl: roundedGross,
      feeEstimate: roundedFees,
      netPnl: roundedNet,
    });

    const journey = exitReason ? this.bot.formatPositionJourney(exitReason) : "";
    const msg = `
🏁 PnL Information${journey ? `\n${journey}\n--` : ""}
Total calculated PnL: ${this.bot.totalActualCalculatedProfit >= 0 ? "🟩" : "🟥"} ${this.bot.totalActualCalculatedProfit.toFixed(4)}
--
${closedPositionId ? `Closed position id: ${closedPositionId}\n` : ""}${feeAwareLine}
--
Note: Funding/interest is ignored in calculated PnL.
${icon != null && slippage != null && timeDiffMs != null ? `-- Close Slippage: --
Time Diff: ${timeDiffMs}ms
Price Diff (pips): ${icon} ${slippage}` : ""}`;

    console.log(
      `[COMB] handlePnL symbol=${this.bot.symbol} closedPositionId=${closedPositionId ?? "N/A"} source=${grossSource} exitPrice=${exitPrice ?? "n/a"} grossPnl=${grossPnl.toFixed(4)} netPnl=${netPnl.toFixed(4)} fees=${tradeFees.toFixed(4)} totalCalculatedProfit=${this.bot.totalActualCalculatedProfit.toFixed(4)}`
    );
    this.bot.queueMsg(msg);

    return netPnl.toNumber();
  }
}

export default CombUtils;
