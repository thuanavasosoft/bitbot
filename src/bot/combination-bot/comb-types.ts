import { ICandleInfo, IPosition } from "@/services/exchange-service/exchange-type";

/** Minimal candles interface to avoid circular deps (comb-utils uses this). */
export interface ICombCandles {
  ensurePopulated(): Promise<void>;
  getCandles(startDate: Date, endDate: Date): Promise<ICandleInfo[]>;
}

/** State interface for combination-bot instance (one symbol). */
export interface CombState {
  onEnter: () => Promise<void>;
  onExit: () => Promise<void>;
}

export type CombSide = "long" | "short";

export type CombBadEntryFilterAction = "virtual_close" | "skip_virtual_open";

export type CombBadEntryFilter = {
  kind?: "roc" | "sr_range" | "combined";
  action: CombBadEntryFilterAction;
  longHighThreshold?: number;
  longHighMinThreshold?: number;
  shortLowThreshold?: number;
  shortLowMinThreshold?: number;
  /** true: ROC matches only inside min ≤ ROC < max. Omit/false: ROC below min OR above max. */
  rocBetween?: boolean;
  minSRPct?: number;
  maxSRPct?: number;
  /** Entry stdDev band (% of mean close, last atr_len closes): matches min ≤ stdDev < max. */
  stdDevMinPercent?: number;
  stdDevMaxPercent?: number;
  minUnrealizedPnlPercent?: number;
  requireConsolidation?: boolean;
  mfePullbackPercent?: number;
};

/** How next-entry margin is sized. Distinct from exchange `IPosition.marginMode`. */
export type CombTradeMarginMode = "percent_balance" | "fixed";

export type CombBacktestRunSummary = {
  symbol: string;
  interval: "1m";
  requestedStartTime: string;
  requestedEndTime: string;
  actualStartTime: string;
  actualEndTime: string;
  candleCount: number;
  duration: string;
  margin: number;
  leverage: number;
  tickSize: number;
  pricePrecision: number;
  numberOfTrades: number;
  liquidationCount: number;
  feeRate: number;
  totalFeesPaid: number;
  totalPnL: number;
  pnlHistory: CombPnlHistoryPoint[];
  dailyPnL: number;
  projectedYearlyPnL: number;
  apyPercent: number;
  sharpeRatio: number;
};

export type CombPnlHistoryPoint = {
  timestamp: string;
  timestampMs: number;
  side: CombSide;
  totalPnL: number;
  entryTimestamp: string | null;
  entryTimestampMs: number | null;
  entryFillPrice: number | null;
  exitTimestamp: string;
  exitTimestampMs: number;
  exitFillPrice: number;
  tradePnL: number;
  exitReason: "atr_trailing" | "signal_change" | "end" | "liquidation_exit" | "close_command" | "tp_pullback" | "minority_prevention" | "margin_stop_loss" | "bad_signal" | "hard_take_profit" | "trail_cut" | "virtual_trail" | "skip_virtual_open";
};

/** Indicates position was closed but state should be preserved until trailing stop triggers. */
export type JustManuallyClosedBy = "close_pos" | "minority_prevention" | "margin_stop_loss" | "bad_signal" | "hard_take_profit" | "trail_cut" | "virtual_trail" | "skip_virtual_open" | "restored_virtual";

export type TrailCutMode = "multiplier" | "extreme";

export type CombRunBacktestArgs = {
  symbol: string;
  interval?: "1m";
  requestedStartTime: string;
  requestedEndTime: string;
  margin?: number;
  leverage?: number;
  candles: ICandleInfo[];
  endCandle?: ICandleInfo;
  trailingAtrLength: number;
  highestLookback: number;
  trailMultiplier: number;
  signalParams: CombSignalParams;
  tickSize?: number;
  pricePrecision?: number;
};

export interface CombSignalParams {
  N: number;
  atr_len?: number;
  K?: number;
  /** Kept for trail-multiplier optimization warmup compatibility. */
  ema_period?: number;
  /** Min |rocHigh| since entry to count as impulse (long). Default 0.006. */
  consolidation_impulse_roc_long?: number;
  /** Min |rocLow| since entry to count as impulse (short). Default 0.006. */
  consolidation_impulse_roc_short?: number;
  /** |rocClose| at or below this = momentum flattened. Default 0.001. */
  consolidation_roc_flat?: number;
  /** stdDev now must be <= peak × this to count as contracting. Default 0.65. */
  consolidation_std_contract_ratio?: number;
  /** ATR now must be <= peak × this to count as contracting. Default 0.70. */
  consolidation_atr_contract_ratio?: number;
  /** Min bars between impulse peak and current bar. Default 3. */
  consolidation_min_bars_after_impulse?: number;
}

export interface CombSignalResult {
  resistance: number | null;
  support: number | null;
  atr: number | null;
  supportCandleTsMs?: number | null;
  resistanceCandleTsMs?: number | null;
  roc: { rocHigh: number; rocLow: number } | null;
  stdDev?: number | null;
  entryCandle?: ICandleInfo;
  /** True when impulse ROC since entry peaked, ROC flattened, and vol contracted from peak. */
  isConsolidationAfterBreakout?: boolean;
}

/**
 * Config for one combination-bot instance. Keys match env names (COMB_BOT_N_<KEY>).
 */
export interface CombInstanceConfig {
  SYMBOL: string;
  LEVERAGE: number;
  MARGIN: number;
  /** Next-entry sizing. `percent_balance` requires STARTING_BALANCE. */
  MARGIN_TRADE_MODE: CombTradeMarginMode;
  /**
   * `percent_balance`: required paper starting equity. Equity compounds from virtual-close PnL.
   * `fixed`: optional balance cap. Omit to use 10 × MARGIN. Profits refill up to this cap.
   * The symbol instance stops when the fixed balance falls below MARGIN.
   */
  STARTING_BALANCE?: number;
  /**
   * Optional. Trade margin = equity × this / 100. When omitted with STARTING_BALANCE,
   * percent is derived from initial MARGIN / STARTING_BALANCE.
   */
  MARGIN_PERCENT_OF_BALANCE?: number;
  TRIGGER_BUFFER_PERCENTAGE: number;
  N_SIGNAL_AND_ATR_LENGTH: number;
  /**
   * Optional. Trailing ATR length and highest/lowest-close lookback, in 1m bars.
   * Omit to use N_SIGNAL_AND_ATR_LENGTH (the old behaviour). Matches the dashboard's `trailingAtrLength`.
   */
  TRAILING_ATR_LENGTH?: number;
  UPDATE_INTERVAL_MINUTES: number;
  /**
   * ISO-8601 origin for the reoptimization grid (e.g. 2026-01-01T00:00:00.000Z).
   * When set, last/next reopt are aligned as if the loop had been running since this time.
   */
  OPTIMIZATION_LOOP_START_TIME?: string;
  OPTIMIZATION_WINDOW_MINUTES: number;
  TRAIL_BOUND_STEP_SIZE: number;
  TRAIL_MULTIPLIER_BOUNDS_MIN: number;
  TRAIL_MULTIPLIER_BOUNDS_MAX: number;
  /** Primary plus optional COMB_BOT_N_TELEGRAM_CHAT_ID_1, _2, … */
  TELEGRAM_CHAT_ID: string[];
  /** Max loss as % of margin (ROM), same semantics as dashboard stopLossPercentage. Undefined = disabled. */
  MARGIN_STOP_LOSS?: number;
  /** Hard take profit as % of margin (ROM), same semantics as dashboard takeProfitPercentage. Undefined = disabled. */
  HARD_TAKE_PROFIT_PCT?: number;
  /**
   * Partial TP SR+ROC cycle. All of amount, SR range, ROC, and re-add ROM must be set.
   * Amount is the percent of live size to close. 100 closes the whole position.
   */
  PARTIAL_TP_AMOUNT_PERCENT?: number;
  /** Live SR range % (resistance−support)/support×100 that arms a partial. */
  PARTIAL_TP_SR_RANGE_PERCENT?: number;
  /** Live ROC ratio (same units as bad-entry ROC). Long: rocHigh. Short: |rocLow|. */
  PARTIAL_TP_ROC_THRESHOLD?: number;
  /** Re-add the closed slice when ROM % of margin from original entry falls to this. */
  PARTIAL_TP_READD_ROM_PERCENT?: number;
  /** When false, one scale-out and at most one scale-in. Omit/true repeats. */
  PARTIAL_TP_REPEAT_CYCLE?: boolean;
  /**
   * Scale-in (pyramiding), once per position. Both must be set. On a closed 1m bar, when ROM % of margin
   * from the original entry is above SCALE_IN_MIN_UNREALIZED_PNL_PERCENT, add SCALE_IN_MARGIN_PERCENT % of
   * the entry margin. The SL moves in front of the combined liquidation when that is closer than the entry SL.
   */
  SCALE_IN_MIN_UNREALIZED_PNL_PERCENT?: number;
  SCALE_IN_MARGIN_PERCENT?: number;
  /** Entry filters. ROC thresholds are fractions (0.006 = 0.6%). */
  BAD_ENTRY_FILTERS?: CombBadEntryFilter[];
  /**
   * true: keep an open position when reoptimization is due (same as /prevent_reopt_close on).
   * Dashboard equivalent: "Close position due to reoptimization" unchecked. Omit/false: close it.
   */
  PREVENT_REOPT_CLOSE?: boolean;
  /**
   * Trail cut. Undefined = disabled.
   * Needs a cut percent in (0, 100) and at least one filter.
   */
  TRAIL_CUT_PERCENT?: number;
  TRAIL_CUT_MODE?: TrailCutMode;
  /** Minutes since the last favorable extreme. Undefined = skip this filter. */
  TRAIL_CUT_STALL_MINUTES?: number;
  /** Best open profit since entry, as % of margin. Undefined = skip this filter. */
  TRAIL_CUT_MIN_MFE_PERCENT?: number;
  /**
   * Directional close ROC must be at or below this fraction.
   * Long uses close ROC. Short uses the negated close ROC. Undefined = skip.
   */
  TRAIL_CUT_MAX_ROC_CLOSE?: number;
}

/** Order fill update shape used by comb-order-executor. */
export interface IOrderFillUpdate {
  updateTime: number;
  executionPrice: number;
}

export type CombClosedExitReason = "atr_trailing" | "signal_change" | "end" | "liquidation_exit" | "close_command" | "tp_pullback" | "minority_prevention" | "margin_stop_loss" | "bad_signal" | "hard_take_profit" | "trail_cut" | "virtual_trail" | "skip_virtual_open";

/** Event emitted by an instance so the general bot can notify the general channel. */
export type CombInstanceEvent =
  | { type: "position_opened"; position: IPosition; symbol: string }
  | {
    type: "position_closed";
    closedPosition: IPosition;
    exitReason: CombClosedExitReason;
    realizedPnl: number;
    /** Net PnL after fees (matches Total calculated PnL / wallet impact). */
    netPnl: number;
    symbol: string;
  };



export interface IOpenPositionMsgToCopyTrader {
  id: string;
  symbol: string;
  side: string;
  msgType: "OPEN_POSITION";
  timestamp: number;
}

export interface IClosePositionMsgToCopyTrader {
  id: string;
  symbol: string;
  msgType: "CLOSE_POSITION";
  timestamp: number;
}