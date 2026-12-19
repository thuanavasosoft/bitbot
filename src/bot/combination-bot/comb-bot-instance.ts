import { EventEmitter } from "events";
import { EEventBusEventType } from "@/utils/event-bus.util";
import TelegramService from "@/services/telegram.service";
import ExchangeService from "@/services/exchange-service/exchange-service";
import BigNumber from "bignumber.js";
import { randomUUID } from "crypto";
import type { CombState, CombInstanceConfig, CombPnlHistoryPoint, CombInstanceEvent, JustManuallyClosedBy, CombClosedExitReason, CombSignalResult, CombTradeMarginMode, TrailCutMode } from "./comb-types";
import {
  type CombBadEntryFilter,
  type CombBadEntryFilterAction,
  badEntryMfePullbackFraction,
  ensureWorkingFilter,
  entrySrRangePercent,
  filterVirtualCloseGatePasses,
  matchingBadEntryFilters,
  pruneEmptyFilters,
  resolveCombBadEntryFilters,
} from "./comb-bad-entry-filters";
import {
  allowAnotherScaleOut,
  armPartialReadd,
  liveSrRocHitsPartial,
  readdBaseFromNotional,
  shouldReaddPartial,
} from "./comb-partial-tp-sr-roc-cycle";
import CombOrderWatcher from "./comb-order-watcher";
import CombCandles from "./comb-candles";
import CombUtils, { getLtpOrMarkPrice, quantizePriceByPrecision } from "./comb-utils";
import CombOrderExecutor from "./comb-order-executor";
import CombStartingState from "./comb-states/comb-starting.state";
import CombWaitForSignalState from "./comb-states/comb-wait-for-signal.state";
import CombWaitForResolveState from "./comb-states/comb-wait-for-resolve.state";
import CombStoppedState from "./comb-states/comb-stopped.state";
import CombCandleWatcher from "./comb-candle-watcher";
import CombOptimizationLoop from "./comb-optimization-loop";
import CombTelegramHandler from "./comb-telegram-handler";
import {
  VIRTUAL_CLOSE_STATE_NOTE,
  describeEntryValues,
  describeFilter,
  describePreventReoptClose,
  exitReasonText,
  fmtFilterRefs,
  fmtMinutes,
  fmtPct,
  fmtSignedPct,
  matchingFilterIndices,
} from "./comb-msg-format";
import type { ICandleInfo, IPosition, ISymbolInfo, TPositionSide } from "@/services/exchange-service/exchange-type";
import { calc_UnrealizedPnl, calcLiquidationPrice } from "@/utils/maths.util";
import CombinationBot from "./combination-bot";
import { maintenanceMarginRateForNotional } from "./dashboard-engine/backtest/trailMultOptimization/trailMultRunBacktest.js";

/** en-US grouping for Telegram (e.g. 6,000.5); maxFractionDigits caps decimal places. */
function formatEnUsNumber(n: number, maxFractionDigits: number): string {
  return n.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFractionDigits,
  });
}

function pnlSignIcon(pnl: number): string {
  return pnl >= 0 ? "🟩" : "🟥";
}

/** Adverse fill fraction used for simulated fills (virtual entries, partial TP). */
const ADVERSE_SLIPPAGE_FRAC = 0.001;

/** Adverse virtual entry vs reference: long fills ~0.1% above; short ~0.1% below. */
function adverseSlippageEntryAvgPrice(side: TPositionSide, refPrice: number, pricePrecision: number): number {
  const raw =
    side === "long"
      ? refPrice * (1 + ADVERSE_SLIPPAGE_FRAC)
      : refPrice * (1 - ADVERSE_SLIPPAGE_FRAC);
  return quantizePriceByPrecision(raw, pricePrecision, "half");
}

/** Human-readable labels for finalizeClosedPosition exit reasons (general channel / logs). */
const EXIT_REASON_DISPLAY = new Map<string, string>([
  ["atr_trailing", "trailing stop"],
  ["signal_change", "signal/close"],
  ["liquidation_exit", "liquidation"],
  ["end", "end"],
  ["tp_pullback", "TP_PB (state reset)"],
  ["close_command", "close command"],
  ["minority_prevention", "minority prevention"],
  ["margin_stop_loss", "margin stop loss"],
  ["bad_signal", "bad entry"],
  ["skip_virtual_open", "skip virtual open"],
  ["hard_take_profit", "hard take profit"],
  ["trail_cut", "trail cut"],
  ["virtual_trail", "virtual trail"],
]);

function formatExitReasonDisplay(exitReason: string): string {
  return EXIT_REASON_DISPLAY.get(exitReason) ?? exitReason;
}

/** Long sells vs trigger; short buys vs trigger. Positive = worse fill. */
function closeSlippagePriceDiff(side: TPositionSide, closedPrice: number, triggerPrice: number): number {
  return side === "short"
    ? new BigNumber(closedPrice).minus(triggerPrice).toNumber()
    : new BigNumber(triggerPrice).minus(closedPrice).toNumber();
}

/** Maps virtual-close exit reason to `justManuallyClosedBy` when state should stay preserved until trailing/resolve. */
function justManuallyClosedByFromVirtualExitReason(
  exitReason: CombClosedExitReason
): JustManuallyClosedBy | undefined {
  switch (exitReason) {
    case "close_command":
      return "close_pos";
    case "minority_prevention":
      return "minority_prevention";
    case "margin_stop_loss":
      return "margin_stop_loss";
    case "bad_signal":
      return "bad_signal";
    case "hard_take_profit":
      return "hard_take_profit";
    case "trail_cut":
      return "trail_cut";
    case "virtual_trail":
      return "virtual_trail";
    case "skip_virtual_open":
      return "skip_virtual_open";
    case "atr_trailing":
    case "signal_change":
    case "end":
    case "liquidation_exit":
    case "tp_pullback":
      return undefined;
  }
}

class CombBotInstance {
  runId: string;
  runStartTs?: Date;
  symbol: string;
  leverage: number;
  margin: number;
  /** MARGIN from env, never compounded. The trail-multiplier objective uses it, like the dashboard run's margin. */
  configuredMargin: number;
  /**
   * `percent_balance`: paper equity the book started from.
   * `fixed`: balance cap. Profits cannot raise equity above this.
   */
  startingBalance?: number;
  /**
   * `percent_balance`: current paper equity.
   * `fixed`: current balance, never above startingBalance.
   */
  equity?: number;
  /** Trade margin as % of equity (0 exclusive–100]. Derived from MARGIN if env percent omitted. */
  marginPercentOfBalance?: number;
  /** Net PnL booked by the virtual close. Paper equity compounds from this. */
  virtualCloseNetPnl?: number;
  /** Fixed-balance PnL for this cycle was already booked at the exchange close. */
  private fixedBankrollPnLBooked = false;
  /** Next-entry sizing: % of paper equity vs fixed USDT. */
  tradeMarginMode: CombTradeMarginMode = "fixed";
  /** Paper margin locked at the current cycle's entry. Cleared when the strategy cycle is finalized. */
  currPositionTradeMargin?: number;
  triggerBufferPercentage: number;
  nSignal: number;
  optimizationWindowMinutes: number;
  updateIntervalMinutes: number;
  trailingAtrLength: number;
  trailingHighestLookback: number;
  /** 1m bars needed before a window so the signal (N) and the trailing ATR are both warm. Matches the dashboard's computeWarmupBars. */
  get warmupBars(): number {
    return Math.max(this.nSignal + 1, this.trailingAtrLength + 1);
  }
  trailBoundStepSize: number;
  currCandles: ICandleInfo[] = [];
  trailMultiplierBounds: { min: number; max: number };
  telegramChatId: string[] = [];
  stateBus: EventEmitter;

  totalActualCalculatedProfit: number = 0;
  slippageAccumulation: number = 0;
  numberOfTrades: number = 0;
  currentSupport: number | null = null;
  currentResistance: number | null = null;
  longTrigger: number | null = null;
  shortTrigger: number | null = null;
  lastExitTime: number = 0;
  /** Earliest wall-clock time (ms) a new entry is allowed; set on position close (next minute :00 after resolve). */
  nextEntryAllowedAtMs?: number;
  lastSRUpdateTime: number = 0;
  lastEntryTime: number = 0;
  /**
   * Open time of the 1m candle whose high/low triggered entry.
   * The backtest pushes that candle's close into the trailing window.
   * Do not derive this from `lastEntryTime` after the order round-trip: that clock
   * often falls in the next minute and drops the breakout close.
   */
  entryCandleOpenMs: number = 0;
  currActivePosition?: IPosition;
  entryWsPrice?: { price: number; time: Date };
  resolveWsPrice?: { price: number; time: Date };
  trailingStopTargets?: { side: TPositionSide; rawLevel: number; bufferedLevel: number; updatedAt: number };
  /**
   * Last two finished candles, each paired with the stop used on that bar:
   * closes from bars before it, ATR including that bar's high and low.
   */
  trailRecentCandleStops?: Array<{
    side: TPositionSide;
    candleOpenMs: number;
    extreme: number;
    rawLevel: number;
    bufferedLevel: number;
  }>;
  trailExtremeValidAfterOpenMs?: number;
  trailingAtrWindow: ICandleInfo[] = [];
  trailingCloseWindow: number[] = [];
  currTrailMultiplier?: number;
  trailingStopMultiplier: number = 0;
  /** Temporary override for trailing stop multiplier. Cleared when position is closed. */
  temporaryTrailMultiplier?: number;
  /**
   * When reoptimization is due, keep the open position.
   * The multiplier steering that position is frozen as a temp override.
   * The optimized multiplier is stored for the next position.
   */
  preventReoptClose = false;
  /**
   * /virt_tm: a multiplier below the live one, for a tighter trail beside the natural trail.
   * Crossing it closes the exchange position virtually. The natural (blue) trail keeps running
   * and is what clears the preserved state. Cleared when the position is finalized.
   */
  virtualTrailMultiplier?: number;
  /**
   * /virt_tm mode. false (default) = static: the stop is computed once at setup and stays there.
   * true = dynamic: recomputed on each trailing update, so it follows price.
   */
  virtualTrailDynamic = false;
  /** Stop from virtualTrailMultiplier: frozen at setup when static, refreshed each trailing update when dynamic. */
  virtualTrailStop?: { side: TPositionSide; rawLevel: number; bufferedLevel: number };
  /**
   * Max unrealized loss as % of margin / ROM (from env or /set_sl). Undefined or 0 = disabled.
   * Price move = percent / leverage, matching dashboard `stopLossPercentage`.
   */
  marginStopLossPercent?: number;
  /** Stop-loss trigger price for the current position. Cleared on close. */
  currStopLossPrice?: number;
  /**
   * Hard take profit as % of margin / ROM (from env or /set_tp). Undefined or 0 = disabled.
   * Price move = percent / leverage, matching dashboard `takeProfitPercentage`.
   */
  hardTakeProfitPercent?: number;
  /** Take-profit trigger price for the current position. Cleared on close. */
  currTakeProfitPrice?: number;
  /** Percent of live size to close on each SR+ROC scale-out. Undefined = disabled. */
  partialTpAmountPercent?: number;
  /** Live SR range % that arms a virtual partial. */
  partialTpSrRangePercent?: number;
  /** Live ROC ratio. Long: rocHigh. Short: |rocLow|. */
  partialTpRocThreshold?: number;
  /** Re-add the closed slice when ROM % of original entry falls to this. */
  partialTpReaddRomPercent?: number;
  /** False = one scale-out / scale-in per position. */
  partialTpRepeatCycle = true;
  /** Original entry used for ROM (does not follow exchange avg after a re-add). */
  partialCycleEntryPrice?: number;
  /** After an SR+ROC partial, wait for ROM from entry to fall to `partialTpReaddRomPercent`. */
  partialReaddArmed = false;
  partialCycleClosedNotional = 0;
  /** True after at least one cycle partial; next partial also needs ROM above z. */
  partialCycleDidPartial = false;
  /** Re-add trigger price for the chart when a scale-in is armed. */
  currPartialReaddPrice?: number;
  /** Scale-in (pyramiding): ROM % of margin from the original entry, on a closed 1m bar, that triggers the add. */
  scaleInMinUnrealizedPnlPercent?: number;
  /** Scale-in size as % of the entry margin. */
  scaleInMarginPercent?: number;
  /** Margin of this position at entry; the scale-in adds a percent of it. */
  scaleInEntryMargin?: number;
  /** True once this position has scaled in (or the add was attempted). Once per position. */
  scaleInDone = false;
  /** True while the SL sits in front of the combined liquidation instead of at the entry SL. */
  scaleInStopGuardActive = false;
  /** Liquidation of the combined position, as the exchange reports it. */
  scaleInLiquidationPrice?: number;
  private scaleInBracketWarned = false;
  /** Latest breakout signal from the candle watcher (S/R, ROC high/low, consolidation). */
  lastSignalResult: CombSignalResult | null = null;
  /** Signal snapshot taken at entry; used for bad-entry ROC/SR and consolidation window. */
  lastEntrySignal: CombSignalResult | null = null;
  isBadEntrySignal: boolean = false;
  isConsolidationAfterBreakout: boolean = false;
  badEntryFilters: CombBadEntryFilter[] = [];
  /** Synced from the first virtual_close filter for status / tools-rc. */
  badEntryLongRocHighThreshold?: number;
  badEntryShortRocLowThreshold?: number;
  /**
   * Bad-entry close only when candle-close uPnL (% of margin) is above this.
   * Undefined = consolidation alone. 0 and negatives are valid thresholds.
   */
  badEntryMinUnrealizedPnlPercent?: number;
  badEntryCloseArmed = false;
  /** Max favorable uPnL % of margin from candle extremes, starting 1m after entry. */
  badEntryMfePercent: number | null = null;
  badEntryArmedPullbackFracs: number[] = [];
  /** Indices (into badEntryFilters) of the filters that armed; for messages only. */
  badEntryArmedFilterIdx: number[] = [];
  /** Original entry fill of the scale-in add; for messages only. */
  scaleInFillPrice?: number;
  /** Partial TP scale-outs / re-adds on this position; for messages only. */
  partialScaleOutCount = 0;
  partialReaddCount = 0;
  /** Trail cut percent in (0, 100). Undefined = off. */
  trailCutPercent?: number;
  trailCutMode: TrailCutMode = "extreme";
  /** Minutes without a new favorable extreme. Undefined = skip. */
  trailCutStallMinutes?: number;
  /** Best open profit since entry, as % of margin. Undefined = skip. */
  trailCutMinMfePercent?: number;
  /** Directional close ROC cap, as a fraction. Undefined = skip. */
  trailCutMaxRocClose?: number;
  /** Broken support/resistance at entry. Close must be beyond it before the cut can arm. */
  trailCutBreakoutLevel?: number;
  trailCutTightened = false;
  trailCutStallSinceMs?: number;
  /** Best price since entry. Long: max high. Short: min low. */
  trailCutBestPrice?: number;
  trailCutStop?: { side: TPositionSide; rawLevel: number; bufferedLevel: number };
  /**
   * Set from the arm candle's close. True when that close was already on the
   * adverse side of the cut trigger, matching the backtest.
   */
  trailCutArmedFromAdverse = false;
  lastOptimizationAtMs: number = 0;
  /** Origin of the reoptimization grid. Undefined = schedule from process start. */
  optimizationLoopStartTimeMs?: number;
  pricePrecision: number = 0;
  tickSize: number = 0;
  symbolInfo?: ISymbolInfo;
  lastOpenClientOrderId?: string;
  lastCloseClientOrderId?: string;
  lastClosedPositionId?: number;
  lastGrossPnl?: number;
  lastBalanceDelta?: number;
  lastFeeEstimate?: number;
  lastNetPnl?: number;
  pnlHistory: CombPnlHistoryPoint[] = [];
  private botCloseOrderIds = new Set<string>();

  /** Set when position closed virtually (/close_pos, virtual trail, SL/TP, ...); reset after finalizeClosedPosition cleanup. */
  justManuallyClosedBy?: JustManuallyClosedBy;

  /**
   * Mutex for the close-order flow. Set to true before any path calls triggerCloseSignal,
   * released in its finally block. Any other path that wants to close checks this first and
   * bails out immediately if locked — preventing two market close orders from hitting the
   * exchange simultaneously (which would open an unintended opposite position).
   * Reset to false on new position open and on waitForResolveState.onExit().
   */
  isClosingPosition: boolean = false;

  /**
   * Guards the entry flow against concurrent trade ticks opening multiple positions before
   * currActivePosition is assigned and the state transition reaches wait-for-resolve.
   */
  isOpeningPosition: boolean = false;

  /**
   * Guards finalizeClosedPosition against concurrent calls from racing close paths
   * (e.g. optimization loop fire-and-forget racing with trailing stop / liquidation).
   * Reset to false whenever a new position is assigned to currActivePosition.
   */
  isFinalizingPosition: boolean = false;

  /**
   * Set to true once PnL has been recorded for the current position.
   * Guards handlePnL against being called more than once per position (last-line defence
   * against sequential races where isFinalizingPosition has already been cleared).
   * Reset to false whenever a new position is assigned to currActivePosition.
   */
  isPnlRecorded: boolean = false;

  isStopped: boolean = false;
  stopReason?: string;
  stopAtMs?: number;
  /** Graceful pause requested from the general Telegram channel. */
  pauseRequested: boolean = false;
  /** Distinguishes an operator pause from a fatal/internal stopped state. */
  isPausedByCommand: boolean = false;
  /** Graceful remove requested from the general Telegram channel. */
  removeRequested: boolean = false;

  orderWatcher: CombOrderWatcher;
  combCandles: CombCandles;
  combUtils: CombUtils;
  orderExecutor: CombOrderExecutor;
  startingState: CombStartingState;
  waitForSignalState: CombWaitForSignalState;
  waitForResolveState: CombWaitForResolveState;
  stoppedState: CombStoppedState;
  combCandleWatcher: CombCandleWatcher;
  optimizationLoop: CombOptimizationLoop;
  telegramHandler: CombTelegramHandler;
  currentState: CombState;
  combinationBot: CombinationBot;

  /** Optional callback for the general bot to receive instance events (position opened/closed, liquidated). */
  onInstanceEvent?: (event: CombInstanceEvent) => void;
  /** Optional: send a short line to the general COMB channel (e.g. state cleared after prior manual/TP-PB close). */
  onGeneralInfoMessage?: (message: string) => void;

  constructor(config: CombInstanceConfig, combinationBot: CombinationBot) {
    this.combinationBot = combinationBot;
    this.runId = randomUUID();
    this.stateBus = new EventEmitter();
    this.symbol = config.SYMBOL;
    this.leverage = config.LEVERAGE;
    this.margin = config.MARGIN;
    this.configuredMargin = config.MARGIN;
    this.tradeMarginMode = config.MARGIN_TRADE_MODE;
    const startingBalance = config.STARTING_BALANCE;
    if (this.tradeMarginMode === "fixed") {
      this.resetFixedBankroll(startingBalance);
    } else if (startingBalance != null && Number.isFinite(startingBalance) && startingBalance > 0) {
      this.startingBalance = startingBalance;
      this.equity = startingBalance;
    }
    if (this.tradeMarginMode === "percent_balance") {
      const explicitPercent = config.MARGIN_PERCENT_OF_BALANCE;
      if (explicitPercent != null && Number.isFinite(explicitPercent) && explicitPercent > 0) {
        this.marginPercentOfBalance = Math.min(explicitPercent, 100);
      } else if (this.equity != null && this.equity > 0 && this.margin > 0) {
        this.marginPercentOfBalance = Math.min((this.margin / this.equity) * 100, 100);
      }
      this.syncTradeMarginFromEquity();
    }
    this.triggerBufferPercentage = config.TRIGGER_BUFFER_PERCENTAGE;
    this.nSignal = config.N_SIGNAL_AND_ATR_LENGTH;
    this.trailingAtrLength = config.TRAILING_ATR_LENGTH ?? config.N_SIGNAL_AND_ATR_LENGTH;
    this.trailingHighestLookback = this.trailingAtrLength;
    this.optimizationWindowMinutes = config.OPTIMIZATION_WINDOW_MINUTES;
    this.updateIntervalMinutes = config.UPDATE_INTERVAL_MINUTES;
    const loopStartMs = config.OPTIMIZATION_LOOP_START_TIME
      ? Date.parse(config.OPTIMIZATION_LOOP_START_TIME)
      : NaN;
    this.optimizationLoopStartTimeMs =
      Number.isFinite(loopStartMs) && loopStartMs > 0 ? Math.floor(loopStartMs / 60_000) * 60_000 : undefined;
    this.trailBoundStepSize = config.TRAIL_BOUND_STEP_SIZE;
    this.trailMultiplierBounds = { min: config.TRAIL_MULTIPLIER_BOUNDS_MIN, max: config.TRAIL_MULTIPLIER_BOUNDS_MAX };
    this.telegramChatId = config.TELEGRAM_CHAT_ID.map(String).filter((id) => id.trim() !== "");
    this.marginStopLossPercent = config.MARGIN_STOP_LOSS;
    this.hardTakeProfitPercent = config.HARD_TAKE_PROFIT_PCT;
    this.partialTpAmountPercent = config.PARTIAL_TP_AMOUNT_PERCENT;
    this.partialTpSrRangePercent = config.PARTIAL_TP_SR_RANGE_PERCENT;
    this.partialTpRocThreshold = config.PARTIAL_TP_ROC_THRESHOLD;
    this.partialTpReaddRomPercent = config.PARTIAL_TP_READD_ROM_PERCENT;
    this.partialTpRepeatCycle = config.PARTIAL_TP_REPEAT_CYCLE !== false;
    this.scaleInMinUnrealizedPnlPercent = config.SCALE_IN_MIN_UNREALIZED_PNL_PERCENT;
    this.scaleInMarginPercent = config.SCALE_IN_MARGIN_PERCENT;
    this.badEntryFilters = resolveCombBadEntryFilters({
      badEntryFilters: config.BAD_ENTRY_FILTERS,
    });
    this.syncBadEntryLegacyFields();
    this.preventReoptClose = config.PREVENT_REOPT_CLOSE === true;
    this.trailCutPercent = config.TRAIL_CUT_PERCENT;
    this.trailCutMode = config.TRAIL_CUT_MODE ?? "extreme";
    this.trailCutStallMinutes = config.TRAIL_CUT_STALL_MINUTES;
    this.trailCutMinMfePercent = config.TRAIL_CUT_MIN_MFE_PERCENT;
    this.trailCutMaxRocClose = config.TRAIL_CUT_MAX_ROC_CLOSE;

    this.orderWatcher = new CombOrderWatcher();

    this.combCandles = new CombCandles(this);
    this.combUtils = new CombUtils(this);
    this.orderExecutor = new CombOrderExecutor(this);
    this.startingState = new CombStartingState(this);
    this.waitForSignalState = new CombWaitForSignalState(this);
    this.waitForResolveState = new CombWaitForResolveState(this);
    this.stoppedState = new CombStoppedState(this);
    this.combCandleWatcher = new CombCandleWatcher(this);
    this.optimizationLoop = new CombOptimizationLoop(this, this.optimizationLoopStartTimeMs);
    this.telegramHandler = new CombTelegramHandler(this);
    this.currentState = this.startingState;
  }

  queueMsg(message: string | Buffer): void {
    TelegramService.queueMsg(message, this.telegramChatId);
  }

  queueMsgPriority(message: string | Buffer): void {
    TelegramService.queueMsgPriority(message, this.telegramChatId);
  }

  /** Notify the general bot of an instance event (position opened/closed, liquidated). No-op if onInstanceEvent not set. */
  notifyInstanceEvent(event: CombInstanceEvent): void {
    this.onInstanceEvent?.(event);
  }

  /** 1m open of the entry trigger candle. Falls back to flooring `lastEntryTime` for older positions. */
  getTrailEntryCandleOpenMs(): number {
    if (this.entryCandleOpenMs > 0) return this.entryCandleOpenMs;
    if (this.lastEntryTime > 0) return Math.floor(this.lastEntryTime / 60_000) * 60_000;
    return 0;
  }

  resetTrailingStopTracking(): void {
    this.trailingAtrWindow = [];
    this.trailingCloseWindow = [];
    this.trailingStopTargets = undefined;
    this.trailRecentCandleStops = undefined;
    this.trailExtremeValidAfterOpenMs = undefined;
    this.trailCutBreakoutLevel = undefined;
    this.trailCutTightened = false;
    this.trailCutStallSinceMs = undefined;
    this.trailCutBestPrice = undefined;
    this.trailCutStop = undefined;
    this.trailCutArmedFromAdverse = false;
    this.virtualTrailStop = undefined;
  }

  isTrailCutEnabled(): boolean {
    const cut = this.trailCutPercent;
    if (cut == null || !(cut > 0) || !(cut < 100)) return false;
    return (
      (this.trailCutStallMinutes != null && this.trailCutStallMinutes > 0) ||
      this.trailCutMinMfePercent != null ||
      this.trailCutMaxRocClose != null
    );
  }

  /** Call after resetTrailingStopTracking on entry. */
  beginTrailCut(breakoutLevel: number | null): void {
    if (!this.isTrailCutEnabled()) return;
    if (breakoutLevel != null && Number.isFinite(breakoutLevel) && breakoutLevel > 0) {
      this.trailCutBreakoutLevel = breakoutLevel;
    }
  }

  isMarginStopLossEnabled(): boolean {
    return this.marginStopLossPercent != null && this.marginStopLossPercent > 0;
  }

  isHardTakeProfitEnabled(): boolean {
    return this.hardTakeProfitPercent != null && this.hardTakeProfitPercent > 0;
  }

  isBadEntryCloseEnabled(): boolean {
    return this.badEntryFilters.some((f) => f.action === "virtual_close");
  }

  private syncBadEntryLegacyFields(): void {
    const close = this.badEntryFilters.find((f) => f.action === "virtual_close") ?? this.badEntryFilters[0];
    this.badEntryLongRocHighThreshold = close?.longHighThreshold;
    this.badEntryShortRocLowThreshold = close?.shortLowThreshold;
    this.badEntryMinUnrealizedPnlPercent = close?.minUnrealizedPnlPercent;
  }

  resetBadEntryTracking(): void {
    this.lastEntrySignal = null;
    this.isBadEntrySignal = false;
    this.isConsolidationAfterBreakout = false;
    this.badEntryCloseArmed = false;
    this.badEntryMfePercent = null;
    this.badEntryArmedPullbackFracs = [];
    this.badEntryArmedFilterIdx = [];
  }

  /**
   * Dashboard `_checkStopBadEntrySignal`: 1m after the entry candle, MFE from high/low,
   * arm on close gates, close on close fill. Do not call from LTP ticks.
   */
  shouldEvaluateBadEntryOnClosedCandle(closedCandleOpenMs: number): boolean {
    if (!this.isBadEntryCloseEnabled()) return false;
    if (!this.isBadEntrySignal) return false;
    if (this.justManuallyClosedBy || this.isClosingPosition) return false;
    if (!this.currActivePosition) return false;
    if (this.currentState !== this.waitForResolveState) return false;
    const entryOpen = this.entryCandleOpenMs > 0 ? this.entryCandleOpenMs : this.lastEntryTime;
    if (!(entryOpen > 0) || closedCandleOpenMs < entryOpen + 60_000) return false;
    return true;
  }

  async closeBadEntryIfNeededOnCandleClose(
    consolidationFromPreviousBar: boolean,
    closedCandleOpenMs: number,
  ): Promise<void> {
    if (!this.shouldEvaluateBadEntryOnClosedCandle(closedCandleOpenMs)) {
      return;
    }
    const position = this.currActivePosition;
    if (!position) return;

    const closedCandle = this.currCandles.find((candle) => candle.openTime === closedCandleOpenMs);
    const close = closedCandle?.closePrice;
    if (!closedCandle || close == null || !Number.isFinite(close)) {
      console.log(
        `[COMB] badSignal skipped: closed candle missing symbol=${this.symbol} closedCandleOpen=${new Date(closedCandleOpenMs).toISOString()}`
      );
      return;
    }
    const exitFill = this.quantizeToTick(close, position.side === "long" ? "down" : "up");
    const entryPrice = this.positionEntryPrice(position);
    const unrealizedPnl = this.pnlPercentOfMargin(position.side, entryPrice, exitFill);
    const bestPrice = position.side === "long" ? closedCandle.highPrice : closedCandle.lowPrice;
    const bestPnl = this.pnlPercentOfMargin(position.side, entryPrice, bestPrice);
    if (bestPnl != null) {
      this.badEntryMfePercent =
        this.badEntryMfePercent == null ? bestPnl : Math.max(this.badEntryMfePercent, bestPnl);
    }

    const closeMatches = matchingBadEntryFilters(
      this.badEntryFilters,
      this.lastEntrySignal,
      position.side,
    ).filter((f) => f.action === "virtual_close");
    if (closeMatches.length === 0) return;

    for (const filter of closeMatches) {
      if (!filterVirtualCloseGatePasses(filter, unrealizedPnl, consolidationFromPreviousBar)) continue;
      const frac = badEntryMfePullbackFraction(filter);
      this.badEntryCloseArmed = true;
      if (!this.badEntryArmedPullbackFracs.includes(frac)) {
        this.badEntryArmedPullbackFracs.push(frac);
      }
      const idx = this.badEntryFilters.indexOf(filter);
      if (idx >= 0 && !this.badEntryArmedFilterIdx.includes(idx)) this.badEntryArmedFilterIdx.push(idx);
    }
    if (!this.badEntryCloseArmed || unrealizedPnl == null) return;

    const mfe = this.badEntryMfePercent;
    const shouldClose = this.badEntryArmedPullbackFracs.some((frac) => {
      if (frac >= 1) return true;
      if (mfe == null || !(mfe > 0)) return false;
      return unrealizedPnl <= mfe * frac;
    });
    if (!shouldClose) return;

    const side = position.side;
    console.log(
      `[COMB] badSignal candleClose (${side}) symbol=${this.symbol} closedCandleOpen=${new Date(closedCandleOpenMs).toISOString()}` +
      ` uPnL=${unrealizedPnl} mfe=${mfe}`
    );
    // Name the armed filter(s) whose pullback rule is met now.
    const fired = this.badEntryArmedFilterIdx.filter((i) => {
      const frac = badEntryMfePullbackFraction(this.badEntryFilters[i]);
      return frac >= 1 || (mfe != null && mfe > 0 && unrealizedPnl <= mfe * frac);
    });
    const firedIdx = fired.length ? fired : this.badEntryArmedFilterIdx;
    this.queueMsg(
      `⚡ Quick profit (${side.toUpperCase()}) — entry filter ${fmtFilterRefs(firedIdx) || "?"}\n` +
      firedIdx.map((i) => describeFilter(this.badEntryFilters[i], i)).join("\n") + "\n" +
      `${describeEntryValues(this.lastEntrySignal, side)}\n` +
      `Closed at ROM ${fmtSignedPct(unrealizedPnl)} (peak ${mfe != null ? fmtSignedPct(mfe) : "n/a"}) on the 1m candle of ${new Date(closedCandleOpenMs).toISOString().slice(11, 16)} UTC\n` +
      VIRTUAL_CLOSE_STATE_NOTE
    );
    await this.virtualClosePosition("bad_signal");
  }

  /** Open PnL as a percent of margin. Same unit as the dashboard bad-entry filter. */
  private pnlPercentOfMargin(side: TPositionSide, entryPrice: number, markPrice: number): number | null {
    if (!(entryPrice > 0) || !(this.leverage > 0) || !Number.isFinite(markPrice)) return null;
    const move = side === "long" ? (markPrice - entryPrice) / entryPrice : (entryPrice - markPrice) / entryPrice;
    return move * this.leverage * 100;
  }

  /**
   * ATR trail (blue line): last two finished candles vs their own stops.
   * Candle watcher only, once per minute.
   * Still runs after a virtual close (trail cut included). That close keeps state
   * until this natural trail is hit, which is what clears it.
   */
  async closeAtrTrailIfNeededOnCandleClose(): Promise<void> {
    if (this.currentState !== this.waitForResolveState) return;
    if (!this.currActivePosition || this.isClosingPosition) return;
    await this.waitForResolveState.closeIfRecentCandleTrailBreached();
  }

  /**
   * Hard SL from entry: price move = (percent / leverage), i.e. percent of margin (ROM).
   * Quantize long down / short up so the trigger is not easier than the raw level.
   */
  computeStopLossPrice(entryFill: number, side: TPositionSide): number | undefined {
    if (!this.isMarginStopLossEnabled()) return undefined;
    if (!Number.isFinite(entryFill) || !(this.leverage > 0)) return undefined;

    const stopLossPctFrac = this.marginStopLossPercent! / 100;
    const raw =
      side === "long"
        ? entryFill * (1 - stopLossPctFrac / this.leverage)
        : entryFill * (1 + stopLossPctFrac / this.leverage);
    return quantizePriceByPrecision(raw, this.pricePrecision, side === "long" ? "down" : "up");
  }

  /**
   * Hard TP from entry: price move = (percent / leverage), i.e. percent of margin (ROM).
   * Quantize long up / short down so the trigger is not easier than the raw level.
   */
  computeTakeProfitPrice(entryFill: number, side: TPositionSide): number | undefined {
    if (!this.isHardTakeProfitEnabled()) return undefined;
    if (!Number.isFinite(entryFill) || !(this.leverage > 0)) return undefined;

    const takeProfitPctFrac = this.hardTakeProfitPercent! / 100;
    const raw =
      side === "long"
        ? entryFill * (1 + takeProfitPctFrac / this.leverage)
        : entryFill * (1 - takeProfitPctFrac / this.leverage);
    return quantizePriceByPrecision(raw, this.pricePrecision, side === "long" ? "up" : "down");
  }

  /** Recompute currStopLossPrice from the active position (e.g. after open or /set_sl). */
  updateCurrStopLossFromPosition(): void {
    const pos = this.currActivePosition;
    if (!pos || !this.isMarginStopLossEnabled()) {
      this.currStopLossPrice = undefined;
    } else {
      this.currStopLossPrice = this.computeStopLossPrice(this.positionEntryPrice(pos), pos.side);
    }
    this.applyScaleInStopGuard();
  }

  /**
   * Entry the rules measure from (SL, TP, entry filters, trail cut, partial TP, scale-in).
   * Stays at the original fill after a re-add or a scale-in moves the exchange average, as in the dashboard.
   */
  positionEntryPrice(pos: IPosition): number {
    const entry = this.partialCycleEntryPrice;
    return entry != null && entry > 0 ? entry : pos.avgPrice;
  }

  /** A stop is armed: the margin SL, or the scale-in guard in front of the liquidation. */
  hasActiveStopLoss(): boolean {
    return this.currStopLossPrice != null && (this.isMarginStopLossEnabled() || this.scaleInStopGuardActive);
  }

  /** Recompute currTakeProfitPrice from the active position (e.g. after open or /set_tp). */
  updateCurrTakeProfitFromPosition(): void {
    const pos = this.currActivePosition;
    if (!pos || !this.isHardTakeProfitEnabled()) {
      this.currTakeProfitPrice = undefined;
      return;
    }
    this.currTakeProfitPrice = this.computeTakeProfitPrice(this.positionEntryPrice(pos), pos.side);
  }

  formatMarginStopLossStatus(pricePrecision?: number): string {
    if (!this.isMarginStopLossEnabled()) return "Margin stop loss: disabled";
    const fd = pricePrecision ?? this.pricePrecision;
    const pricePart =
      this.currStopLossPrice != null
        ? ` → ${formatEnUsNumber(this.currStopLossPrice, fd)}`
        : "";
    return `Margin stop loss: ${formatEnUsNumber(this.marginStopLossPercent!, 4)}% of margin${pricePart}`;
  }

  formatHardTakeProfitStatus(pricePrecision?: number): string {
    if (!this.isHardTakeProfitEnabled()) return "Hard take profit: disabled";
    const fd = pricePrecision ?? this.pricePrecision;
    const pricePart =
      this.currTakeProfitPrice != null
        ? ` → ${formatEnUsNumber(this.currTakeProfitPrice, fd)}`
        : "";
    return `Hard take profit: ${formatEnUsNumber(this.hardTakeProfitPercent!, 4)}% of margin${pricePart}`;
  }

  formatTrailCutStatus(): string {
    if (!this.isTrailCutEnabled()) return "Trail cut: off";

    const mode = this.trailCutMode === "extreme" ? "lock" : "cut";
    const filters: string[] = [];
    if (this.trailCutStallMinutes != null && this.trailCutStallMinutes > 0) filters.push(`stall ${this.trailCutStallMinutes}m`);
    if (this.trailCutMinMfePercent != null) filters.push(`MFE ≥${this.trailCutMinMfePercent}%`);
    if (this.trailCutMaxRocClose != null) filters.push(`ROC close ≤${+(this.trailCutMaxRocClose * 100).toFixed(4)}%`);

    const lines = [
      `Trail ${mode}: ${this.trailCutPercent}%${filters.length ? ` | ${filters.join(", ")}` : ""}`,
    ];

    if (this.currActivePosition && this.trailCutTightened) {
      const stop = this.trailCutStop;
      const price = stop != null ? formatEnUsNumber(stop.bufferedLevel, this.pricePrecision) : "pending";
      const expected = this.formatExpectedPnl(stop?.bufferedLevel);
      lines.push(`✂️ TRAIL CUT ON — stop ${price}${expected}`);
      return lines.join("\n");
    }

    if (this.currActivePosition) {
      const stall = this.formatTrailCutStallProgress();
      stall && lines.push(`Waiting: ${stall}`);
    }
    return lines.join("\n");
  }

  /** Taker fee on entry notional plus exit notional (0.05% each side). */
  private estimateRoundTripFees(avgPrice: number, exitPrice: number, size: number): BigNumber {
    const qty = new BigNumber(size).abs();
    return qty.times(avgPrice).plus(qty.times(exitPrice)).times(CombBotInstance.DASHBOARD_FEE_RATE);
  }

  formatExpectedPnl(price: number | null | undefined): string {
    const position = this.currActivePosition;
    if (price == null || !position || !Number.isFinite(price)) return "";
    const gross = calc_UnrealizedPnl(position, price);
    const fees = this.estimateRoundTripFees(position.avgPrice, price, position.size);
    const pnl = new BigNumber(gross).minus(fees).toNumber();
    const icon = pnl >= 0 ? "🟩" : "🟥";
    return ` (expected pnl: ${icon} ${pnl.toFixed(2)} USDT)`;
  }

  private formatTrailCutStallProgress(): string | null {
    const needed = this.trailCutStallMinutes;
    if (needed == null || !(needed > 0) || this.trailCutStallSinceMs == null) return null;
    const elapsedMin = Math.max(0, (Date.now() - this.trailCutStallSinceMs) / 60_000);
    return `stall ${elapsedMin.toFixed(0)}/${needed}m`;
  }

  /** Every entry filter in plain words, plus the live state of the open position. */
  formatBadEntryStatus(): string {
    if (!this.badEntryFilters.length) return "Entry filters: none";
    const lines = [
      `Entry filters (${this.badEntryFilters.length}; each reads the breakout at entry, all its conditions must hold):`,
      ...this.badEntryFilters.map((f, i) => describeFilter(f, i)),
    ];
    const live = this.formatEntryFilterLiveStatus();
    if (live) lines.push(live);
    return lines.join("\n");
  }

  /** One line: which quick-profit filters match the open position, armed state, peak ROM. */
  formatEntryFilterLiveStatus(): string | null {
    const pos = this.currActivePosition;
    if (!pos || !this.badEntryFilters.length || pos.marginMode === "virtual" || this.justManuallyClosedBy) return null;
    const matches = matchingFilterIndices(this.badEntryFilters, this.lastEntrySignal, pos.side).filter(
      (i) => this.badEntryFilters[i].action === "virtual_close",
    );
    if (!matches.length) return "Entry filters: none match this entry (no quick profit, it rides the trail)";
    const armed = this.badEntryArmedFilterIdx.length
      ? `armed: ${fmtFilterRefs(this.badEntryArmedFilterIdx)}`
      : "not armed yet";
    const peak = this.badEntryMfePercent != null ? ` · peak ROM ${fmtSignedPct(this.badEntryMfePercent)}` : "";
    return `Entry filters: ${fmtFilterRefs(matches)} match this entry · ${armed}${peak}`;
  }

  /** ROM % from the original entry at a price (what SL, filters, partial TP and scale-in read). */
  romFromEntry(price: number): number | null {
    const pos = this.currActivePosition;
    if (!pos) return null;
    return this.pnlPercentOfMargin(pos.side, this.positionEntryPrice(pos), price);
  }

  formatPreventReoptStatus(): string {
    return describePreventReoptClose({
      enabled: this.preventReoptClose,
      updateIntervalMinutes: this.updateIntervalMinutes,
      temporaryTrailMultiplier: this.currActivePosition ? this.temporaryTrailMultiplier : undefined,
      nextMultiplier: this.trailingStopMultiplier,
    });
  }

  /** Summary of the position's path, appended to the PnL message on close. */
  formatPositionJourney(exitReason: string): string {
    const pos = this.currActivePosition;
    if (!pos) return "";
    const lines = [
      `Position ${pos.side.toUpperCase()} · entry ${this.positionEntryPrice(pos)} · closed by ${exitReasonText(exitReason)}`,
    ];
    if (this.lastEntryTime > 0) {
      lines.push(`Held: ${fmtMinutes(Math.max(1, Math.round((Date.now() - this.lastEntryTime) / 60_000)))}`);
    }
    if (this.badEntryFilters.length && this.lastEntrySignal) {
      const matches = matchingFilterIndices(this.badEntryFilters, this.lastEntrySignal, pos.side);
      lines.push(
        `Entry filters: ${matches.length ? `${fmtFilterRefs(matches)} matched` : "none matched"}` +
          (this.badEntryArmedFilterIdx.length ? ` · armed ${fmtFilterRefs(this.badEntryArmedFilterIdx)}` : ""),
      );
    }
    if (this.isScaleInEnabled()) {
      lines.push(
        this.scaleInDone
          ? `Scale-in: added ${fmtPct(this.scaleInMarginPercent!)} margin${this.scaleInFillPrice != null ? ` at ${this.scaleInFillPrice}` : ""}`
          : "Scale-in: not triggered",
      );
    }
    if (this.isPartialTakeProfitEnabled()) {
      lines.push(`Partial TP: ${this.partialScaleOutCount} scale-out, ${this.partialReaddCount} re-add`);
    }
    return lines.join("\n");
  }

  private hasRealExchangePosition(): boolean {
    return (
      !!this.currActivePosition &&
      this.currActivePosition.marginMode !== "virtual" &&
      this.justManuallyClosedBy !== "minority_prevention"
    );
  }

  applyTradeMarginConfig(
    args:
      | { mode: "fixed"; margin: number }
      | { mode: "percent_balance"; percent: number; equity: number },
  ): void {
    if (args.mode === "fixed") {
      this.tradeMarginMode = "fixed";
      this.margin = args.margin;
      this.marginPercentOfBalance = undefined;
      this.resetFixedBankroll();
    } else {
      this.tradeMarginMode = "percent_balance";
      this.equity = args.equity;
      if (this.startingBalance == null || !(this.startingBalance > 0)) {
        this.startingBalance = args.equity;
      }
      this.marginPercentOfBalance = Math.min(args.percent, 100);
      this.syncTradeMarginFromEquity();
    }
    this.updateCurrStopLossFromPosition();
  }

  isEquitySizingEnabled(): boolean {
    return (
      this.tradeMarginMode === "percent_balance" &&
      this.startingBalance != null &&
      this.startingBalance > 0 &&
      this.equity != null &&
      this.marginPercentOfBalance != null &&
      this.marginPercentOfBalance > 0
    );
  }

  isFixedBankrollEnabled(): boolean {
    return (
      this.tradeMarginMode === "fixed" &&
      this.startingBalance != null &&
      this.startingBalance > 0 &&
      this.equity != null
    );
  }

  /** Fixed balance cannot fund the next entry. Entry size stays at MARGIN. */
  isFixedBankrollBelowMargin(): boolean {
    return this.isFixedBankrollEnabled() && (this.equity as number) < this.margin;
  }

  /**
   * Set the fixed-mode balance and its cap.
   * An explicit positive balance is the cap. Otherwise the cap is 10 × current margin.
   */
  resetFixedBankroll(explicitBalance?: number): void {
    const explicit =
      explicitBalance != null && Number.isFinite(explicitBalance) && explicitBalance > 0
        ? explicitBalance
        : undefined;
    const bankroll =
      explicit ??
      (this.margin > 0 ? this.margin * CombBotInstance.FIXED_BANKROLL_MARGIN_MULTIPLE : 0);
    if (!(bankroll > 0)) {
      this.startingBalance = undefined;
      this.equity = undefined;
      this.fixedBankrollPnLBooked = false;
      return;
    }
    this.startingBalance = bankroll;
    this.equity = bankroll;
    this.fixedBankrollPnLBooked = false;
  }

  syncTradeMarginFromEquity(): void {
    if (!this.isEquitySizingEnabled()) return;
    const equity = this.equity!;
    const percent = this.marginPercentOfBalance!;
    this.margin = equity > 0 ? new BigNumber(equity).times(percent).div(100).toNumber() : 0;
  }

  lockCurrPositionTradeMargin(): void {
    if (!this.isEquitySizingEnabled()) return;
    this.currPositionTradeMargin = this.margin;
  }

  formatEquityStatus(): string {
    const nextEntry = formatEnUsNumber(this.margin, 4);
    if (this.isFixedBankrollEnabled()) {
      const balance = formatEnUsNumber(this.equity ?? 0, 4);
      const cap = formatEnUsNumber(this.startingBalance!, 2);
      return [
        `Fixed balance: ${balance} USDT (cap ${cap}; profits refill up to the cap)`,
        `Next-entry size: ${nextEntry} USDT (fixed; same amount every trade)`,
      ].join("\n");
    }
    if (this.tradeMarginMode === "fixed" || !this.isEquitySizingEnabled()) {
      return [
        `Next-entry size: ${nextEntry} USDT (fixed; same amount every trade)`,
        "Paper compounding: OFF",
      ].join("\n");
    }
    const equity = formatEnUsNumber(this.equity ?? 0, 4);
    const started = formatEnUsNumber(this.startingBalance!, 2);
    const percent = formatEnUsNumber(this.marginPercentOfBalance ?? 0, 4);
    return [
      `Paper equity: ${equity} USDT (started at ${started}) (virtual independent)`,
      `Next-entry size: ${nextEntry} USDT (${percent}% of paper equity)`,
    ].join("\n");
  }

  /** Same 0.05% notional fee as dashboard trail-mult backtest (entry + exit). */
  private static readonly DASHBOARD_FEE_RATE = 0.05 / 100;
  private static readonly FIXED_BANKROLL_MARGIN_MULTIPLE = 10;

  private quantizeToTick(price: number, mode: "up" | "down"): number {
    if (!Number.isFinite(price)) return price;
    const tickSize = this.tickSize;
    if (!Number.isFinite(tickSize) || tickSize <= 0) {
      return quantizePriceByPrecision(price, this.pricePrecision, mode);
    }
    const q = new BigNumber(price).div(tickSize);
    const rounded = mode === "up" ? q.integerValue(BigNumber.ROUND_CEIL) : q.integerValue(BigNumber.ROUND_FLOOR);
    return rounded.times(tickSize).toNumber();
  }

  applyEquityDelta(delta: number, source: "natural_close" | "virtual_close"): void {
    if (!this.isEquitySizingEnabled() || this.equity == null) return;
    const previous = this.equity;
    this.equity = new BigNumber(this.equity).plus(delta).toNumber();
    this.syncTradeMarginFromEquity();
    console.log(
      `[COMB] equity updated symbol=${this.symbol} source=${source} delta=${delta.toFixed(4)} equity=${previous.toFixed(4)}→${this.equity.toFixed(4)} nextMargin=${this.margin.toFixed(4)}`
    );
    const reason =
      source === "virtual_close"
        ? "virtual close"
        : "natural close";
    this.queueMsg(
      `📊 Paper equity updated (MARGIN_TRADE_MODE: percent_balance)\n` +
      `Reason: ${reason}\n` +
      `Delta: ${delta >= 0 ? "🟩" : "🟥"} ${delta.toFixed(4)} USDT\n` +
      `Paper equity: ${previous.toFixed(4)} → ${this.equity.toFixed(4)} USDT\n` +
      `Next-entry size: ${this.margin.toFixed(4)} USDT (${this.marginPercentOfBalance}% of paper equity)`
    );
  }

  /**
   * Book realized PnL into the fixed balance. Profits refill up to startingBalance.
   * Entry size does not change.
   */
  applyFixedBankrollDelta(delta: number, source: "natural_close" | "virtual_close"): void {
    if (!this.isFixedBankrollEnabled() || this.equity == null || this.startingBalance == null) return;
    if (!Number.isFinite(delta)) return;
    const previous = this.equity;
    const uncapped = new BigNumber(previous).plus(delta);
    const cap = new BigNumber(this.startingBalance);
    const next = uncapped.isGreaterThan(cap) ? cap : uncapped;
    this.equity = next.toNumber();
    const applied = next.minus(previous).toNumber();
    const clamped = uncapped.isGreaterThan(cap);
    console.log(
      `[COMB] fixed balance updated symbol=${this.symbol} source=${source} delta=${delta.toFixed(4)} applied=${applied.toFixed(4)} balance=${previous.toFixed(4)}→${this.equity.toFixed(4)} cap=${this.startingBalance.toFixed(4)} margin=${this.margin.toFixed(4)}`
    );
    const reason = source === "virtual_close" ? "exchange close" : "natural close";
    this.queueMsg(
      `📊 Fixed balance updated (MARGIN_TRADE_MODE: fixed)\n` +
      `Reason: ${reason}\n` +
      `Delta: ${applied >= 0 ? "🟩" : "🟥"} ${applied.toFixed(4)} USDT\n` +
      `Balance: ${previous.toFixed(4)} → ${this.equity.toFixed(4)} USDT (cap ${this.startingBalance.toFixed(4)})\n` +
      (clamped ? `Profit above the cap was not added.\n` : "") +
      `Next-entry size: ${this.margin.toFixed(4)} USDT`
    );
  }

  /**
   * Stop this symbol when the fixed balance cannot fund the next entry.
   * Returns true when this call performed the stop.
   */
  stopIfFixedBankrollBelowMargin(): boolean {
    if (!this.isFixedBankrollBelowMargin() || this.isStopped) return false;
    const balance = this.equity ?? 0;
    const reason = `fixed_balance_below_margin: balance=${balance.toFixed(4)} margin=${this.margin.toFixed(4)}`;
    this.stopInstance(reason);
    this.queueMsg(
      `⛔ Fixed balance is below the next-entry size.\n` +
      `Balance: ${balance.toFixed(4)} USDT\n` +
      `Next-entry size: ${this.margin.toFixed(4)} USDT\n` +
      `Stopping this symbol instance. Other symbols keep running.`
    );
    this.stateBus.emit(EEventBusEventType.StateChange, this.stoppedState);
    return true;
  }

  /**
   * Update local leverage. If there is no real open position, apply it on the exchange
   * immediately (same as starting state) so the next entry is not ruined.
   * With a live position, starting state applies the new leverage after close.
   */
  async applyLeverage(newLeverage: number): Promise<{ appliedOnExchange: boolean }> {
    const applyOnExchangeNow = !this.hasRealExchangePosition() && !this.isOpeningPosition;
    if (applyOnExchangeNow) {
      await ExchangeService.setLeverage(this.symbol, newLeverage);
    }
    this.leverage = newLeverage;
    this.updateCurrStopLossFromPosition();
    this.updateCurrTakeProfitFromPosition();
    this.updateCurrPartialReaddPriceFromPosition();
    return { appliedOnExchange: applyOnExchangeNow };
  }

  /**
   * Set margin stop-loss percent (0 or invalid disables). Recalculates price when a position is open.
   */
  applyMarginStopLossPercent(percent: number): void {
    if (!Number.isFinite(percent) || percent <= 0) {
      this.marginStopLossPercent = undefined;
      this.currStopLossPrice = undefined;
      this.applyScaleInStopGuard();
      return;
    }
    this.marginStopLossPercent = percent;
    this.updateCurrStopLossFromPosition();
  }

  /**
   * Set hard take-profit percent of margin (0 or invalid disables). Recalculates price when a position is open.
   */
  applyHardTakeProfitPercent(percent: number): void {
    if (!Number.isFinite(percent) || percent <= 0) {
      this.hardTakeProfitPercent = undefined;
      this.currTakeProfitPrice = undefined;
      return;
    }
    this.hardTakeProfitPercent = percent;
    this.updateCurrTakeProfitFromPosition();
  }

  isPartialTakeProfitEnabled(): boolean {
    return (
      this.partialTpAmountPercent != null &&
      this.partialTpAmountPercent > 0 &&
      this.partialTpAmountPercent <= 100 &&
      this.partialTpSrRangePercent != null &&
      this.partialTpSrRangePercent > 0 &&
      this.partialTpRocThreshold != null &&
      this.partialTpRocThreshold > 0 &&
      this.partialTpReaddRomPercent != null &&
      this.partialTpReaddRomPercent > 0
    );
  }

  resetPartialCycleState(): void {
    this.partialReaddArmed = false;
    this.partialCycleClosedNotional = 0;
    this.partialCycleDidPartial = false;
    this.partialCycleEntryPrice = undefined;
    this.currPartialReaddPrice = undefined;
    this.partialScaleOutCount = 0;
    this.partialReaddCount = 0;
    this.resetScaleInState();
  }

  /** Call on entry, after the trade margin is locked. Also starts the scale-in state. */
  beginPartialCycle(entryPrice: number): void {
    this.resetPartialCycleState();
    this.scaleInEntryMargin = this.currPositionTradeMargin ?? this.currActivePosition?.initialMargin ?? this.margin;
    if (!(entryPrice > 0)) return;
    this.partialCycleEntryPrice = entryPrice;
  }

  /**
   * Re-add ROM from original entry: price move = (percent / leverage).
   */
  computePartialReaddPrice(entryFill: number, side: TPositionSide): number | undefined {
    if (!this.isPartialTakeProfitEnabled() || this.partialTpReaddRomPercent == null) return undefined;
    if (!Number.isFinite(entryFill) || !(this.leverage > 0)) return undefined;
    const romFrac = this.partialTpReaddRomPercent / 100;
    const raw =
      side === "long"
        ? entryFill * (1 + romFrac / this.leverage)
        : entryFill * (1 - romFrac / this.leverage);
    return quantizePriceByPrecision(raw, this.pricePrecision, side === "long" ? "down" : "up");
  }

  updateCurrPartialReaddPriceFromPosition(): void {
    const pos = this.currActivePosition;
    const entry = this.partialCycleEntryPrice ?? pos?.avgPrice;
    if (!pos || !this.isPartialTakeProfitEnabled() || !this.partialReaddArmed || entry == null) {
      this.currPartialReaddPrice = undefined;
      return;
    }
    this.currPartialReaddPrice = this.computePartialReaddPrice(entry, pos.side);
  }

  applyPartialTakeProfit(update: {
    amountPercent: number;
    srRangePercent: number;
    rocThreshold: number;
    readdRomPercent: number;
    repeatCycle: boolean;
  } | null): void {
    const enabled =
      update != null &&
      Number.isFinite(update.amountPercent) &&
      update.amountPercent > 0 &&
      update.amountPercent <= 100 &&
      Number.isFinite(update.srRangePercent) &&
      update.srRangePercent > 0 &&
      Number.isFinite(update.rocThreshold) &&
      update.rocThreshold > 0 &&
      Number.isFinite(update.readdRomPercent) &&
      update.readdRomPercent > 0;
    if (!enabled || update == null) {
      this.partialTpAmountPercent = undefined;
      this.partialTpSrRangePercent = undefined;
      this.partialTpRocThreshold = undefined;
      this.partialTpReaddRomPercent = undefined;
      this.partialTpRepeatCycle = true;
      this.partialReaddArmed = false;
      this.partialCycleClosedNotional = 0;
      this.currPartialReaddPrice = undefined;
      return;
    }
    this.partialTpAmountPercent = update.amountPercent;
    this.partialTpSrRangePercent = update.srRangePercent;
    this.partialTpRocThreshold = update.rocThreshold;
    this.partialTpReaddRomPercent = update.readdRomPercent;
    this.partialTpRepeatCycle = update.repeatCycle;
    this.updateCurrPartialReaddPriceFromPosition();
  }

  private srRocSlipFill(side: TPositionSide, closePx: number, isExit: boolean): number {
    const adverse = isExit
      ? side === "long"
        ? closePx * (1 - ADVERSE_SLIPPAGE_FRAC)
        : closePx * (1 + ADVERSE_SLIPPAGE_FRAC)
      : side === "long"
        ? closePx * (1 + ADVERSE_SLIPPAGE_FRAC)
        : closePx * (1 - ADVERSE_SLIPPAGE_FRAC);
    return this.quantizeToTick(adverse, side === "long" ? (isExit ? "down" : "up") : isExit ? "up" : "down");
  }

  /**
   * Dashboard `_checkSrRocPartialCycle`: on the closed 1m candle, scale out when live SR
   * range and ROC hit, then re-add that slice's notional when ROM from original entry
   * falls to `partialTpReaddRomPercent`. Use the previous-bar signal, like the backtest.
   */
  async checkSrRocPartialCycleOnCandleClose(
    closedCandleOpenMs: number,
    signalForBar: CombSignalResult | null,
  ): Promise<void> {
    if (!this.isPartialTakeProfitEnabled()) return;
    if (this.justManuallyClosedBy || this.isClosingPosition || !this.currActivePosition) return;
    if (this.currentState !== this.waitForResolveState) return;
    if (this.currActivePosition.marginMode === "virtual") return;

    const position = this.currActivePosition;
    const entryPrice = this.partialCycleEntryPrice ?? position.avgPrice;
    if (!(entryPrice > 0) || !(this.leverage > 0)) return;

    const closedCandle = this.currCandles.find((candle) => candle.openTime === closedCandleOpenMs);
    const closePx = closedCandle?.closePrice;
    if (!closedCandle || closePx == null || !Number.isFinite(closePx) || !(closePx > 0)) return;

    const side = position.side;
    const closeFillExit = this.srRocSlipFill(side, closePx, true);
    const romNow = this.pnlPercentOfMargin(side, entryPrice, closeFillExit);
    if (romNow == null) return;

    if (this.partialReaddArmed) {
      if (!shouldReaddPartial(romNow, this.partialTpReaddRomPercent!)) return;
      const fill = this.srRocSlipFill(side, closePx, false);
      const addBase = readdBaseFromNotional(this.partialCycleClosedNotional, fill);
      if (!(addBase > 0)) {
        this.partialReaddArmed = false;
        this.partialCycleClosedNotional = 0;
        this.currPartialReaddPrice = undefined;
        return;
      }
      await this.executePartialReadd(this.partialCycleClosedNotional, romNow);
      return;
    }

    const hits = liveSrRocHitsPartial({
      side,
      srRangePercent: entrySrRangePercent(signalForBar),
      rocHigh: signalForBar?.roc?.rocHigh,
      rocLow: signalForBar?.roc?.rocLow,
      minSrRangePercent: this.partialTpSrRangePercent!,
      rocThreshold: this.partialTpRocThreshold!,
    });
    if (!hits) return;
    if (!allowAnotherScaleOut(this.partialTpRepeatCycle, this.partialCycleDidPartial)) return;
    if (this.partialCycleDidPartial && romNow <= this.partialTpReaddRomPercent!) return;
    const stillFavorable = side === "long" ? closeFillExit > entryPrice : closeFillExit < entryPrice;
    if (!stillFavorable) return;

    await this.executePartialScaleOut(closeFillExit, romNow);
  }

  private async executePartialScaleOut(closeFillExit: number, romNow: number): Promise<void> {
    const position = this.currActivePosition;
    if (!position || this.partialTpAmountPercent == null) return;

    if (this.partialTpAmountPercent >= 100) {
      this.partialCycleDidPartial = true;
      await this.virtualClosePosition("hard_take_profit", closeFillExit);
      return;
    }

    this.isClosingPosition = true;
    try {
      const amountFrac = Math.min(this.partialTpAmountPercent, 100) / 100;
      const remainFrac = 1 - amountFrac;
      const marginForSize = this.currPositionTradeMargin ?? position.initialMargin;
      const closedNotional = new BigNumber(marginForSize).times(amountFrac).times(this.leverage).toNumber();
      const closed = await this.orderExecutor.partialClose(amountFrac);
      position.size *= remainFrac;
      position.notional *= remainFrac;
      position.initialMargin *= remainFrac;
      if (position.maintenanceMargin != null) position.maintenanceMargin *= remainFrac;
      if (this.currPositionTradeMargin != null) this.currPositionTradeMargin *= remainFrac;

      const entryPrice = this.partialCycleEntryPrice ?? position.avgPrice;
      const diff = position.side === "long" ? closed.fillPrice - entryPrice : entryPrice - closed.fillPrice;
      const gross = diff * closed.closedQty;
      const fee = Math.abs(closed.fillPrice * closed.closedQty) * CombBotInstance.DASHBOARD_FEE_RATE;
      const net = new BigNumber(gross).minus(fee).toNumber();
      this.totalActualCalculatedProfit = new BigNumber(this.totalActualCalculatedProfit).plus(net).toNumber();
      this.applyEquityDelta(net, "virtual_close");
      if (this.isFixedBankrollEnabled()) {
        this.applyFixedBankrollDelta(net, "virtual_close");
      }

      this.partialCycleDidPartial = true;
      if (this.scaleInDone) await this.refreshScaleInLiquidationFromExchange();
      if (armPartialReadd(romNow, this.partialTpReaddRomPercent!)) {
        this.partialReaddArmed = true;
        this.partialCycleClosedNotional = closedNotional;
        this.updateCurrPartialReaddPriceFromPosition();
      } else {
        this.partialReaddArmed = false;
        this.partialCycleClosedNotional = 0;
        this.currPartialReaddPrice = undefined;
      }

      this.partialScaleOutCount++;
      const message =
        `🟣 Partial TP: closed ${this.partialTpAmountPercent}% of the ${position.side.toUpperCase()} at ${closed.fillPrice}\n` +
        `Why: live S/R range ≥ ${fmtPct(this.partialTpSrRangePercent!)} and ROC beyond ${+(this.partialTpRocThreshold! * 100).toFixed(4)}% on the last 1m close\n` +
        `ROM from entry: ${fmtSignedPct(romNow)}\n` +
        `Locked: ${net >= 0 ? "🟩" : "🟥"} ${net.toFixed(4)} USDT\n` +
        (this.partialReaddArmed
          ? `The rest stays open. If ROM falls back to ≤ ${fmtPct(this.partialTpReaddRomPercent!)}, the closed part is bought back.`
          : `The rest stays open (no buy-back: ROM was not above ${fmtPct(this.partialTpReaddRomPercent!)}).`);
      this.queueMsgPriority(message);
      console.log(
        `[COMB] partial SR+ROC scale-out symbol=${this.symbol} fill=${closed.fillPrice} qty=${closed.closedQty} net=${net.toFixed(4)} readdArmed=${this.partialReaddArmed}`
      );
    } catch (error) {
      console.error(`[COMB] partial SR+ROC scale-out failed symbol=${this.symbol}:`, error);
      this.queueMsgPriority(`Partial TP scale-out failed for ${this.symbol}. It will try again.`);
    } finally {
      this.isClosingPosition = false;
    }
  }

  private async executePartialReadd(closedNotional: number, romNow: number): Promise<void> {
    this.isClosingPosition = true;
    try {
      const added = await this.orderExecutor.partialReadd(closedNotional);
      this.currActivePosition = added.position;
      if (this.currPositionTradeMargin != null && this.leverage > 0) {
        this.currPositionTradeMargin = new BigNumber(this.currPositionTradeMargin)
          .plus(new BigNumber(closedNotional).div(this.leverage))
          .toNumber();
      }
      const addFee = new BigNumber(closedNotional).times(CombBotInstance.DASHBOARD_FEE_RATE).toNumber();
      this.totalActualCalculatedProfit = new BigNumber(this.totalActualCalculatedProfit).minus(addFee).toNumber();
      this.applyEquityDelta(-addFee, "virtual_close");
      if (this.isFixedBankrollEnabled()) {
        this.applyFixedBankrollDelta(-addFee, "virtual_close");
      }
      this.partialReaddArmed = false;
      this.partialCycleClosedNotional = 0;
      this.currPartialReaddPrice = undefined;
      this.applyScaleInStopGuard();

      this.partialReaddCount++;
      const message =
        `🟢 Partial TP buy-back (${added.position.side.toUpperCase()}): ROM fell back to ${fmtSignedPct(romNow)} (≤ ${fmtPct(this.partialTpReaddRomPercent!)})\n` +
        `Bought back ${closedNotional.toFixed(2)} USDT notional at ${added.fillPrice}; the position is full size again\n` +
        `Rules still read the original entry ${this.positionEntryPrice(added.position)}\n` +
        `Entry fee: ${addFee.toFixed(4)} USDT`;
      this.queueMsgPriority(message);
      console.log(
        `[COMB] partial SR+ROC re-add symbol=${this.symbol} fill=${added.fillPrice} qty=${added.addedQty} notional=${closedNotional}`
      );
    } catch (error) {
      console.error(`[COMB] partial SR+ROC re-add failed symbol=${this.symbol}:`, error);
      this.queueMsgPriority(`Partial TP re-add failed for ${this.symbol}. It will try again.`);
    } finally {
      this.isClosingPosition = false;
    }
  }

  isScaleInEnabled(): boolean {
    return (
      this.scaleInMinUnrealizedPnlPercent != null &&
      Number.isFinite(this.scaleInMinUnrealizedPnlPercent) &&
      this.scaleInMinUnrealizedPnlPercent > 0 &&
      this.scaleInMarginPercent != null &&
      Number.isFinite(this.scaleInMarginPercent) &&
      this.scaleInMarginPercent > 0
    );
  }

  resetScaleInState(): void {
    this.scaleInDone = false;
    this.scaleInStopGuardActive = false;
    this.scaleInLiquidationPrice = undefined;
    this.scaleInEntryMargin = undefined;
    this.scaleInBracketWarned = false;
    this.scaleInFillPrice = undefined;
  }

  /**
   * Dashboard `_checkScaleIn`: once per position, on the closed 1m candle, when ROM from the original
   * entry (close slipped by the fill buffer) is above `scaleInMinUnrealizedPnlPercent`, add
   * `scaleInMarginPercent`% of the entry margin to the exchange position. Runs after the partial TP cycle.
   * Skipped when no leverage bracket allows the combined notional at this leverage.
   */
  async checkScaleInOnCandleClose(closedCandleOpenMs: number): Promise<void> {
    if (!this.isScaleInEnabled() || this.scaleInDone) return;
    if (this.justManuallyClosedBy || this.isClosingPosition || !this.currActivePosition) return;
    if (this.currentState !== this.waitForResolveState) return;
    if (this.currActivePosition.marginMode === "virtual") return;

    const position = this.currActivePosition;
    const entryPrice = this.positionEntryPrice(position);
    const entryMargin = this.scaleInEntryMargin;
    if (!(entryPrice > 0) || !(this.leverage > 0) || entryMargin == null || !(entryMargin > 0)) return;

    const closedCandle = this.currCandles.find((candle) => candle.openTime === closedCandleOpenMs);
    const closePx = closedCandle?.closePrice;
    if (!closedCandle || closePx == null || !Number.isFinite(closePx) || !(closePx > 0)) return;

    const side = position.side;
    const romNow = this.pnlPercentOfMargin(side, entryPrice, this.srRocSlipFill(side, closePx, true));
    if (romNow == null || !(romNow > this.scaleInMinUnrealizedPnlPercent!)) return;

    const addMargin = new BigNumber(entryMargin).times(this.scaleInMarginPercent!).div(100).toNumber();
    const addNotional = new BigNumber(addMargin).times(this.leverage).toNumber();
    if (!(addNotional > 0)) return;
    const currentMargin = this.currPositionTradeMargin ?? position.initialMargin;
    const totalNotional = new BigNumber(currentMargin).plus(addMargin).times(this.leverage).toNumber();
    const brackets = this.symbolInfo?.leverageBrackets ?? [];
    if (brackets.length && maintenanceMarginRateForNotional(brackets, totalNotional, this.leverage) == null) {
      if (!this.scaleInBracketWarned) {
        this.scaleInBracketWarned = true;
        this.queueMsg(
          `Scale-in skipped for ${this.symbol}: no leverage bracket allows ${totalNotional.toFixed(2)} USDT notional at X${this.leverage}.`
        );
      }
      return;
    }

    await this.executeScaleIn(addMargin, addNotional, romNow);
  }

  private async executeScaleIn(addMargin: number, addNotional: number, romNow: number): Promise<void> {
    // Once per position, also on failure: a retry after an order that did fill would add twice.
    this.scaleInDone = true;
    this.isClosingPosition = true;
    try {
      const added = await this.orderExecutor.partialReadd(addNotional, "scale-in");
      this.currActivePosition = added.position;
      if (this.currPositionTradeMargin != null) {
        this.currPositionTradeMargin = new BigNumber(this.currPositionTradeMargin).plus(addMargin).toNumber();
      }
      const addFee = new BigNumber(addNotional).times(CombBotInstance.DASHBOARD_FEE_RATE).toNumber();
      this.totalActualCalculatedProfit = new BigNumber(this.totalActualCalculatedProfit).minus(addFee).toNumber();
      this.applyEquityDelta(-addFee, "virtual_close");
      if (this.isFixedBankrollEnabled()) {
        this.applyFixedBankrollDelta(-addFee, "virtual_close");
      }
      this.applyScaleInStopGuard();

      this.scaleInFillPrice = added.fillPrice;
      const liq = this.scaleInLiquidationPrice;
      const message =
        `➕ Scale-in (${added.position.side.toUpperCase()}): a 1m close reached ROM ${fmtSignedPct(romNow)} (> ${fmtPct(this.scaleInMinUnrealizedPnlPercent!)})\n` +
        `Added ${addMargin.toFixed(2)} USDT margin (${fmtPct(this.scaleInMarginPercent!)} of the entry margin) at ${added.fillPrice}. Once per position.\n` +
        `Exchange now: size ${added.position.size} · avg ${added.position.avgPrice} · liq ${liq ?? "N/A"}\n` +
        `Rules (SL, TP, filters, trail cut) still read the original entry ${this.positionEntryPrice(added.position)}\n` +
        `Stop loss: ${this.currStopLossPrice ?? "none"}` +
        (this.scaleInStopGuardActive
          ? " (moved in front of the new liquidation, so a stop now loses more than before the add)"
          : " (unchanged)") +
        `\nEntry fee: ${addFee.toFixed(4)} USDT`;
      this.queueMsgPriority(message);
      console.log(
        `[COMB] scale-in symbol=${this.symbol} fill=${added.fillPrice} qty=${added.addedQty} margin=${addMargin} liq=${liq} sl=${this.currStopLossPrice} guard=${this.scaleInStopGuardActive}`
      );
    } catch (error) {
      console.error(`[COMB] scale-in failed symbol=${this.symbol}:`, error);
      this.queueMsgPriority(
        `⚠️ Scale-in failed for ${this.symbol}. It will not retry for this position. Check the exchange position size.`
      );
      await this.refreshScaleInLiquidationFromExchange();
    } finally {
      this.isClosingPosition = false;
    }
  }

  /** After a size change on a scaled-in position, read the exchange liquidation and move the guard. */
  private async refreshScaleInLiquidationFromExchange(): Promise<void> {
    try {
      const live = await ExchangeService.getPosition(this.symbol);
      if (live && this.currActivePosition && live.side === this.currActivePosition.side) {
        this.currActivePosition.liquidationPrice = live.liquidationPrice;
        this.currActivePosition.size = live.size;
        this.currActivePosition.avgPrice = live.avgPrice;
      }
    } catch (error) {
      console.warn(`[COMB] scale-in liquidation refresh failed symbol=${this.symbol}:`, error);
    }
    this.applyScaleInStopGuard();
  }

  /**
   * Isolated liquidation of the current position from brackets (fallback when the exchange gives none).
   * Same formula as the dashboard: margin − (maintenance margin − fee estimate), spread over the size.
   */
  private estimateLiquidationPrice(pos: IPosition): number | undefined {
    const margin = this.currPositionTradeMargin ?? pos.initialMargin;
    const size = Math.abs(pos.size);
    if (!(margin > 0) || !(size > 0) || !(this.leverage > 0)) return undefined;
    const notional = new BigNumber(margin).times(this.leverage);
    const brackets = this.symbolInfo?.leverageBrackets ?? [];
    const rate = brackets.length
      ? maintenanceMarginRateForNotional(brackets, notional.toNumber(), this.leverage)
      : this.symbolInfo?.maintenanceMarginRate;
    if (rate == null || !(rate > 0)) return undefined;
    const avgEntry = notional.div(size);
    const mm = notional.times(rate).minus(notional.times(CombBotInstance.DASHBOARD_FEE_RATE));
    const dist = new BigNumber(margin).minus(mm).div(size);
    const liq = pos.side === "long" ? avgEntry.minus(dist).toNumber() : avgEntry.plus(dist).toNumber();
    return liq > 0 ? this.quantizeToTick(liq, pos.side === "long" ? "down" : "up") : undefined;
  }

  /**
   * Dashboard `_guardStopLossInFrontOfLiquidation`: the add pulls the liquidation toward the entry,
   * often in front of the entry SL; the exchange would then liquidate (whole margin) before the SL.
   * The SL is the closer of the entry SL and a level one fill buffer (0.1%) in front of the liquidation,
   * and goes back to the entry SL when the liquidation moves away.
   */
  applyScaleInStopGuard(): void {
    const pos = this.currActivePosition;
    if (!this.scaleInDone || !pos) {
      this.scaleInStopGuardActive = false;
      return;
    }
    const side = pos.side;
    const exchangeLiq = pos.liquidationPrice;
    const liq =
      Number.isFinite(exchangeLiq) && exchangeLiq > 0 ? exchangeLiq : this.estimateLiquidationPrice(pos);
    this.scaleInLiquidationPrice = liq;
    const entrySl = this.isMarginStopLossEnabled()
      ? this.computeStopLossPrice(this.positionEntryPrice(pos), side)
      : undefined;
    if (liq == null || !(liq > 0)) {
      this.scaleInStopGuardActive = false;
      this.currStopLossPrice = entrySl;
      return;
    }
    const guard =
      side === "long"
        ? this.quantizeToTick(liq * (1 + ADVERSE_SLIPPAGE_FRAC), "up")
        : this.quantizeToTick(liq * (1 - ADVERSE_SLIPPAGE_FRAC), "down");
    const guardIsCloser = entrySl == null || (side === "long" ? entrySl < guard : entrySl > guard);
    this.scaleInStopGuardActive = guardIsCloser;
    this.currStopLossPrice = guardIsCloser ? guard : entrySl;
  }

  /** liveOnly: just the state of the open position (minute message). */
  formatScaleInStatus(liveOnly = false): string {
    if (!this.isScaleInEnabled()) return "Scale-in: off";
    const trigger = fmtPct(this.scaleInMinUnrealizedPnlPercent!);
    const add = fmtPct(this.scaleInMarginPercent!);
    const plan =
      `Scale-in: once per position, when a 1m close is at ROM > ${trigger} (from the original entry), ` +
      `add ${add} of the entry margin. SL, TP, filters and trail cut keep reading the original entry`;
    const pos = this.currActivePosition;
    if (!pos || pos.marginMode === "virtual" || this.justManuallyClosedBy) return liveOnly ? "" : plan;
    let live: string;
    if (!this.scaleInDone) {
      live = `Scale-in: waiting for ROM > ${trigger} (adds ${add} margin)`;
    } else {
      const guard = this.scaleInStopGuardActive
        ? ` · SL moved to ${this.currStopLossPrice} (in front of the liquidation)`
        : "";
      live =
        `Scale-in: done${this.scaleInFillPrice != null ? ` at ${this.scaleInFillPrice}` : ""}` +
        ` · liq ${this.scaleInLiquidationPrice ?? "N/A"}${guard}`;
    }
    return liveOnly ? live : `${plan}\n${live}`;
  }

  /** liveOnly: just the state of the open position (minute message). */
  formatPartialTakeProfitStatus(pricePrecision?: number, liveOnly = false): string {
    if (!this.isPartialTakeProfitEnabled()) return liveOnly ? "" : "Partial TP: off";
    const fd = pricePrecision ?? this.pricePrecision;
    const sr = fmtPct(this.partialTpSrRangePercent!);
    const roc = `${+(this.partialTpRocThreshold! * 100).toFixed(4)}%`;
    const amount = fmtPct(this.partialTpAmountPercent!);
    const readd = fmtPct(this.partialTpReaddRomPercent!);
    const plan =
      `Partial TP: when a 1m close has live S/R range ≥ ${sr} and ROC beyond ${roc} in the trade direction ` +
      `(position in profit), close ${amount} of the size; if ROM then falls back to ≤ ${readd}, buy it back ` +
      `(${this.partialTpRepeatCycle ? "repeats" : "once per position"})`;
    const pos = this.currActivePosition;
    if (!pos || pos.marginMode === "virtual" || this.justManuallyClosedBy) return liveOnly ? "" : plan;
    let live: string;
    if (this.partialReaddArmed) {
      const pricePart =
        this.currPartialReaddPrice != null ? ` (price ${formatEnUsNumber(this.currPartialReaddPrice, fd)})` : "";
      live = `Partial TP: ${amount} closed · buy-back armed at ROM ≤ ${readd}${pricePart}`;
    } else if (this.partialCycleDidPartial) {
      live = this.partialTpRepeatCycle
        ? `Partial TP: waiting for the next scale-out (${this.partialScaleOutCount} so far)`
        : `Partial TP: done for this position (${this.partialScaleOutCount} scale-out, ${this.partialReaddCount} buy-back)`;
    } else {
      live = `Partial TP: waiting (S/R range ≥ ${sr} and ROC beyond ${roc})`;
    }
    return liveOnly ? live : `${plan}\n${live}`;
  }

  /**
   * Replace trail-cut settings. A missing filter is disabled.
   * Clears the current cut progress so the new filters start clean. The entry breakout level stays.
   */
  applyTrailCutConfig(update: {
    mode: TrailCutMode;
    percent: number;
    stallMinutes?: number;
    minMfePercent?: number;
    /** Directional close ROC cap, as a fraction. */
    maxRocClose?: number;
  }): void {
    this.trailCutMode = update.mode;
    this.trailCutPercent = update.percent > 0 && update.percent < 100 ? update.percent : undefined;
    this.trailCutStallMinutes = update.stallMinutes;
    this.trailCutMinMfePercent = update.minMfePercent;
    this.trailCutMaxRocClose = update.maxRocClose;
    this.trailCutTightened = false;
    this.trailCutStallSinceMs = undefined;
    this.trailCutBestPrice = undefined;
    this.trailCutStop = undefined;
    this.trailCutArmedFromAdverse = false;
  }

  /** Turn trail cut off and drop any cut stop already armed. */
  disableTrailCut(): void {
    this.trailCutPercent = undefined;
    this.trailCutStallMinutes = undefined;
    this.trailCutMinMfePercent = undefined;
    this.trailCutMaxRocClose = undefined;
    this.trailCutTightened = false;
    this.trailCutStallSinceMs = undefined;
    this.trailCutBestPrice = undefined;
    this.trailCutStop = undefined;
    this.trailCutArmedFromAdverse = false;
  }

  /**
   * Set bad-entry ROC max (too strong). Inputs are percents (e.g. 0.6 = 0.6%), stored as fractions.
   * 0 or invalid disables that side's max.
   */
  applyBadEntryRocFilter(longPct: number, shortPct: number): void {
    const filter = ensureWorkingFilter(this.badEntryFilters);
    filter.longHighThreshold = Number.isFinite(longPct) && longPct > 0 ? longPct / 100 : undefined;
    filter.shortLowThreshold = Number.isFinite(shortPct) && shortPct > 0 ? shortPct / 100 : undefined;
    this.badEntryFilters = pruneEmptyFilters(this.badEntryFilters);
    this.syncBadEntryLegacyFields();
  }

  /**
   * Set bad-entry ROC min (too weak). Inputs are percents (e.g. 0.3 = 0.3%), stored as fractions.
   * Match when rocHigh < min (long) or |rocLow| < min (short). 0 or invalid disables that side's min.
   */
  applyBadEntryRocMinFilter(longPct: number, shortPct: number): void {
    const filter = ensureWorkingFilter(this.badEntryFilters);
    filter.longHighMinThreshold = Number.isFinite(longPct) && longPct > 0 ? longPct / 100 : undefined;
    filter.shortLowMinThreshold = Number.isFinite(shortPct) && shortPct > 0 ? shortPct / 100 : undefined;
    this.badEntryFilters = pruneEmptyFilters(this.badEntryFilters);
    this.syncBadEntryLegacyFields();
  }

  applyBadEntrySrRangeFilter(minSRPct: number | undefined, maxSRPct: number | undefined): void {
    const filter = ensureWorkingFilter(this.badEntryFilters);
    filter.minSRPct = minSRPct != null && Number.isFinite(minSRPct) ? minSRPct : undefined;
    filter.maxSRPct = maxSRPct != null && Number.isFinite(maxSRPct) ? maxSRPct : undefined;
    this.badEntryFilters = pruneEmptyFilters(this.badEntryFilters);
    this.syncBadEntryLegacyFields();
  }

  /**
   * Min candle-close uPnL (% of margin) required before a bad-entry close.
   * Undefined, or a non-finite value, turns the filter off. 0 and negatives stay as thresholds.
   */
  applyBadEntryMinUnrealizedPnlPercent(percent: number | undefined): void {
    for (const filter of this.badEntryFilters) {
      if (filter.action !== "virtual_close") continue;
      if (percent == null || !Number.isFinite(percent)) {
        delete filter.minUnrealizedPnlPercent;
      } else {
        filter.minUnrealizedPnlPercent = percent;
      }
    }
    this.syncBadEntryLegacyFields();
  }

  applyBadEntryMfePullbackPercent(percent: number | undefined): void {
    for (const filter of this.badEntryFilters) {
      if (filter.action !== "virtual_close") continue;
      if (percent == null || !Number.isFinite(percent)) {
        delete filter.mfePullbackPercent;
      } else {
        filter.mfePullbackPercent = Math.min(100, Math.max(0, percent));
      }
    }
    this.syncBadEntryLegacyFields();
  }

  applyBadEntryRequireConsolidation(required: boolean): void {
    for (const filter of this.badEntryFilters) {
      if (filter.action !== "virtual_close") continue;
      filter.requireConsolidation = required;
    }
    this.syncBadEntryLegacyFields();
  }

  applyBadEntryAction(action: CombBadEntryFilterAction): void {
    for (const filter of this.badEntryFilters) {
      filter.action = action;
    }
    this.syncBadEntryLegacyFields();
  }

  /** Refresh trailing stop levels (if in wait-for-resolve) and send the price chart to the instance channel. */
  async refreshChartAndTrailingLevels(): Promise<void> {
    if (this.currentState === this.waitForResolveState && this.currActivePosition) {
      await this.waitForResolveState.refreshTrailingStopLevels();
    }
    await this.combCandleWatcher.refreshChart();
  }

  /** Multiplier steering the natural trail right now (temp lock from prevent_reopt_close, else live). */
  getEffectiveTrailMultiplier(): number {
    return this.temporaryTrailMultiplier ?? this.trailingStopMultiplier;
  }

  formatVirtualTrailStatus(): string | null {
    if (this.virtualTrailMultiplier == null) return null;
    const stop = this.virtualTrailStop;
    const price = stop != null ? formatEnUsNumber(stop.bufferedLevel, this.pricePrecision) : "pending";
    const expected = stop != null ? this.formatExpectedPnl(stop.bufferedLevel) : "";
    const mode = this.virtualTrailDynamic ? "dynamic" : "static";
    return `Virtual trail (x${this.virtualTrailMultiplier}, ${mode}): ${price}${expected}`;
  }

  /**
   * /virt_tm: set a virtual trail multiplier below the current one. 0 removes it.
   * Static (default): the stop is placed once now and does not follow price. dynamic=true: it trails.
   * A cross of the virtual stop closes the exchange position virtually (state stays preserved
   * until the natural trail is hit). Returns the message also sent to the instance channel.
   */
  async applyVirtualTrailFromTelegram(value: number, dynamic = false): Promise<{ ok: boolean; msg: string }> {
    const reply = (ok: boolean, msg: string) => {
      this.queueMsg(msg);
      return { ok, msg };
    };

    if (!Number.isFinite(value) || value < 0) return reply(false, "Virtual trail multiplier must be a non-negative number.");

    if (value === 0) {
      if (this.virtualTrailMultiplier == null) return reply(false, `No virtual trail multiplier set for ${this.symbol}.`);
      this.virtualTrailMultiplier = undefined;
      this.virtualTrailDynamic = false;
      this.virtualTrailDynamic = false;
      this.virtualTrailStop = undefined;
      await this.combCandleWatcher.refreshChart();
      return reply(true, `Virtual trail multiplier removed for ${this.symbol}.`);
    }

    if (!this.currActivePosition || this.currentState !== this.waitForResolveState) {
      return reply(false, `No open position for ${this.symbol}. /virt_tm ignored.`);
    }
    if (this.justManuallyClosedBy) {
      return reply(false, `Cannot set /virt_tm for ${this.symbol}: position already closed via ${this.justManuallyClosedBy}. Not doing anything.`);
    }
    if (this.isClosingPosition) {
      return reply(false, `Cannot set /virt_tm for ${this.symbol}: a close is already in progress.`);
    }

    const currMult = this.getEffectiveTrailMultiplier();
    if (!(value < currMult)) {
      return reply(false, `Cannot set /virt_tm for ${this.symbol}: ${value} must be lower than the current trail multiplier (${currMult}).`);
    }

    const prevMult = this.virtualTrailMultiplier;
    const prevDynamic = this.virtualTrailDynamic;
    const prevStop = this.virtualTrailStop;
    this.virtualTrailMultiplier = value;
    this.virtualTrailDynamic = dynamic;
    // Drop the old stop so a static one is placed fresh from the current trail.
    this.virtualTrailStop = undefined;
    await this.waitForResolveState.refreshTrailingStopLevels();

    const position = this.currActivePosition;
    const stop = this.virtualTrailStop as CombBotInstance["virtualTrailStop"];
    if (position && stop && stop.side === position.side) {
      const ltp = await getLtpOrMarkPrice(this.symbol);
      const alreadyCrossed = position.side === "long" ? ltp <= stop.bufferedLevel : ltp >= stop.bufferedLevel;
      if (alreadyCrossed) {
        this.virtualTrailMultiplier = prevMult;
        this.virtualTrailDynamic = prevDynamic;
        this.virtualTrailStop = prevStop;
        await this.waitForResolveState.refreshTrailingStopLevels();
        const fd = this.pricePrecision;
        return reply(
          false,
          `Cannot set /virt_tm ${value}${dynamic ? " dynamic" : ""} for ${this.symbol}: LTP (${formatEnUsNumber(ltp, fd)}) is already past the virtual stop (${formatEnUsNumber(stop.bufferedLevel, fd)}). Not doing anything.`
        );
      }
    }

    await this.combCandleWatcher.refreshChart();
    const status = this.formatVirtualTrailStatus() ?? "";
    return reply(
      true,
      `Virtual trail multiplier set to ${value} (${dynamic ? "dynamic" : "static"}) for ${this.symbol} (current trail multiplier ${currMult}).\n${status}\n` +
      (dynamic ? `It follows price like the trailing stop.\n` : `It stays at this price and does not follow price. Use /virt_tm ${value} dynamic to make it trail.\n`) +
      `Crossing it closes the position virtually. The trailing stop keeps running and clears the state. Removed when the position closes.`
    );
  }

  async fetchClosedPositionSnapshot(positionId: number, maxRetries = 5): Promise<IPosition | undefined> {
    return this.orderExecutor.fetchClosedPositionSnapshot(positionId, maxRetries);
  }

  updateLastTradeMetrics(metrics: { closedPositionId?: number; grossPnl?: number; feeEstimate?: number; netPnl?: number }): void {
    if (metrics.closedPositionId !== undefined) this.lastClosedPositionId = metrics.closedPositionId;
    if (metrics.grossPnl !== undefined) this.lastGrossPnl = metrics.grossPnl;
    if (metrics.feeEstimate !== undefined) this.lastFeeEstimate = metrics.feeEstimate;
    if (metrics.netPnl !== undefined) this.lastNetPnl = metrics.netPnl;
  }

  getLastTradeMetrics(): { closedPositionId?: number; grossPnl?: number; feeEstimate?: number; netPnl?: number } {
    return {
      closedPositionId: this.lastClosedPositionId,
      grossPnl: this.lastGrossPnl,
      feeEstimate: this.lastFeeEstimate,
      netPnl: this.lastNetPnl ?? this.lastBalanceDelta,
    };
  }

  trackCloseOrderId(clientOrderId: string): void {
    if (clientOrderId) this.botCloseOrderIds.add(clientOrderId);
  }

  untrackCloseOrderId(clientOrderId: string): void {
    this.botCloseOrderIds.delete(clientOrderId);
  }

  isBotGeneratedCloseOrder(clientOrderId?: string | null): boolean {
    return !!clientOrderId && this.botCloseOrderIds.has(clientOrderId);
  }

  startOptimizationLoop(): void {
    this.optimizationLoop.start();
  }

  /**
   * Stop only this instance (symbol). This does not exit the overall process.
   * Idempotent: repeated calls do nothing after the first stop.
   */
  stopInstance(reason: string, isCommandPause = false): void {
    if (this.isStopped) return;
    this.isStopped = true;
    this.pauseRequested = isCommandPause;
    this.isPausedByCommand = isCommandPause;
    this.stopReason = reason;
    this.stopAtMs = Date.now();
    this.optimizationLoop.stop();
    this.combCandleWatcher.stop();
  }

  /** Request a graceful pause. Active/opening positions remain managed until safe to stop. */
  requestCommandPause(): "paused" | "pending" {
    this.pauseRequested = true;
    if (this.completeCommandPauseIfSafe()) return "paused";
    return "pending";
  }

  /** Complete a requested pause only when there is no live or in-flight entry. */
  completeCommandPauseIfSafe(): boolean {
    if (this.removeRequested || this.isStopped || !this.pauseRequested || this.currActivePosition || this.isOpeningPosition) return false;
    this.stopInstance("Paused via /pause_symbol", true);
    return this.isPausedByCommand;
  }

  /** Request a graceful remove. Active/opening positions remain managed until safe to unregister. */
  requestCommandRemove(): "ready" | "pending" {
    this.removeRequested = true;
    if (this.completeCommandRemoveIfSafe()) return "ready";
    return "pending";
  }

  /** Complete a requested remove only when there is no live or in-flight entry. */
  completeCommandRemoveIfSafe(): boolean {
    if (!this.removeRequested || this.currActivePosition || this.isOpeningPosition) return false;
    if (!this.isStopped) this.stopInstance("Removed via /remove_symbol");
    return true;
  }

  /** Resume a completed pause, or cancel a pause that is still pending. */
  resumeCommandPause(): "resuming" | "cancelled_pending" | "not_paused" {
    if (this.removeRequested) return "not_paused";
    if (this.pauseRequested && !this.isPausedByCommand) {
      this.pauseRequested = false;
      return "cancelled_pending";
    }
    if (!this.isStopped || !this.isPausedByCommand) return "not_paused";

    this.pauseRequested = false;
    this.isPausedByCommand = false;
    this.isStopped = false;
    this.stopReason = undefined;
    this.stopAtMs = undefined;
    this.stateBus.emit(EEventBusEventType.StateChange, this.startingState);
    return "resuming";
  }

  /** Drop exchange/runtime listeners after this instance is unregistered. */
  disposeRuntimeResources(): void {
    this.optimizationLoop.stop();
    this.combCandleWatcher.stop();
    this.orderWatcher.dispose();
    this.stateBus.removeAllListeners();
    this.onInstanceEvent = undefined;
    this.onGeneralInfoMessage = undefined;
  }

  /**
   * Price the close was intended to hit. Trailing uses the buffered trail;
   * margin SL / hard TP use those trigger prices; other natural closes fall back to LTP.
   */
  getCloseSlippageTriggerPrice(exitReason: CombClosedExitReason, fallbackPrice?: number): number | null {
    if (exitReason === "liquidation_exit") return null;
    let level: number | undefined;
    if (exitReason === "atr_trailing") {
      level = this.trailingStopTargets?.bufferedLevel;
    }
    if (exitReason === "trail_cut") level = this.trailCutStop?.bufferedLevel;
    else if (exitReason === "virtual_trail") level = this.virtualTrailStop?.bufferedLevel;
    else if (exitReason === "margin_stop_loss") level = this.currStopLossPrice;
    else if (exitReason === "hard_take_profit") level = this.currTakeProfitPrice;
    const candidate = level ?? fallbackPrice;
    return candidate != null && Number.isFinite(candidate) ? candidate : null;
  }

  recordCloseSlippage(
    side: TPositionSide,
    closedPrice: number,
    triggerPrice: number | null,
  ): { icon: string; slippage: number } {
    if (triggerPrice == null || !Number.isFinite(triggerPrice) || !Number.isFinite(closedPrice)) {
      this.queueMsg("⚠️ Warning: Cannot calculate slippage - close trigger price not available");
      return { icon: "🟩", slippage: 0 };
    }
    const slippage = closeSlippagePriceDiff(side, closedPrice, triggerPrice);
    const icon = slippage <= 0 ? "🟩" : "🟥";
    if (icon === "🟥") {
      this.slippageAccumulation += Math.abs(slippage);
    } else {
      this.slippageAccumulation -= Math.abs(slippage);
    }
    return { icon, slippage };
  }

  async finalizeClosedPosition(
    closedPosition: IPosition,
    _options?: {
      activePosition?: IPosition;
      triggerTimestamp?: number;
      fillTimestamp?: number;
      /** LTP (or other fallback) at close-decision time; level-based exits ignore this. */
      triggerPrice?: number;
      isLiquidation?: boolean;
      /** Override; default is track unless liquidation. */
      shouldTrackSlippage?: boolean;
      exitReason?: CombClosedExitReason;
      /** When true, does not emit a state transition event. Caller must handle state transition explicitly. */
      suppressStateChange?: boolean;
    }
  ): Promise<void> {
    if (this.isFinalizingPosition) {
      const msg = `⚠️ [${this.symbol}] Close skipped (${_options?.exitReason ?? "signal_change"}): another close path is already finalizing this position — narrow time gap between two simultaneous triggers.`;
      console.log(`[COMB] finalizeClosedPosition skipped: already in progress for ${this.symbol} positionId=${closedPosition.id} exitReason=${_options?.exitReason ?? "signal_change"}`);
      this.queueMsg(msg);
      return;
    }
    if (!this.currActivePosition) {
      const msg = `⚠️ [${this.symbol}] Close skipped (${_options?.exitReason ?? "signal_change"}): position already finalized by another trigger — narrow time gap between two simultaneous closes.`;
      console.log(`[COMB] finalizeClosedPosition skipped: no active position for ${this.symbol} positionId=${closedPosition.id} exitReason=${_options?.exitReason ?? "signal_change"}`);
      this.queueMsg(msg);
      return;
    }
    this.isFinalizingPosition = true;

    try {
      const exitReason = _options?.exitReason ?? "signal_change";
      const exitReasonDisplay = formatExitReasonDisplay(exitReason);

      const closedVia = this.justManuallyClosedBy;
      if (closedVia) {
        console.log(
          `[COMB] finalizeClosedPosition: position ${closedPosition.id} already recorded (via ${closedVia}). Skipping duplicate PnL/slippage/history.`
        );
        this.onGeneralInfoMessage?.(
          `has cleared its position due to ${exitReasonDisplay}. The instance can enter a new position again.`
        );
      }
      const activePosition = _options?.activePosition ?? this.currActivePosition;
      const positionSide = activePosition?.side ?? closedPosition.side;
      const entryFill = this.entryWsPrice;
      const fillTimestamp =
        _options?.fillTimestamp ??
        this.resolveWsPrice?.time?.getTime() ??
        closedPosition.updateTime ??
        Date.now();
      this.lastExitTime = fillTimestamp;
      const resolvedAtMs = Math.max(fillTimestamp, Date.now());
      this.nextEntryAllowedAtMs = (Math.floor(resolvedAtMs / 60_000) + 1) * 60_000;
      const triggerTimestamp = _options?.triggerTimestamp ?? fillTimestamp;
      const shouldTrackSlippage = _options?.shouldTrackSlippage ?? !_options?.isLiquidation;
      const realizedPnl = typeof closedPosition.realizedPnl === "number" ? closedPosition.realizedPnl : (closedPosition as any).realizedPnl ?? 0;

      const fillPrice = this.resolveWsPrice?.price;
      const closedPrice =
        typeof fillPrice === "number" && Number.isFinite(fillPrice) && fillPrice > 0
          ? fillPrice
          : typeof closedPosition.closePrice === "number"
            ? closedPosition.closePrice
            : closedPosition.avgPrice;
      const timeDiffMs = fillTimestamp - triggerTimestamp;

      if (closedVia) {
        const skippedOpen = closedVia === "minority_prevention" || closedVia === "skip_virtual_open";
        const virtualPnl = this.virtualCloseNetPnl ?? (skippedOpen ? 0 : this.lastNetPnl ?? 0);
        const naturalMark = this.getCloseSlippageTriggerPrice(exitReason, _options?.triggerPrice) ?? closedPrice;
        const naturalGross =
          activePosition != null && Number.isFinite(naturalMark) && naturalMark > 0
            ? calc_UnrealizedPnl(activePosition, naturalMark)
            : null;
        const fees =
          this.virtualCloseNetPnl != null && this.lastFeeEstimate != null ? this.lastFeeEstimate : 0;
        const naturalPnl =
          naturalGross != null && Number.isFinite(naturalGross) ? naturalGross - fees : null;
        const deltaLines =
          naturalPnl != null
            ? `\n${pnlSignIcon(virtualPnl)} Booked (closed earlier): ${virtualPnl.toFixed(4)} USDT` +
              `\n${pnlSignIcon(naturalPnl)} If held to ${exitReasonDisplay} @ ${naturalMark}: ${naturalPnl.toFixed(4)} USDT` +
              `\n${pnlSignIcon(virtualPnl - naturalPnl)} Early close gained: ${(virtualPnl - naturalPnl).toFixed(4)} USDT`
            : "";
        if (naturalPnl != null) {
          console.log(
            `[COMB] finalizeClosedPosition virtual vs natural symbol=${this.symbol} positionId=${closedPosition.id} virtualPnl=${virtualPnl.toFixed(4)} naturalPnl=${naturalPnl.toFixed(4)} delta=${(virtualPnl - naturalPnl).toFixed(4)} naturalMark=${naturalMark}`
          );
        }
        this.queueMsg(
          `🔁 ${this.symbol}: breakout tracking ended by ${exitReasonDisplay}. The bot can enter again.\n` +
            `The exchange position was already closed earlier (${exitReasonText(closedVia === "close_pos" ? "close_command" : closedVia)}); its PnL is already booked.` +
            (deltaLines ? `\nCompared with holding until now:${deltaLines}` : "")
        );
      }

      let slippage = 0;
      let icon = "🟩";
      if (!this.justManuallyClosedBy && shouldTrackSlippage) {
        const triggerPrice = this.getCloseSlippageTriggerPrice(exitReason, _options?.triggerPrice);
        const recorded = this.recordCloseSlippage(positionSide, closedPrice, triggerPrice);
        slippage = recorded.slippage;
        icon = recorded.icon;
        this.numberOfTrades++;
      }

      const hadVirtualClose = !!this.justManuallyClosedBy;

      if (!hadVirtualClose) {
        await this.combUtils.handlePnL(
          realizedPnl,
          _options?.isLiquidation ?? false,
          shouldTrackSlippage ? icon : undefined,
          shouldTrackSlippage ? slippage : undefined,
          shouldTrackSlippage ? timeDiffMs : undefined,
          closedPosition.id,
          exitReason,
        );
        this.notifyInstanceEvent({
          type: "position_closed",
          closedPosition,
          exitReason,
          realizedPnl,
          netPnl: this.lastNetPnl ?? realizedPnl,
          symbol: this.symbol,
        });
        console.log(
          `[COMB] finalizeClosedPosition symbol=${this.symbol} positionId=${closedPosition.id} exitReason=${exitReason} realizedPnl=${realizedPnl.toFixed(4)} totalCalculatedProfit=${this.totalActualCalculatedProfit.toFixed(4)}`
        );
        this.pnlHistory.push({
          timestamp: new Date().toISOString(),
          timestampMs: Date.now(),
          side: positionSide as "long" | "short",
          totalPnL: this.totalActualCalculatedProfit,
          entryTimestamp: entryFill?.time ? entryFill.time.toISOString() : null,
          entryTimestampMs: entryFill?.time ? entryFill.time.getTime() : null,
          entryFillPrice: entryFill?.price ?? (Number.isFinite(activePosition?.avgPrice) ? activePosition!.avgPrice : null),
          exitTimestamp: new Date(fillTimestamp).toISOString(),
          exitTimestampMs: fillTimestamp,
          exitFillPrice: closedPrice,
          tradePnL: this.lastNetPnl ?? realizedPnl,
          exitReason,
        });
      }

      if (this.isEquitySizingEnabled()) {
        if (hadVirtualClose && this.virtualCloseNetPnl != null) {
          this.applyEquityDelta(this.virtualCloseNetPnl, "virtual_close");
        } else if (!hadVirtualClose) {
          this.applyEquityDelta(this.lastNetPnl ?? 0, "natural_close");
        }
      } else if (this.isFixedBankrollEnabled() && !this.fixedBankrollPnLBooked) {
        this.applyFixedBankrollDelta(this.lastNetPnl ?? 0, "natural_close");
      }
      this.fixedBankrollPnLBooked = false;
      this.currPositionTradeMargin = undefined;

      this.currActivePosition = undefined;
      this.entryCandleOpenMs = 0;
      this.entryWsPrice = undefined;
      this.resolveWsPrice = undefined;
      this.justManuallyClosedBy = undefined;
      this.virtualCloseNetPnl = undefined;
      this.temporaryTrailMultiplier = undefined;
      this.virtualTrailMultiplier = undefined;
      this.virtualTrailDynamic = false;
      this.virtualTrailStop = undefined;
      this.isPnlRecorded = false;
      this.currStopLossPrice = undefined;
      this.currTakeProfitPrice = undefined;
      this.resetPartialCycleState();
      this.resetBadEntryTracking();

      if (this.stopIfFixedBankrollBelowMargin()) {
        return;
      }
      if (!_options?.suppressStateChange) {
        this.stateBus.emit(EEventBusEventType.StateChange);
      }
    } finally {
      this.isFinalizingPosition = false;
    }
  }

  async activateDummyPosition(args: {
    requestedSide: TPositionSide;
    price: number;
    trigger: number | null;
    /** Wall-clock ms when price crossed the trigger, before the entry guard await. */
    triggerTs?: number;
    activePositionsText?: string;
    blockedReason?: string;
    /** Why the exchange stay flat. Default minority prevention. */
    closedBy?: Extract<JustManuallyClosedBy, "minority_prevention" | "skip_virtual_open">;
  }): Promise<void> {
    if (this.currActivePosition) return;

    this.syncTradeMarginFromEquity();
    const {
      requestedSide,
      price,
      trigger,
      triggerTs,
      activePositionsText,
      blockedReason,
      closedBy = "minority_prevention",
    } = args;
    const now = new Date();
    const entryMs = triggerTs ?? now.getTime();
    this.entryCandleOpenMs = Math.floor(entryMs / 60_000) * 60_000;
    const entryAvgPrice = adverseSlippageEntryAvgPrice(requestedSide, price, this.pricePrecision);
    const simulatedNotional = new BigNumber(this.margin).times(this.leverage);
    const simulatedSize =
      entryAvgPrice > 0
        ? simulatedNotional.div(entryAvgPrice).decimalPlaces(this.symbolInfo?.basePrecision ?? 8, BigNumber.ROUND_DOWN).toNumber()
        : 0;
    const simulatedInitialMargin = this.margin;
    const maintenanceMarginRate = this.symbolInfo?.maintenanceMarginRate ?? 0;
    const simulatedMaintenanceMargin = new BigNumber(simulatedNotional).times(maintenanceMarginRate).toNumber();
    const simulatedLiquidationPrice =
      this.leverage > 1 && entryAvgPrice > 0
        ? calcLiquidationPrice(requestedSide, entryAvgPrice, this.leverage)
        : 0;

    const virtualPosition: IPosition = {
      id: -now.getTime(),
      symbol: this.symbol,
      size: simulatedSize,
      side: requestedSide,
      notional: simulatedNotional.toNumber(),
      leverage: this.leverage,
      unrealizedPnl: 0,
      realizedPnl: 0,
      avgPrice: entryAvgPrice,
      liquidationPrice: simulatedLiquidationPrice,
      maintenanceMargin: simulatedMaintenanceMargin,
      initialMargin: simulatedInitialMargin,
      marginMode: "virtual",
      createTime: now.getTime(),
      updateTime: now.getTime(),
    };

    this.currActivePosition = virtualPosition;
    this.lockCurrPositionTradeMargin();
    this.justManuallyClosedBy = closedBy;

    this.isClosingPosition = false;
    this.isFinalizingPosition = false;
    this.isPnlRecorded = false;
    this.nextEntryAllowedAtMs = undefined;
    this.resetTrailingStopTracking();
    this.beginTrailCut(trigger);
    this.beginPartialCycle(entryAvgPrice);
    this.resetBadEntryTracking();
    this.virtualTrailMultiplier = undefined;
    this.virtualTrailDynamic = false;
    this.lastEntryTime = entryMs;
    this.numberOfTrades++;

    this.lastCloseClientOrderId = undefined;
    this.lastClosedPositionId = undefined;
    this.lastOpenClientOrderId = undefined;

    await this.combUtils.handlePnL(
      0,
      false,
      undefined,
      undefined,
      undefined,
      -now.getTime(),
    );

    const entryFill = this.entryWsPrice;
    this.pnlHistory.push({
      timestamp: new Date().toISOString(),
      timestampMs: Date.now(),
      side: requestedSide,
      totalPnL: this.totalActualCalculatedProfit,
      entryTimestamp: entryFill?.time ? entryFill.time.toISOString() : null,
      entryTimestampMs: entryFill?.time ? entryFill.time.getTime() : null,
      entryFillPrice: 0,
      exitTimestamp: new Date().toISOString(),
      exitTimestampMs: now.getTime(),
      exitFillPrice: 0,
      tradePnL: 0,
      exitReason: closedBy === "skip_virtual_open" ? "skip_virtual_open" : "minority_prevention",
    });

    const instanceLabel = `${this.symbol}`;
    const skipIdx = matchingFilterIndices(this.badEntryFilters, this.lastSignalResult, requestedSide).filter(
      (i) => this.badEntryFilters[i].action === "skip_virtual_open",
    );
    const message =
      closedBy === "skip_virtual_open"
        ? `⏭️ ${this.symbol} ${requestedSide.toUpperCase()} breakout skipped by entry filter ${fmtFilterRefs(skipIdx) || "?"}: no exchange order\n` +
          skipIdx.map((i) => describeFilter(this.badEntryFilters[i], i)).join("\n") + "\n" +
          `${describeEntryValues(this.lastSignalResult, requestedSide)}\n` +
          `Trigger: ${trigger ?? "N/A"} · price ${price} · simulated entry ${entryAvgPrice} (0.1% slippage)\n` +
          `Virtual position ID: ${virtualPosition.id}\n` +
          `The bot follows this breakout virtually until the normal trailing stop is hit ` +
          `(or a reoptimization closes it when prevent close on reopt is OFF). No new entry before that.`
        : `🛡️ Minority prevention blocked entry and simulated an opened ${requestedSide.toUpperCase()} virtual position\n` +
          `No exchange order was placed.\n` +
          `Instance: ${instanceLabel}\n` +
          `Symbol: ${this.symbol}\n` +
          `Requested side: ${requestedSide.toUpperCase()}\n` +
          `Virtual position ID: ${virtualPosition.id}\n` +
          `Reference price: ${price}\n` +
          `Simulated avg entry (0.1% adverse slippage): ${entryAvgPrice}\n` +
          `Trigger: ${trigger ?? "N/A"}\n` +
          `${activePositionsText ? `Active comb positions: ${activePositionsText}\n` : ""}` +
          `${blockedReason ? `Reason: ${blockedReason}\n` : ""}` +
          `State will clear only on trailing stop or re-optimization.`;
    this.queueMsg(message);
    this.combinationBot.queueGeneralMessage(`[COMB] ${this.symbol} ${message}`);
  }

  /**
   * Live execution of a backtest virtual exit. Closes the real exchange position.
   * Bitbot follows the virtual book. Natural PnL in the backtest is only the counterfactual.
   */
  async virtualClosePosition(exitReason: CombClosedExitReason, fallbackTriggerPrice?: number): Promise<void> {
    if (this.justManuallyClosedBy) {
      this.queueMsg(`Cannot virtually close position for ${this.symbol}: a position was already closed via ${this.justManuallyClosedBy}. Not doing anything..`);
      return;
    }

    if (this.isClosingPosition) {
      return;
    }

    const activePosition = this.currActivePosition;
    if (!activePosition) {
      this.queueMsgPriority(`No active position for ${this.symbol}. State unchanged.`);
      return;
    }

    const trackSlippage = exitReason === "margin_stop_loss" || exitReason === "hard_take_profit" || exitReason === "trail_cut" || exitReason === "virtual_trail";
    const triggerTs = Date.now();
    const triggerPrice = trackSlippage
      ? this.getCloseSlippageTriggerPrice(exitReason, fallbackTriggerPrice)
      : null;

    this.isClosingPosition = true;
    try {
      this.queueMsgPriority(`Closing the ${this.symbol} position (${exitReasonText(exitReason)})...`);
      const closedPosition = await this.orderExecutor.triggerCloseSignal(activePosition);
      this.justManuallyClosedBy = justManuallyClosedByFromVirtualExitReason(exitReason);

      let icon: string | undefined;
      let slippage: number | undefined;
      let timeDiffMs: number | undefined;
      if (trackSlippage) {
        const fillPrice = this.resolveWsPrice?.price;
        const closedPrice =
          typeof fillPrice === "number" && Number.isFinite(fillPrice) && fillPrice > 0
            ? fillPrice
            : typeof closedPosition.closePrice === "number"
              ? closedPosition.closePrice
              : closedPosition.avgPrice;
        const fillTimestamp = this.resolveWsPrice?.time?.getTime() ?? closedPosition.updateTime ?? Date.now();
        const recorded = this.recordCloseSlippage(activePosition.side, closedPrice, triggerPrice);
        icon = recorded.icon;
        slippage = recorded.slippage;
        timeDiffMs = fillTimestamp - triggerTs;
      }

      const netPnl = await this.combUtils.handlePnL(
        typeof closedPosition.realizedPnl === "number" ? closedPosition.realizedPnl : 0,
        false,
        icon,
        slippage,
        timeDiffMs,
        closedPosition.id,
        exitReason,
      );
      this.virtualCloseNetPnl = netPnl;
      if (this.isFixedBankrollEnabled()) {
        this.applyFixedBankrollDelta(netPnl, "virtual_close");
        this.fixedBankrollPnLBooked = true;
      }

      this.notifyInstanceEvent({
        type: "position_closed",
        closedPosition,
        exitReason,
        realizedPnl: closedPosition.realizedPnl,
        netPnl: netPnl,
        symbol: this.symbol,
      });
      const entryFill = this.entryWsPrice;
      this.pnlHistory.push({
        timestamp: new Date().toISOString(),
        timestampMs: Date.now(),
        side: closedPosition.side,
        totalPnL: this.totalActualCalculatedProfit,
        entryTimestamp: entryFill?.time ? entryFill.time.toISOString() : null,
        entryTimestampMs: entryFill?.time ? entryFill.time.getTime() : null,
        entryFillPrice: entryFill?.price ?? (Number.isFinite(activePosition.avgPrice) ? activePosition.avgPrice : null),
        exitTimestamp: new Date(closedPosition.updateTime).toISOString(),
        exitTimestampMs: closedPosition.updateTime,
        exitFillPrice: this.resolveWsPrice?.price
          ?? (typeof closedPosition.closePrice === "number" ? closedPosition.closePrice : closedPosition.avgPrice),
        tradePnL: netPnl,
        exitReason,
      });

      this.queueMsgPriority(
        `✅ ${this.symbol}: exchange position closed by ${exitReasonText(exitReason)}.\n${VIRTUAL_CLOSE_STATE_NOTE}`
      );
    } finally {
      this.isClosingPosition = false;
    }
  }
}

export default CombBotInstance;
