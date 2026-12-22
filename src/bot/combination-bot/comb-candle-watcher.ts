import ExchangeService from "@/services/exchange-service/exchange-service";
import { withRetries, isTransientError } from "./comb-retry";
import { generateImageOfCandlesWithSupportResistance } from "@/utils/image-generator.util";
import { calculateBreakoutSignal } from "./comb-backtest";
import { COMB_DEFAULT_SIGNAL_PARAMS, formatCombOptimizationAgeMessage } from "./comb-utils";
import BigNumber from "bignumber.js";
import { ICandleInfo } from "@/services/exchange-service/exchange-type";
import type CombBotInstance from "./comb-bot-instance";
import type { JustManuallyClosedBy } from "./comb-types";
import moment from "moment";

/** Delay in ms after the minute mark before running each candle watcher iteration (e.g. 500 => 00:01:00.500). */
const CANDLE_WATCHER_DELAY_AFTER_MINUTE_MS = 500;

function justManuallyClosedViaLabel(by: JustManuallyClosedBy): string {
  switch (by) {
    case "close_pos":
      return "/close_pos";
    case "margin_stop_loss":
      return "margin stop loss";
    case "minority_prevention":
      return "minority prevention";
    case "bad_signal":
      return "bad entry";
    case "hard_take_profit":
      return "hard take profit";
    case "trail_cut":
      return "trail cut";
    case "virtual_trail":
      return "virtual trail";
    case "skip_virtual_open":
      return "skip virtual open";
    case "restored_virtual":
      return "restart (backtest position, no exchange order)";
  }
}

function formatCombLiquidationLine(
  pos: { liquidationPrice?: number } | undefined,
  pricePrecision: number
): string {
  if (!pos) return "";
  const liq = pos.liquidationPrice;
  const display =
    liq != null && Number.isFinite(liq) && liq > 0 ? liq.toLocaleString(undefined, { maximumFractionDigits: pricePrecision }) : "N/A";
  return `\nLiquidation: ${display}`;
}

/**
 * Same as backtest `_entrySrRangePercent` (trailMultRunBacktest.ts):
 * (resistance − support) / support × 100 on the raw signal levels.
 */
function computeSrRangePercent(support: number | null | undefined, resistance: number | null | undefined): number | null {
  if (support == null || resistance == null) return null;
  if (!Number.isFinite(support) || !Number.isFinite(resistance) || support <= 0) return null;
  const width = resistance - support;
  if (!Number.isFinite(width) || width < 0) return null;
  const pct = (width / support) * 100;
  return Number.isFinite(pct) ? pct : null;
}

/**
 * Same as backtest `normAtr` (breakout-helpers.ts createBreakoutSignalTracker):
 * mean true range over the last `atrLen` bars / mean close over the last `atrLen` bars × 100.
 * TR uses the previous bar's close; the very first bar of the series falls back to high − low.
 */
function computeNormAtr(candles: ICandleInfo[], atrLen: number): number | null {
  if (!(atrLen > 0) || candles.length < atrLen) return null;
  let trSum = 0;
  let closeSum = 0;
  for (let i = candles.length - atrLen; i < candles.length; i++) {
    const high = Number(candles[i].highPrice);
    const low = Number(candles[i].lowPrice);
    const tr =
      i === 0
        ? high - low
        : (() => {
            const prevClose = Number(candles[i - 1].closePrice);
            return Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
          })();
    trSum += tr;
    closeSum += Number(candles[i].closePrice);
  }
  const mean = closeSum / atrLen;
  if (mean === 0) return null;
  const normAtr = (trSum / atrLen / mean) * 100;
  return Number.isFinite(normAtr) ? normAtr : null;
}

/** Entry price + maintenance margin rate lines for the open position. */
function formatCombPositionDetailLines(
  pos: { avgPrice?: number; notional?: number; maintenanceMargin?: number } | undefined,
  pricePrecision: number,
  fallbackMmr: number | undefined
): string {
  if (!pos) return "";
  const entry =
    pos.avgPrice != null && pos.avgPrice > 0
      ? pos.avgPrice.toLocaleString(undefined, { maximumFractionDigits: pricePrecision })
      : "N/A";
  const notional = Math.abs(pos.notional ?? 0);
  const mm = pos.maintenanceMargin ?? 0;
  const mmr = notional > 0 && mm > 0 ? mm / notional : fallbackMmr != null && fallbackMmr > 0 ? fallbackMmr : null;
  const mmrDisplay = mmr != null ? `${(mmr * 100).toFixed(2)}%` : "N/A";
  const mmDisplay = mm > 0 ? ` (MM ${mm.toFixed(2)} USDT)` : "";
  return `\nEntry: ${entry}\nMMR: ${mmrDisplay}${mmDisplay}`;
}

/** Telegram suffix line when the instance is in “closed but trailing context preserved” mode. */
export function formatCombJustManuallyClosedIndicator(
  justManuallyClosedBy: JustManuallyClosedBy | undefined,
  lastNetPnl: number | null | undefined
): string {
  if (!justManuallyClosedBy) return "";
  const pnl = lastNetPnl ?? 0;
  const pnlEmoji = pnl >= 0 ? "🟩" : "🟥";
  return `⚠️ [closed via ${justManuallyClosedViaLabel(justManuallyClosedBy)} at (${pnlEmoji} ${pnl.toFixed(2)} USDT)]`;
}

class CombCandleWatcher {
  isCandleWatcherStarted = false;
  private sleepTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private sleepWake?: () => void;

  constructor(private bot: CombBotInstance) { }

  stop(): void {
    if (this.sleepTimeoutId !== null) {
      clearTimeout(this.sleepTimeoutId);
      this.sleepTimeoutId = null;
    }
    const wake = this.sleepWake;
    this.sleepWake = undefined;
    wake?.();
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.sleepWake = resolve;
      this.sleepTimeoutId = setTimeout(() => {
        this.sleepTimeoutId = null;
        this.sleepWake = undefined;
        resolve();
      }, ms);
    });
  }

  /** Generate and send the price chart (support/resistance, trail stop, etc.) to the instance channel. */
  async refreshChart(): Promise<void> {
    try {
      const now = new Date();
      await this.bot.combCandles.ensurePopulated();
      now.setSeconds(0);
      now.setMilliseconds(0);
      const signalLookbackMs = (this.bot.nSignal + 1) * 60 * 1000;
      let windowStartMs = now.getTime() - signalLookbackMs;
      const position = this.bot.currActivePosition;
      const entryOpenTime =
        this.bot.lastEntrySignal?.entryCandle?.openTime ??
        (this.bot.lastEntryTime > 0 ? this.bot.lastEntryTime : null);
      if (position && entryOpenTime != null) {
        const atrLen = COMB_DEFAULT_SIGNAL_PARAMS.atr_len ?? 14;
        const consolidationStartMs = entryOpenTime - (atrLen - 1) * 60 * 1000;
        windowStartMs = Math.min(windowStartMs, consolidationStartMs);
      }
      this.bot.currCandles = await this.bot.combCandles.getCandles(new Date(windowStartMs), now);
      const currCandles = this.bot.currCandles;
      if (currCandles.length <= this.bot.nSignal) {
        const markPrice = await ExchangeService.getMarkPrice(this.bot.symbol);
        currCandles.push({
          timestamp: now.getTime(),
          openTime: now.getTime(),
          closeTime: now.getTime(),
          openPrice: markPrice,
          highPrice: markPrice,
          lowPrice: markPrice,
          closePrice: markPrice,
          volume: 0,
        } as ICandleInfo);
      }
      const signalParams = { ...COMB_DEFAULT_SIGNAL_PARAMS, N: this.bot.nSignal };
      const consolidationCheck =
        position && entryOpenTime != null
          ? {
              maximumConsolidationBarsCheckTs: entryOpenTime,
              side: position.side,
            }
          : undefined;
      const signalResult = calculateBreakoutSignal(currCandles, signalParams, consolidationCheck);
      this.bot.lastSignalResult = signalResult;
      this.bot.isConsolidationAfterBreakout = !!signalResult.isConsolidationAfterBreakout;
      const rawSupport = signalResult.support;
      const rawResistance = signalResult.resistance;
      this.bot.currentSupport =
        rawSupport !== null
          ? new BigNumber(rawSupport).decimalPlaces(this.bot.pricePrecision, BigNumber.ROUND_UP).toNumber()
          : null;
      this.bot.currentResistance =
        rawResistance !== null
          ? new BigNumber(rawResistance).decimalPlaces(this.bot.pricePrecision, BigNumber.ROUND_DOWN).toNumber()
          : null;

      let trailingStopRaw: number | null = null;
      let trailingStopBuffered: number | null = null;
      const trailingTargets = this.bot.trailingStopTargets;
      if (
        trailingTargets &&
        this.bot.currActivePosition &&
        trailingTargets.side === this.bot.currActivePosition.side
      ) {
        trailingStopRaw = trailingTargets.rawLevel;
        trailingStopBuffered = Number(trailingTargets.bufferedLevel.toFixed(this.bot.pricePrecision));
      }

      let virtualTrailLevel: { price: number; multiplier: number } | null = null;
      const virtualStop = this.bot.virtualTrailStop;
      if (
        virtualStop &&
        this.bot.virtualTrailMultiplier != null &&
        this.bot.currActivePosition &&
        virtualStop.side === this.bot.currActivePosition.side &&
        !this.bot.justManuallyClosedBy
      ) {
        virtualTrailLevel = {
          price: Number(virtualStop.bufferedLevel.toFixed(this.bot.pricePrecision)),
          multiplier: this.bot.virtualTrailMultiplier,
        };
      }

      let marginStopLossLevel: number | null = null;
      if (this.bot.currStopLossPrice != null && this.bot.hasActiveStopLoss() && this.bot.currActivePosition) {
        marginStopLossLevel = this.bot.currStopLossPrice;
      }

      let hardTakeProfitLevel: number | null = null;
      if (this.bot.currTakeProfitPrice != null && this.bot.isHardTakeProfitEnabled() && this.bot.currActivePosition) {
        hardTakeProfitLevel = this.bot.currTakeProfitPrice;
      }

      let partialTpLevel: { price: number; amount: number } | null = null;
      if (
        this.bot.currPartialReaddPrice != null &&
        this.bot.isPartialTakeProfitEnabled() &&
        this.bot.currActivePosition &&
        this.bot.partialReaddArmed
      ) {
        partialTpLevel = {
          price: this.bot.currPartialReaddPrice,
          amount: this.bot.partialTpAmountPercent ?? 0,
        };
      }

      let trailCutMinProfit: { price: number; percent: number } | null = null;
      const minUnrealizedPct = this.bot.trailCutMinMfePercent;
      const openPos = this.bot.currActivePosition;
      if (
        minUnrealizedPct != null &&
        this.bot.isTrailCutEnabled() &&
        openPos &&
        this.bot.positionEntryPrice(openPos) > 0 &&
        this.bot.leverage > 0
      ) {
        const move = minUnrealizedPct / 100 / this.bot.leverage;
        const entry = this.bot.positionEntryPrice(openPos);
        const raw = openPos.side === "long" ? entry * (1 + move) : entry * (1 - move);
        const price = new BigNumber(raw)
          .decimalPlaces(this.bot.pricePrecision, openPos.side === "long" ? BigNumber.ROUND_UP : BigNumber.ROUND_DOWN)
          .toNumber();
        if (price > 0) trailCutMinProfit = { price, percent: minUnrealizedPct };
      }

      const quantizedResistance = this.bot.currentResistance;
      const quantizedSupport = this.bot.currentSupport;
      if (quantizedResistance !== null) {
        const bufferMultiplier = new BigNumber(1).minus(this.bot.triggerBufferPercentage / 100);
        this.bot.longTrigger = new BigNumber(quantizedResistance)
          .times(bufferMultiplier)
          .decimalPlaces(this.bot.pricePrecision, BigNumber.ROUND_DOWN)
          .toNumber();
      } else {
        this.bot.longTrigger = null;
      }
      if (quantizedSupport !== null) {
        const bufferMultiplier = new BigNumber(1).plus(this.bot.triggerBufferPercentage / 100);
        this.bot.shortTrigger = new BigNumber(quantizedSupport)
          .times(bufferMultiplier)
          .decimalPlaces(this.bot.pricePrecision, BigNumber.ROUND_UP)
          .toNumber();
      } else {
        this.bot.shortTrigger = null;
      }

      const signalImageData = await withRetries(
        () =>
          generateImageOfCandlesWithSupportResistance(
            this.bot.symbol,
            currCandles,
            quantizedSupport,
            quantizedResistance,
            false,
            now,
            this.bot.currActivePosition ?? undefined,
            this.bot.longTrigger ?? undefined,
            this.bot.shortTrigger ?? undefined,
            trailingStopRaw ?? undefined,
            trailingStopBuffered ?? undefined,
            virtualTrailLevel,
            hardTakeProfitLevel != null
              ? { price: hardTakeProfitLevel, percent: this.bot.hardTakeProfitPercent ?? 0 }
              : undefined,
            marginStopLossLevel ? { price: marginStopLossLevel ?? 0, percent: this.bot.marginStopLossPercent ?? 0 } : null,
            trailCutMinProfit,
            partialTpLevel,
          ),
        {
          label: "[CombCandleWatcher] generateImageOfCandlesWithSupportResistance",
          retries: 5,
          minDelayMs: 5000,
          isTransientError,
          onRetry: ({ attempt, delayMs, error, label }) =>
            console.warn(`${label} retrying (attempt=${attempt}, delayMs=${delayMs}):`, error),
        }
      );
      this.bot.queueMsg(signalImageData);

      const effectiveMult = this.bot.temporaryTrailMultiplier ?? this.bot.trailingStopMultiplier;
      const trailingMsg =
        trailingStopRaw !== null || trailingStopBuffered !== null
          ? `\nTrail Stop (raw): ${trailingStopRaw !== null ? trailingStopRaw : "N/A"} | (buffered): ${trailingStopBuffered !== null ? trailingStopBuffered : "N/A"}${this.bot.formatExpectedPnl(trailingStopBuffered)}`
          : "";
      const trailCutMsg = this.bot.isTrailCutEnabled()
        ? `\n${this.bot.formatTrailCutStatus()}`
        : "";
      const virtualTrailStatus = this.bot.currActivePosition ? this.bot.formatVirtualTrailStatus() : null;
      const virtualTrailMsg = virtualTrailStatus ? `\n${virtualTrailStatus}` : "";
      const marginSlMsg = this.bot.isMarginStopLossEnabled()
        ? `\n${this.bot.formatMarginStopLossStatus()}`
        : "";
      const hardTpMsg = this.bot.isHardTakeProfitEnabled()
        ? `\n${this.bot.formatHardTakeProfitStatus()}`
        : "";
      const partialTpLive = this.bot.isPartialTakeProfitEnabled()
        ? this.bot.formatPartialTakeProfitStatus(undefined, true)
        : "";
      const partialTpMsg = partialTpLive ? `\n${partialTpLive}` : "";
      const scaleInLive = this.bot.isScaleInEnabled() ? this.bot.formatScaleInStatus(true) : "";
      const scaleInMsg = scaleInLive ? `\n${scaleInLive}` : "";
      const tempMult = this.bot.temporaryTrailMultiplier;
      const paramsMsg =
        `\nCurrent trailing multiplier: ${effectiveMult}` +
        (tempMult != null
          ? ` (kept for this position by prevent close on reopt; the next position uses ×${this.bot.trailingStopMultiplier})`
          : "") +
        `\nPrevent close on reopt: ${this.bot.preventReoptClose ? "ON (an open position survives the reopt)" : "OFF (reopt closes an open position)"}`;
      const optimizationAgeMsg = formatCombOptimizationAgeMessage(this.bot, now.getTime());
      const closedIndicator = formatCombJustManuallyClosedIndicator(this.bot.justManuallyClosedBy, this.bot.lastNetPnl);
      const rocHighVal =
        signalResult.roc != null ? `${(signalResult.roc.rocHigh * 100).toFixed(2)}%` : "N/A";
      const rocLowVal =
        signalResult.roc != null ? `${(signalResult.roc.rocLow * 100).toFixed(2)}%` : "N/A";
      const stdDevVal =
        signalResult.stdDev != null ? `${signalResult.stdDev.toFixed(4)}%` : "N/A";
      const consolidationMsg = position
        ? `\nIs consolidation after breakout: ${this.bot.isConsolidationAfterBreakout}`
        : "";
      const filterLive = position ? this.bot.formatEntryFilterLiveStatus() : null;
      const badEntryMsg = filterLive ? `\n${filterLive}` : "";

      const currLtpPrice = await ExchangeService.getLTPPrice(this.bot.symbol);
      const currPnl = this.bot.estimateNetPnlAt(currLtpPrice) ?? 0;
      const romNow =
        this.bot.currActivePosition && !this.bot.justManuallyClosedBy ? this.bot.romFromEntry(currLtpPrice) : null;
      const netRomNow = romNow != null ? this.bot.netRomFromEntry(currLtpPrice) : null;
      const romMsg =
        romNow != null && netRomNow != null
          ? `\nROM from entry: ${netRomNow > 0 ? "+" : ""}${netRomNow.toFixed(2)}% net (after fees + slippage) | ${romNow > 0 ? "+" : ""}${romNow.toFixed(2)}% gross (what SL and filters read)`
          : "";
      const pnlIndicator = currPnl >= 0 ? "🟩" : "🟥";
      const liqMsg = formatCombLiquidationLine(this.bot.currActivePosition, this.bot.pricePrecision);
      const positionDetailMsg = formatCombPositionDetailLines(
        this.bot.currActivePosition,
        this.bot.pricePrecision,
        this.bot.symbolInfo?.maintenanceMarginRate
      );
      const normAtr = computeNormAtr(currCandles, signalParams.atr_len || 14);
      const normAtrVal = normAtr != null ? `${normAtr.toFixed(3)}%` : "N/A";
      const srRangePct = computeSrRangePercent(rawSupport, rawResistance);
      const srRangeVal = srRangePct != null ? `${srRangePct.toFixed(3)}%` : "N/A";

      this.bot.queueMsg(
        `ℹ️ Curr LTP Price: ${currLtpPrice.toLocaleString(undefined, { maximumFractionDigits: this.bot.pricePrecision })} ${!!this.bot.currActivePosition ? `(${pnlIndicator} ${currPnl.toFixed(2)} USDT net)` : ""}\n` +
        `Now (UTC): ${moment(now).utc().format("YYYY-MM-DD HH:mm")}\n` +
        `ROC High: ${rocHighVal} | ROC Low: ${rocLowVal}\n` +
        `StdDev: ${stdDevVal} | NormATR: ${normAtrVal}${consolidationMsg}\n` +
        `Resistance: ${quantizedResistance !== null ? quantizedResistance.toLocaleString() : "N/A"} (Trigger): ${this.bot.longTrigger !== null ? this.bot.longTrigger.toLocaleString() : "N/A"}\n` +
        `Support: ${quantizedSupport !== null ? quantizedSupport.toLocaleString() : "N/A"} (Trigger): ${this.bot.shortTrigger !== null ? this.bot.shortTrigger.toLocaleString() : "N/A"}\n` +
        `S/R Range: ${srRangeVal}\n\n--Closing Params--${romMsg}${badEntryMsg}${positionDetailMsg}${liqMsg}${trailingMsg}${trailCutMsg}${virtualTrailMsg}${marginSlMsg}${hardTpMsg}${partialTpMsg}${scaleInMsg}\n\n--Trail Settings--${paramsMsg}${optimizationAgeMsg}\n${closedIndicator}`
      );
      this.bot.lastSRUpdateTime = Date.now();
    } catch (err) {
      this.bot.queueMsg(
        `⚠️ Failed to refresh chart: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async startWatchingCandles() {
    if (this.isCandleWatcherStarted) return;
    this.isCandleWatcherStarted = true;
    this.bot.queueMsg("🔍 Starting CombCandleWatcher");
    try {
      while (!this.bot.isStopped) {
        try {
          const minuteStartMs = Math.floor(Date.now() / 60_000) * 60_000;
          const closedCandleOpenMs = minuteStartMs - 60_000;
          const consolidationFromPreviousBar = this.bot.isConsolidationAfterBreakout;
          const signalForPartial = this.bot.lastSignalResult;
          await this.refreshChart();
          if (this.bot.isStopped) break;
          await this.bot.closeBadEntryIfNeededOnCandleClose(
            consolidationFromPreviousBar,
            closedCandleOpenMs,
          );
          await this.bot.checkSrRocPartialCycleOnCandleClose(closedCandleOpenMs, signalForPartial);
          await this.bot.checkScaleInOnCandleClose(closedCandleOpenMs);
          await this.bot.closeAtrTrailIfNeededOnCandleClose();

          const nowMs = Date.now();
          const nextMinuteStartMs = (Math.floor(nowMs / 60_000) + 1) * 60_000;
          const targetMs = nextMinuteStartMs + CANDLE_WATCHER_DELAY_AFTER_MINUTE_MS;
          const delayMs = targetMs - nowMs;
          if (delayMs > 0) await this.wait(delayMs);
        } catch (error) {
          if (this.bot.isStopped) break;
          console.error("[COMB] Candle watcher iteration error:", error);
          this.bot.queueMsg(
            `⚠️ Comb candle watcher error (will retry next interval): ${error instanceof Error ? error.message : String(error)}`
          );
          await this.wait(60_000);
        }
      }
    } finally {
      this.isCandleWatcherStarted = false;
      // Resume can race with the old paused loop unwinding. If that happened,
      // start a fresh loop now that the old one has fully released its guard.
      if (!this.bot.isStopped) {
        void this.startWatchingCandles();
      }
    }
  }
}

export default CombCandleWatcher;
