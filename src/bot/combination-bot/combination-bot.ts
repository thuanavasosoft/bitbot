import ExchangeService from "@/services/exchange-service/exchange-service";
import type { IPosition, TPositionSide } from "@/services/exchange-service/exchange-type";
import TelegramService, { ETGCommand } from "@/services/telegram.service";
import { EEventBusEventType } from "@/utils/event-bus.util";
import { generatePnLProgressionChart } from "@/utils/image-generator.util";
import { calc_UnrealizedPnl, getRunDuration } from "@/utils/maths.util";
import { formatFeeAwarePnLLine, generateRandomString } from "@/utils/strings.util";
import { AsyncMutex } from "@/utils/async-mutex.util";
import BigNumber from "bignumber.js";
import CombBotInstance from "./comb-bot-instance";
import { formatDurationAsHoursMinutes, getCombNextOptimizationRemainingMs } from "./comb-utils";
import type { CombInstanceConfig, CombState, CombInstanceEvent, CombTradeMarginMode, IClosePositionMsgToCopyTrader, IOpenPositionMsgToCopyTrader, TrailCutMode } from "./comb-types";
import { parseCombBadEntryFiltersJson } from "./comb-bad-entry-filters";
// import CombMsgBrokerService from "./comb-services/comb-msg-broker.service";
// import CombWsServerService, { ILeverageMap, IWSMessage, IWSWelcomeMessage } from "./comb-services/comb-ws-server.service";
import { formatCombJustManuallyClosedIndicator } from "./comb-candle-watcher";
import { buildToolsRcRunRequest, formatToolsRcTag } from "./comb-tools-rc";
import BacktestDashboardService from "@/services/backtest-dashboard.service";

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

function envNumRequired(key: string): number | undefined {
  const v = process.env[key];
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function envStrRequired(key: string): string | undefined {
  const v = process.env[key];
  return (v !== undefined && v !== "") ? v : undefined;
}

/** COMB_BOT_GENERAL_CHAT_ID, COMB_BOT_GENERAL_CHAT_ID_1, _2, … (same for COMB_BOT_N_TELEGRAM_CHAT_ID). */
function collectIndexedEnvChatIds(baseKey: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const v = raw?.trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    ids.push(v);
  };
  add(process.env[baseKey]);
  const indexed: { n: number; value: string }[] = [];
  const prefix = `${baseKey}_`;
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith(prefix)) continue;
    const suffix = key.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    indexed.push({ n: Number(suffix), value: value ?? "" });
  }
  indexed.sort((a, b) => a.n - b.n);
  for (const item of indexed) add(item.value);
  return ids;
}

function envBool(key: string, fallback: boolean): boolean {
  const value = process.env[key]?.trim().toLowerCase();
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1" || value === "yes";
}

/** Env percent (e.g. 0.6 = 0.6%) to fraction used by ROC checks. */
function parseCombTradeMarginMode(raw: string | undefined): CombTradeMarginMode | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "percent_balance" || v === "fixed") return v;
  return undefined;
}

function optionalPositiveNumber(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
}

/** -1 disables the filter. `null` is disabled, `"invalid"` is rejected. */
function parseTrailCutTrigger(raw: string, allowZero: boolean): number | null | "invalid" {
  const n = Number(raw);
  if (!Number.isFinite(n)) return "invalid";
  if (n === -1) return null;
  if (allowZero) return n >= 0 ? n : "invalid";
  return n > 0 ? n : "invalid";
}

/** -1 disables. Any other finite number is kept, including negatives. */
function parseTrailCutSignedTrigger(raw: string): number | null | "invalid" {
  const n = Number(raw);
  if (!Number.isFinite(n)) return "invalid";
  if (n === -1) return null;
  return n;
}

/** Keeps 0. Undefined when the env value is missing or negative. */
function optionalNonNegativeNumber(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
}

/** Keeps negative values and zero. Undefined when the env value is missing. */
function optionalFiniteNumber(raw: number | undefined): number | undefined {
  if (raw === undefined || !Number.isFinite(raw)) return undefined;
  return raw;
}

function parseTrailCutMode(raw: string | undefined): TrailCutMode {
  return raw?.trim().toLowerCase() === "multiplier" ? "multiplier" : "extreme";
}

/** Trail cut is on only when the cut percent is in (0, 100) and at least one filter is set. */
function readTrailCutConfig(prefix: string): Pick<
  CombInstanceConfig,
  | "TRAIL_CUT_PERCENT"
  | "TRAIL_CUT_MODE"
  | "TRAIL_CUT_STALL_MINUTES"
  | "TRAIL_CUT_MIN_MFE_PERCENT"
  | "TRAIL_CUT_MAX_ROC_CLOSE"
> {
  const cutPercent = optionalPositiveNumber(envNumRequired(prefix + "TRAIL_CUT_PERCENT"));
  const stallMinutes = optionalPositiveNumber(envNumRequired(prefix + "TRAIL_CUT_STALL_MINUTES"));
  const minMfe = optionalNonNegativeNumber(envNumRequired(prefix + "TRAIL_CUT_MIN_MFE_PERCENT"));
  const maxRocClosePct = optionalFiniteNumber(envNumRequired(prefix + "TRAIL_CUT_MAX_ROC_CLOSE_PCT"));
  const maxRocClose = maxRocClosePct == null ? undefined : maxRocClosePct / 100;
  const hasFilter = stallMinutes != null || minMfe != null || maxRocClose != null;
  const enabled = cutPercent != null && cutPercent < 100 && hasFilter;
  if (cutPercent != null && !enabled) {
    console.warn(
      `[COMB] ${prefix}TRAIL_CUT_PERCENT is set but trail cut is off. Percent must be between 0 and 100, with at least one filter.`
    );
  }
  if (!enabled) return {};
  return {
    TRAIL_CUT_PERCENT: cutPercent,
    TRAIL_CUT_MODE: parseTrailCutMode(envStrRequired(prefix + "TRAIL_CUT_MODE")),
    TRAIL_CUT_STALL_MINUTES: stallMinutes,
    TRAIL_CUT_MIN_MFE_PERCENT: minMfe,
    TRAIL_CUT_MAX_ROC_CLOSE: maxRocClose,
  };
}

type ActiveCombPosition = {
  inst: CombBotInstance;
  position: IPosition;
};

type CombPositionCounts = {
  long: number;
  short: number;
};

type CombClosedExitReason = Extract<CombInstanceEvent, { type: "position_closed" }>["exitReason"];
type MinorityEntryGuardResult = {
  allowed: boolean;
  release: () => void;
  blockedCounts?: CombPositionCounts;
  blockedActivePositionsText?: string;
  blockedReason?: string;
};

const COMB_EXIT_REASON_LABELS: Partial<Record<CombClosedExitReason, string>> = {
  atr_trailing: "Trailing stop",
  signal_change: "Signal/close",
  minority_prevention: "Minority prevention",
  skip_virtual_open: "Skip virtual open",
  margin_stop_loss: "Margin stop loss",
  bad_signal: "Bad entry (consolidation)",
  hard_take_profit: "Hard take profit",
  trail_cut: "Trail cut",
};

/** Required env keys: COMB_BOT_N_<KEY>. Keys match CombInstanceConfig. */
const COMB_REQUIRED_KEYS: { env: string; type: "string" | "number" }[] = [
  { env: "SYMBOL", type: "string" },
  { env: "LEVERAGE", type: "number" },
  { env: "MARGIN", type: "number" },
  { env: "MARGIN_TRADE_MODE", type: "string" },
  { env: "TRIGGER_BUFFER_PERCENTAGE", type: "number" },
  { env: "N_SIGNAL_AND_ATR_LENGTH", type: "number" },
  { env: "UPDATE_INTERVAL_MINUTES", type: "number" },
  { env: "OPTIMIZATION_WINDOW_MINUTES", type: "number" },
  { env: "TRAIL_BOUND_STEP_SIZE", type: "number" },
  { env: "TRAIL_MULTIPLIER_BOUNDS_MIN", type: "number" },
  { env: "TRAIL_MULTIPLIER_BOUNDS_MAX", type: "number" },
  { env: "TELEGRAM_CHAT_ID", type: "string" },
];

/**
 * Load config for one combination-bot instance from env.
 * All COMB_BOT_N_* values above are required. If any is missing or invalid, sends message to Telegram and exits.
 * Optional extras: COMB_BOT_N_TELEGRAM_CHAT_ID_1, _2, … (same messages, extra chats).
 */
function loadCombConfigForBot(botIndex: number): CombInstanceConfig {
  const prefix = `COMB_BOT_${botIndex}_`;
  const missing: string[] = [];
  const config = {} as Record<string, string | number | undefined>;

  for (const { env, type } of COMB_REQUIRED_KEYS) {
    const key = prefix + env;
    const val = type === "string" ? envStrRequired(key) : envNumRequired(key);
    if (val === undefined || (type === "string" && val === "")) {
      missing.push(`COMB_${env}`);
    } else {
      config[env] = val;
    }
  }

  if (missing.length > 0) {
    const message = `[COMB] Combination-bot stopped: missing or invalid config for BOT_${botIndex}. Required: ${missing.join(", ")}. Set COMB_BOT_${botIndex}_<KEY> for each.`;
    console.error(message);
    TelegramService.queueMsg(message, process.env.TELEGRAM_CHAT_ID);
    process.exit(1);
  }

  const telegramChatIds = collectIndexedEnvChatIds(prefix + "TELEGRAM_CHAT_ID");
  const marginStopLossRaw = envNumRequired(prefix + "MARGIN_STOP_LOSS");
  const marginStopLoss =
    marginStopLossRaw !== undefined && Number.isFinite(marginStopLossRaw) && marginStopLossRaw > 0
      ? marginStopLossRaw
      : undefined;
  const hardTakeProfitRaw = envNumRequired(prefix + "HARD_TAKE_PROFIT_PCT");
  const hardTakeProfit =
    hardTakeProfitRaw !== undefined && Number.isFinite(hardTakeProfitRaw) && hardTakeProfitRaw > 0
      ? hardTakeProfitRaw
      : undefined;
  const partialTpAmountRaw = envNumRequired(prefix + "PARTIAL_TP_AMOUNT_PERCENT");
  const partialTpSrRangeRaw = envNumRequired(prefix + "PARTIAL_TP_SR_RANGE_PERCENT");
  const partialTpRocRaw = envNumRequired(prefix + "PARTIAL_TP_ROC_THRESHOLD");
  const partialTpReaddRomRaw = envNumRequired(prefix + "PARTIAL_TP_READD_ROM_PERCENT");
  const partialTpRepeatRaw = envStrRequired(prefix + "PARTIAL_TP_REPEAT_CYCLE");
  const partialTpAmount =
    partialTpAmountRaw !== undefined &&
    Number.isFinite(partialTpAmountRaw) &&
    partialTpAmountRaw > 0 &&
    partialTpAmountRaw <= 100
      ? partialTpAmountRaw
      : undefined;
  const partialTpSrRange =
    partialTpSrRangeRaw !== undefined && Number.isFinite(partialTpSrRangeRaw) && partialTpSrRangeRaw > 0
      ? partialTpSrRangeRaw
      : undefined;
  const partialTpRoc =
    partialTpRocRaw !== undefined && Number.isFinite(partialTpRocRaw) && partialTpRocRaw > 0
      ? partialTpRocRaw
      : undefined;
  const partialTpReaddRom =
    partialTpReaddRomRaw !== undefined && Number.isFinite(partialTpReaddRomRaw) && partialTpReaddRomRaw > 0
      ? partialTpReaddRomRaw
      : undefined;
  const partialTpRepeatCycle =
    partialTpRepeatRaw == null
      ? true
      : !["false", "0", "no"].includes(partialTpRepeatRaw.trim().toLowerCase());
  const partialTpEnabled =
    partialTpAmount != null && partialTpSrRange != null && partialTpRoc != null && partialTpReaddRom != null;
  const scaleInTriggerRaw = envNumRequired(prefix + "SCALE_IN_MIN_UNREALIZED_PNL_PERCENT");
  const scaleInMarginRaw = envNumRequired(prefix + "SCALE_IN_MARGIN_PERCENT");
  const scaleInTrigger =
    scaleInTriggerRaw !== undefined && Number.isFinite(scaleInTriggerRaw) && scaleInTriggerRaw > 0
      ? scaleInTriggerRaw
      : undefined;
  const scaleInMargin =
    scaleInMarginRaw !== undefined && Number.isFinite(scaleInMarginRaw) && scaleInMarginRaw > 0 && scaleInMarginRaw <= 1000
      ? scaleInMarginRaw
      : undefined;
  const scaleInEnabled = scaleInTrigger != null && scaleInMargin != null;
  if ((scaleInTriggerRaw !== undefined || scaleInMarginRaw !== undefined) && !scaleInEnabled) {
    const message =
      `[COMB] Combination-bot stopped: COMB_BOT_${botIndex}_SCALE_IN_MIN_UNREALIZED_PNL_PERCENT (> 0) and ` +
      `COMB_BOT_${botIndex}_SCALE_IN_MARGIN_PERCENT (0–1000) must both be set to enable scale-in.`;
    console.error(message);
    TelegramService.queueMsg(message, process.env.TELEGRAM_CHAT_ID);
    process.exit(1);
  }
  const badEntryFilters = parseCombBadEntryFiltersJson(envStrRequired(prefix + "BAD_ENTRY_FILTERS"));
  const marginTradeMode = parseCombTradeMarginMode(String(config.MARGIN_TRADE_MODE ?? ""));
  if (!marginTradeMode) {
    const message = `[COMB] Combination-bot stopped: invalid COMB_BOT_${botIndex}_MARGIN_TRADE_MODE. Use fixed or percent_balance.`;
    console.error(message);
    TelegramService.queueMsg(message, process.env.TELEGRAM_CHAT_ID);
    process.exit(1);
  }
  const startingBalanceRaw = envNumRequired(prefix + "STARTING_BALANCE");
  const startingBalance =
    startingBalanceRaw !== undefined && Number.isFinite(startingBalanceRaw) && startingBalanceRaw > 0
      ? startingBalanceRaw
      : undefined;
  const marginPercentRaw = envNumRequired(prefix + "MARGIN_PERCENT_OF_BALANCE");
  const marginPercentOfBalance =
    marginPercentRaw !== undefined && Number.isFinite(marginPercentRaw) && marginPercentRaw > 0
      ? Math.min(marginPercentRaw, 100)
      : undefined;
  const trailingAtrLengthRaw = envStrRequired(prefix + "TRAILING_ATR_LENGTH");
  let trailingAtrLength: number | undefined;
  if (trailingAtrLengthRaw !== undefined) {
    const parsed = Number(trailingAtrLengthRaw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      const message = `[COMB] Combination-bot stopped: COMB_BOT_${botIndex}_TRAILING_ATR_LENGTH must be a positive integer.`;
      console.error(message);
      TelegramService.queueMsg(message, process.env.TELEGRAM_CHAT_ID);
      process.exit(1);
    }
    trailingAtrLength = parsed;
  }
  const optimizationLoopStartTimeRaw = envStrRequired(prefix + "OPTIMIZATION_LOOP_START_TIME");
  let optimizationLoopStartTime: string | undefined;
  if (optimizationLoopStartTimeRaw) {
    const parsed = Date.parse(optimizationLoopStartTimeRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      const message =
        `[COMB] Combination-bot stopped: invalid COMB_BOT_${botIndex}_OPTIMIZATION_LOOP_START_TIME. ` +
        `Use an ISO-8601 timestamp (e.g. 2026-01-01T00:00:00.000Z).`;
      console.error(message);
      TelegramService.queueMsg(message, process.env.TELEGRAM_CHAT_ID);
      process.exit(1);
    }
    optimizationLoopStartTime = new Date(parsed).toISOString();
  }
  if (marginTradeMode === "percent_balance" && startingBalance == null) {
    const message = `[COMB] Combination-bot stopped: COMB_BOT_${botIndex}_MARGIN_TRADE_MODE=percent_balance requires COMB_BOT_${botIndex}_STARTING_BALANCE > 0.`;
    console.error(message);
    TelegramService.queueMsg(message, process.env.TELEGRAM_CHAT_ID);
    process.exit(1);
  }
  return {
    ...config,
    TELEGRAM_CHAT_ID: telegramChatIds,
    MARGIN_STOP_LOSS: marginStopLoss,
    HARD_TAKE_PROFIT_PCT: hardTakeProfit,
    PARTIAL_TP_AMOUNT_PERCENT: partialTpEnabled ? partialTpAmount : undefined,
    PARTIAL_TP_SR_RANGE_PERCENT: partialTpEnabled ? partialTpSrRange : undefined,
    PARTIAL_TP_ROC_THRESHOLD: partialTpEnabled ? partialTpRoc : undefined,
    PARTIAL_TP_READD_ROM_PERCENT: partialTpEnabled ? partialTpReaddRom : undefined,
    PARTIAL_TP_REPEAT_CYCLE: partialTpEnabled ? partialTpRepeatCycle : undefined,
    SCALE_IN_MIN_UNREALIZED_PNL_PERCENT: scaleInEnabled ? scaleInTrigger : undefined,
    SCALE_IN_MARGIN_PERCENT: scaleInEnabled ? scaleInMargin : undefined,
    BAD_ENTRY_FILTERS: badEntryFilters,
    PREVENT_REOPT_CLOSE: envBool(prefix + "PREVENT_REOPT_CLOSE", false),
    MARGIN_TRADE_MODE: marginTradeMode,
    STARTING_BALANCE: startingBalance,
    MARGIN_PERCENT_OF_BALANCE: marginPercentOfBalance,
    OPTIMIZATION_LOOP_START_TIME: optimizationLoopStartTime,
    TRAILING_ATR_LENGTH: trailingAtrLength,
    ...readTrailCutConfig(prefix),
  } as CombInstanceConfig;
}

/**
 * Discover how many bots are configured by scanning COMB_BOT_1_SYMBOL, COMB_BOT_2_SYMBOL, ...
 */
function discoverCombBotCount(): number {
  let n = 0;
  while (process.env[`COMB_BOT_${n + 1}_SYMBOL`]) {
    n++;
  }
  return n;
}

/**
 * Combination bot: multiple instances (BOT_1, BOT_2, ...), each with own symbol, params, and Telegram channel.
 * COMB_BOT_GENERAL_CHAT_ID[+_N]: optional general channel(s) for status (e.g. how many bots running).
 * All logic lives in combination-bot folder; no imports from other bots.
 */
class CombinationBot {
  // combWsServerService: CombWsServerService;
  // combMsgBrokerService: CombMsgBrokerService;
  connectedCopyTraderLabels: Set<string> = new Set();
  label: string = envStrRequired("COMB_BOT_LABEL") ?? "Combination Bot " + generateRandomString(10);
  isPreventMinorityEnabled: boolean = envBool("COMBINATION_BOT_IS_PREVENT_MINORITY", true);

  // /**
  //  * Copy-trading infrastructure: optional RabbitMQ fanout + WebSocket server. Used only when running combination bot.
  //  */
  // async startCopyTradingServices(): Promise<void> {
  //   TelegramService.queueMsg("🗄 Starting copy trading services...", this.generalChatId);
  //   await new Promise(resolve => setTimeout(resolve, 1000));
  //   try {
  //     await this.combMsgBrokerService.connect();

  //     this.combWsServerService.start();
  //     this.combWsServerService.addMsgHandler((rawMsg, client) => {
  //       const msg: IWSMessage = JSON.parse(rawMsg);
  //       if (msg.type === "halo") {
  //         console.log("halo message received", msg);

  //         const leverageMap: ILeverageMap = {};
  //         if (msg.data.label !== "__verify_connection__") {
  //           this.connectedCopyTraderLabels.add(msg.data.label);
  //           this.queueGeneralMessage(`🔌 [COMB] Copy trader connected ${msg.data.label} (total traders: ${this.connectedCopyTraderLabels.size})`);
  //           for (const inst of this.instances) {
  //             leverageMap[inst.symbol] = inst.leverage;
  //           }
  //         }

  //         client.send(JSON.stringify({
  //           type: "welcome",
  //           data: leverageMap,
  //           label: this.label,
  //         } as IWSWelcomeMessage));
  //       }

  //       if (msg.type === "bye") {
  //         console.log("bye message received", msg);

  //         this.connectedCopyTraderLabels.delete(msg.data.label);
  //         this.queueGeneralMessage(`🔌 [COMB] Copy trader disconnected ${msg.data.label} (total traders: ${this.connectedCopyTraderLabels.size})`);
  //       }
  //     })
  //   } catch (error) {
  //     TelegramService.queueMsg("🗄 Error starting copy trading services: " + error, this.generalChatId);
  //   }
  // }

  private instances: CombBotInstance[] = [];
  private chatIdToInstance: Map<string, CombBotInstance> = new Map();
  private instanceTransitionMutexes: Map<CombBotInstance, AsyncMutex> = new Map();
  private minorityPreventionEntryMutex = new AsyncMutex();
  generalChatId: string[] = collectIndexedEnvChatIds("COMB_BOT_GENERAL_CHAT_ID");
  private generalChatIdSet = new Set(this.generalChatId.map(String));
  /** Account total USDT balance (free + frozen) when the general bot run started (for wallet delta). */
  private startQuoteBalanceBn?: BigNumber;

  constructor() {
    const count = discoverCombBotCount();
    if (count === 0) {
      throw new Error("At least one bot must be configured. Set COMB_BOT_1_SYMBOL (and other COMB_BOT_1_* vars).");
    }

    // this.combWsServerService = new CombWsServerService(this);
    // this.combMsgBrokerService = new CombMsgBrokerService(this);

    console.log("[COMB] Loading", count, "bot instance(s) (BOT_1, BOT_2, ...)");

    for (let i = 1; i <= count; i++) {
      const config = loadCombConfigForBot(i);
      const instance = new CombBotInstance(config, this);
      this.registerInstance(instance);
    }

    this.registerTelegramHandlers();
  }

  /** Register all routing and lifecycle hooks shared by env-backed and runtime instances. */
  private registerInstance(instance: CombBotInstance): void {
    const botIndex = this.instances.length + 1;
    this.instances.push(instance);
    instance.onInstanceEvent = (event) => this.handleInstanceEvent(botIndex, instance, event);
    instance.onGeneralInfoMessage = (msg) =>
      this.queueGeneralMessage(`[COMB] BOT_${botIndex} (${instance.symbol}) ${msg}`);
    for (const id of instance.telegramChatId) {
      this.chatIdToInstance.set(String(id), instance);
    }

    const mutex = new AsyncMutex();
    this.instanceTransitionMutexes.set(instance, mutex);
    instance.stateBus.addListener(EEventBusEventType.StateChange, (nextState: CombState | null) => {
      void this.transitionInstanceState(instance, nextState).catch(async (error) => {
        const reason = `state_transition_failed: ${error instanceof Error ? error.message : String(error)}`;
        console.error(`[COMB] ${reason} symbol=${instance.symbol}`, error);
        if (!instance.isStopped) instance.stopInstance(reason);
        await mutex.acquire();
        try {
          if (instance.currentState !== instance.stoppedState) {
            await instance.currentState.onExit().catch(() => undefined);
            instance.currentState = instance.stoppedState;
            await instance.stoppedState.onEnter();
          }
        } finally {
          mutex.release();
        }
      });
    });
  }

  private async transitionInstanceState(instance: CombBotInstance, nextState: CombState | null): Promise<void> {
    const mutex = this.instanceTransitionMutexes.get(instance);
    if (!mutex || !this.instances.includes(instance)) return;
    let shouldFinishRemove = false;
    await mutex.acquire();
    try {
      if (instance.currentState === instance.stoppedState && nextState === instance.stoppedState) {
        shouldFinishRemove = this.shouldFinishRemove(instance);
        return;
      }
      await instance.currentState.onExit();
      if (nextState) {
        instance.currentState = nextState;
      } else if (instance.completeCommandRemoveIfSafe()) {
        instance.currentState = instance.stoppedState;
      } else if (instance.isStopped && instance.isPausedByCommand) {
        instance.currentState = instance.stoppedState;
      } else if (instance.completeCommandPauseIfSafe()) {
        instance.currentState = instance.stoppedState;
      } else if (instance.currentState === instance.startingState) {
        instance.currentState = instance.waitForSignalState;
      } else if (instance.currentState === instance.waitForSignalState) {
        instance.currentState = instance.waitForResolveState;
      } else if (instance.currentState === instance.waitForResolveState) {
        instance.currentState = instance.startingState;
      } else if (instance.currentState === instance.stoppedState) {
        instance.currentState = instance.stoppedState;
      }
      await instance.currentState.onEnter();
      shouldFinishRemove = this.shouldFinishRemove(instance);
    } finally {
      mutex.release();
    }
    if (shouldFinishRemove) this.finishRemoveInstance(instance);
  }

  private async startInstance(instance: CombBotInstance): Promise<void> {
    const mutex = this.instanceTransitionMutexes.get(instance);
    if (!mutex) throw new Error(`Lifecycle mutex is missing for ${instance.symbol}`);
    await mutex.acquire();
    try {
      await instance.currentState.onEnter();
    } finally {
      mutex.release();
    }
  }

  /** Send a message to every general combination-bot channel. Top priority in the queue. */
  queueGeneralMessage(message: string): void {
    if (this.generalChatId.length > 0) {
      TelegramService.queueMsgLongPriority(message, this.generalChatId);
    }
  }

  private getInstanceLabel(inst: CombBotInstance): string {
    const index = this.instances.indexOf(inst);
    return index >= 0 ? `BOT_${index + 1} (${inst.symbol})` : inst.symbol;
  }

  private getActiveCombPositions(): ActiveCombPosition[] {
    return this.instances.flatMap((inst) => {
      if (
        !inst.currActivePosition ||
        inst.justManuallyClosedBy === "minority_prevention" ||
        inst.justManuallyClosedBy === "skip_virtual_open"
      ) return [];
      return [{ inst, position: inst.currActivePosition }];
    });
  }

  private countActivePositions(activePositions = this.getActiveCombPositions()): CombPositionCounts {
    return activePositions.reduce<CombPositionCounts>(
      (counts, { position }) => ({
        long: counts.long + (position.side === "long" ? 1 : 0),
        short: counts.short + (position.side === "short" ? 1 : 0),
      }),
      { long: 0, short: 0 }
    );
  }

  private formatActivePositionCounts(counts = this.countActivePositions()): string {
    return `${counts.long} long / ${counts.short} short`;
  }

  getMinorityPreventionStatusText(): string {
    return `${this.isPreventMinorityEnabled ? "ENABLED" : "DISABLED"} (COMBINATION_BOT_IS_PREVENT_MINORITY=${this.isPreventMinorityEnabled ? "true" : "false"}, strategy-active: ${this.formatActivePositionCounts()})`;
  }

  async beginMinorityProtectedEntry(
    requestedSide: TPositionSide,
  ): Promise<MinorityEntryGuardResult> {
    if (!this.isPreventMinorityEnabled) {
      return { allowed: true, release: () => { } };
    }

    await this.minorityPreventionEntryMutex.acquire();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.minorityPreventionEntryMutex.release();
    };

    const counts = this.countActivePositions();
    const oppositeSide = requestedSide === "long" ? "short" : "long";
    if (counts[oppositeSide] >= 2) {
      const oppositeSymbols = this.getActiveCombPositions()
        .filter(({ position }) => position.side === oppositeSide)
        .map(({ inst }) => inst.symbol)
        .join(", ");
      return {
        allowed: false,
        release,
        blockedCounts: counts,
        blockedActivePositionsText: this.formatActivePositionCounts(counts),
        blockedReason: `${counts[oppositeSide]} strategy-active ${oppositeSide.toUpperCase()} positions already exist (${oppositeSymbols}), so opening ${requestedSide.toUpperCase()} would create a minority hedge.`,
      };
    }

    return { allowed: true, release };
  }

  async handleMinorityPreventionAfterOpen(openedInst: CombBotInstance): Promise<void> {
    if (!this.isPreventMinorityEnabled) return;

    const activePositions = this.getActiveCombPositions();
    const counts = this.countActivePositions(activePositions);
    const majorityCount = Math.max(counts.long, counts.short);
    if (counts.long === counts.short || majorityCount < 2) return;

    const minoritySide: TPositionSide = counts.long < counts.short ? "long" : "short";
    const minorityPositions = activePositions.filter(
      ({ inst, position }) => position.side === minoritySide && !inst.justManuallyClosedBy
    );
    if (minorityPositions.length === 0) return;

    for (const { inst, position } of minorityPositions) {
      await this.closeMinorityPosition(inst, position, counts);
    }
  }

  private async closeMinorityPosition(
    inst: CombBotInstance,
    activePosition: IPosition,
    counts: CombPositionCounts
  ): Promise<void> {
    const startMessage =
      `🛡️ Minority prevention closing this ${activePosition.side.toUpperCase()} position immediately.\n` +
      `Position ID: ${activePosition.id}\n` +
      `Strategy-active comb positions before clMinority prevention closingose: ${this.formatActivePositionCounts(counts)}`;
    inst.queueMsgPriority(startMessage);
    this.queueGeneralMessage(`[COMB] ${this.getInstanceLabel(inst)} ${startMessage}`);

    try {
      await inst.virtualClosePosition("minority_prevention");
    } catch (error) {
      const message =
        `❌ Minority prevention failed to close ${this.getInstanceLabel(inst)}: ${error instanceof Error ? error.message : String(error)}`;
      inst.queueMsgPriority(message);
      this.queueGeneralMessage(`[COMB] ${message}`);
    }
  }

  private formatExitReason(exitReason: CombClosedExitReason): string {
    return COMB_EXIT_REASON_LABELS[exitReason] ?? exitReason;
  }

  private handleInstanceEvent(botIndex: number, inst: CombBotInstance, event: CombInstanceEvent): void {
    const prefix = `[COMB] BOT_${botIndex} (${inst.symbol})`;
    if (event.type === "position_opened") {
      const pos = event.position;
      const slSuffix = inst.isMarginStopLossEnabled()
        ? ` | ${inst.formatMarginStopLossStatus()}`
        : "";
      const tpSuffix = inst.isHardTakeProfitEnabled()
        ? ` | ${inst.formatHardTakeProfitStatus()}`
        : "";
      this.queueGeneralMessage(
        `${prefix} 📈 Position opened: ${pos.side} @ ${pos.avgPrice} | Size: ${pos.size} | Liq: ${pos.liquidationPrice ?? "N/A"}${slSuffix}${tpSuffix}`
      );
      return;
    }
    if (event.type === "position_closed") {
      const { closedPosition, exitReason, netPnl } = event;
      const pnlStr = `${netPnl >= 0 ? "🟩" : "🟥"} ${netPnl.toFixed(4)} USDT`;
      if (exitReason === "liquidation_exit") {
        this.queueGeneralMessage(
          `${prefix} 🤯 Liquidated | Close: ${closedPosition.closePrice ?? closedPosition.avgPrice} | Exit net PnL: ${pnlStr}`
        );
      } else {
        const reasonStr = this.formatExitReason(exitReason);
        this.queueGeneralMessage(
          `${prefix} ✅ Position closed (${reasonStr}) | Exit net PnL: ${pnlStr}`
        );
      }
    }
  }

  private getInstanceByChatId(chatId: string | number): CombBotInstance | undefined {
    return this.chatIdToInstance.get(String(chatId));
  }

  private getInstanceStateName(inst: CombBotInstance): string {
    if (inst.removeRequested) return inst.isStopped ? "removing" : "remove_pending";
    if (inst.isPausedByCommand) return "paused";
    if (inst.pauseRequested) return "pause_pending";
    if (inst.currentState === inst.startingState) return "starting";
    if (inst.currentState === inst.waitForSignalState) return "wait_for_signal";
    if (inst.currentState === inst.waitForResolveState) return "wait_for_resolve";
    if (inst.currentState === inst.stoppedState) return "stopped";
    return "unknown";
  }

  /** Compact general status (/fit_update): balance, then one line per symbol. */
  private async getGeneralFitUpdateMessage(): Promise<string> {
    const money = (v: number) =>
      `${v >= 0 ? "🟩 +" : "🟥 "}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const lines: string[] = [];
    const balance = this.instances.length > 0 ? await this.instances[0].combUtils.getExchTotalUsdtBalance() : new BigNumber(0);
    const start = this.startQuoteBalanceBn ?? null;
    lines.push(
      `💼 Balance ${balance.toNumber().toLocaleString("en-US", { maximumFractionDigits: 2 })} USDT` +
        (start != null ? ` (${money(balance.minus(start).toNumber())} since start)` : ""),
    );
    let total = 0;
    for (const inst of this.instances) {
      total += inst.totalActualCalculatedProfit;
      const pos = inst.currActivePosition;
      let state: string;
      if (inst.isStopped) state = "⛔ stopped";
      else if (inst.isPausedByCommand) state = "⏸️ paused";
      else if (!pos) state = "⏳ waiting";
      else if (inst.justManuallyClosedBy || pos.marginMode === "virtual") state = `👻 ${pos.side.toUpperCase()} (virtual)`;
      else {
        const ltp = await ExchangeService.getLTPPrice(inst.symbol).catch(() => NaN);
        const rom = Number.isFinite(ltp) ? inst.romFromEntry(ltp) : null;
        state = `📈 ${pos.side.toUpperCase()}${rom != null ? ` ROM ${rom > 0 ? "+" : ""}${rom.toFixed(1)}%` : ""}`;
      }
      lines.push(`${inst.symbol}: ${state} · PnL ${money(inst.totalActualCalculatedProfit)} · ${inst.numberOfTrades} trades`);
    }
    lines.push(`Total PnL ${money(total)} USDT`);
    return lines.join("\n");
  }

  private async getGeneralFullUpdateMessage(): Promise<string> {
    const lines: string[] = ["[COMB] General – full update", ""];
    lines.push(`Label: ${this.label}`);
    lines.push(
      `Minority prevention: ${this.isPreventMinorityEnabled ? "ENABLED" : "DISABLED"} (COMBINATION_BOT_IS_PREVENT_MINORITY=${this.isPreventMinorityEnabled ? "true" : "false"})`
    );
    lines.push(`Strategy-active comb positions: ${this.formatActivePositionCounts()}`);
    const currBalanceBn =
      this.instances.length > 0
        ? await this.instances[0].combUtils.getExchTotalUsdtBalance()
        : new BigNumber(0);
    const currQuoteBalance = currBalanceBn.decimalPlaces(4, BigNumber.ROUND_HALF_UP).toFixed(4);
    const startQuote = this.startQuoteBalanceBn ?? null;
    const startQuoteDisplay =
      startQuote != null ? startQuote.decimalPlaces(4, BigNumber.ROUND_HALF_UP).toFixed(4) : "N/A";
    const walletDelta = startQuote != null ? currBalanceBn.minus(startQuote) : null;

    lines.push("=== ACCOUNT ===");
    lines.push(`Start balance (100%): ${startQuoteDisplay} USDT`);
    lines.push(`Current balance (100%): ${currQuoteBalance} USDT`);
    if (walletDelta != null) {
      lines.push(
        `Wallet delta: ${walletDelta.gte(0) ? "🟩" : "🟥"} ${walletDelta.decimalPlaces(4, BigNumber.ROUND_HALF_UP).toFixed(4)} USDT`
      );
    }
    lines.push("");
    // lines.push("=== COPY TRADING ===");
    // lines.push(`🐰 Message broker (RabbitMQ): ${this.combMsgBrokerService.getConnectionStatusText()}`);
    // lines.push(`🔌 Connected Copy traders: ${this.connectedCopyTraderLabels.size}`);
    // lines.push("");
    const nowMs = Date.now();
    let mergedPnL = 0;
    let earliestRunStart: Date | undefined;

    for (let i = 0; i < this.instances.length; i++) {
      const inst = this.instances[i];
      const stateName = this.getInstanceStateName(inst);
      const runStart = inst.runStartTs ?? new Date();
      if (!earliestRunStart || runStart.getTime() < earliestRunStart.getTime()) earliestRunStart = runStart;
      const { runDurationDisplay } = getRunDuration(runStart);
      const pnl = inst.totalActualCalculatedProfit;
      mergedPnL += pnl;
      const avgSlippage =
        inst.numberOfTrades > 0 ? (inst.slippageAccumulation / inst.numberOfTrades).toFixed(5) : "0";
      const slippageIcon = new BigNumber(avgSlippage).gt(0) ? "🟥" : "🟩";

      lines.push(`--- BOT_${i + 1} (${inst.symbol}) ---`);
      lines.push(`>>> Symbol Details <<<`)
      lines.push(`Run start: ${runStart.toISOString()} (${runDurationDisplay})`);
      lines.push(`Status: ${stateName}`);
      lines.push("");
      lines.push(`Symbol: ${inst.symbol} | Leverage: X${inst.leverage}`);
      lines.push(inst.formatEquityStatus());
      lines.push(
        `N Signal: ${inst.nSignal} | Opt Window: ${inst.optimizationWindowMinutes} min | Update Interval: ${inst.updateIntervalMinutes} min | Trigger Buffer: ${inst.triggerBufferPercentage}%`
      );
      lines.push(
        `Trail mult bounds: ${inst.trailMultiplierBounds.min} - ${inst.trailMultiplierBounds.max} | Step size: ${inst.trailBoundStepSize} | Current Trail mult: ${inst.trailingStopMultiplier} | Last optimized: ${inst.lastOptimizationAtMs > 0 ? toIso(inst.lastOptimizationAtMs + 1000) : "N/A"}`
      );
      lines.push(
        `Next reoptimization in: ${formatDurationAsHoursMinutes(Math.floor(getCombNextOptimizationRemainingMs(inst.lastOptimizationAtMs, inst.updateIntervalMinutes, nowMs) / 1000))}`
      );
      lines.push(
        `Prevent reopt close: ${inst.preventReoptClose ? "on" : "off"}${inst.temporaryTrailMultiplier != null ? ` | Active temp trail: ${inst.temporaryTrailMultiplier}` : ""}${inst.virtualTrailMultiplier != null ? ` | Virtual trail: ${inst.virtualTrailMultiplier} (${inst.virtualTrailDynamic ? "dynamic" : "static"})` : ""}`
      );
      lines.push(``)
      lines.push(`>>> Runtime Details <<<`)
      if (inst.currActivePosition) {
        const pos = inst.currActivePosition;
        lines.push("Position:");
        lines.push(`Side: ${pos.side.toUpperCase()} | Entry: ${pos.avgPrice} | Size: ${pos.size}`);
        lines.push(`Notional: ${pos.notional ?? "N/A"} USDT | Liquidation: ${pos.liquidationPrice ?? "N/A"}`);
        if (inst.justManuallyClosedBy) {
          const lastNetPnl = inst.lastNetPnl;
          lines.push("\n" + formatCombJustManuallyClosedIndicator(inst.justManuallyClosedBy, lastNetPnl));
        }
      } else {
        lines.push("Position: No open position");
      }
      lines.push(inst.formatMarginStopLossStatus());
      lines.push(inst.formatHardTakeProfitStatus());
      lines.push(inst.formatPartialTakeProfitStatus());
      lines.push(inst.formatScaleInStatus());
      lines.push(inst.formatTrailCutStatus());
      lines.push(
        inst.formatBadEntryStatus()
      );
      lines.push("");
      lines.push(">>> Individual Symbol Profit <<<");
      lines.push(
        `Total symbol calculated PnL: ${pnl >= 0 ? "🟩" : "🟥"} ${pnl.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })} USDT`
      );
      lines.push(
        `Trades: ${inst.numberOfTrades} | Slippage accum: ${inst.slippageAccumulation} | Avg slippage: ${slippageIcon} ${avgSlippage}`
      );
      const lastTrade = inst.getLastTradeMetrics();
      const feeSummary =
        [lastTrade.grossPnl, lastTrade.feeEstimate, lastTrade.netPnl].some(
          (v) => typeof v === "number" && Number.isFinite(v)
        ) && (lastTrade.grossPnl != null || lastTrade.feeEstimate != null || lastTrade.netPnl != null)
          ? formatFeeAwarePnLLine({
            grossPnl: lastTrade.grossPnl,
            feeEstimate: lastTrade.feeEstimate,
            netPnl: lastTrade.netPnl,
          })
          : null;
      lines.push(`Last trade: ${lastTrade.closedPositionId ?? "N/A"}${feeSummary ? ` | ${feeSummary}` : ""}`);
      lines.push("");
    }

    lines.push("=== MERGED SYMBOLS PROFIT ===");
    if (earliestRunStart) {
      const { runDurationDisplay } = getRunDuration(earliestRunStart);
      lines.push(`Overall run time: ${runDurationDisplay}`);
    }
    lines.push(
      `Total merged calculated PnL: ${mergedPnL >= 0 ? "🟩" : "🟥"} ${mergedPnL.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })} USDT`
    );
    if (earliestRunStart && startQuote != null && startQuote.isFinite() && startQuote.gt(0)) {
      const elapsedMs = Date.now() - earliestRunStart.getTime();
      const msPerYear = 365 * 24 * 60 * 60 * 1000;
      const startQuoteBalance = startQuote;
      const totalProfit = new BigNumber(mergedPnL);
      const { runDurationDisplay } = getRunDuration(earliestRunStart);

      const roiPct = startQuoteBalance.lte(0) ? new BigNumber(0) : totalProfit.div(startQuoteBalance).times(100);
      const stratEstimatedYearlyProfit =
        elapsedMs > 0 ? totalProfit.div(elapsedMs).times(msPerYear) : new BigNumber(0);
      const stratEstimatedROI =
        startQuoteBalance.lte(0) ? new BigNumber(0) : stratEstimatedYearlyProfit.div(startQuoteBalance).times(100);

      lines.push("");
      lines.push("=== ROI ===");
      lines.push(`Run time: ${runDurationDisplay}`);
      lines.push(
        `Total profit till now: ${totalProfit.isGreaterThanOrEqualTo(0) ? "🟩" : "🟥"} ${totalProfit
          .toNumber()
          .toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 })} USDT (${roiPct
            .toNumber()
            .toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 })}%) / ${runDurationDisplay}`
      );
      lines.push(
        `Estimated yearly profit: ${stratEstimatedYearlyProfit
          .toNumber()
          .toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 })} USDT (${stratEstimatedROI
            .toNumber()
            .toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 })}%)`
      );
    }
    lines.push("Note: Entry fee not yet calculated until position is closed. and also Funding fees/interest are ignored, so wallet balance can differ even with correct fees.");
    return lines.join("\n");
  }

  private async handleGeneralPnlGraph(): Promise<void> {
    const allTimestamps = new Set<number>();
    for (const inst of this.instances) {
      for (const p of inst.pnlHistory) {
        allTimestamps.add(p.timestampMs);
      }
    }
    const sorted = [...allTimestamps].sort((a, b) => a - b);
    const getInstancePnLAt = (inst: CombBotInstance, t: number): number => {
      const points = inst.pnlHistory.filter((p) => p.timestampMs <= t);
      if (points.length === 0) return 0;
      const last = points.reduce((best, p) => (p.timestampMs > best.timestampMs ? p : best), points[0]);
      return last.totalPnL;
    };
    const merged = sorted.map((t) => ({
      timestamp: t,
      totalPnL: this.instances.reduce((sum, inst) => sum + getInstancePnLAt(inst, t), 0),
    }));
    if (merged.length === 0) {
      this.queueGeneralMessage("No PnL history yet from any instance.");
      return;
    }
    const earliestStart = this.instances.reduce<number | undefined>((min, inst) => {
      const t = inst.runStartTs?.getTime();
      if (t == null) return min;
      return min == null ? t : Math.min(min, t);
    }, undefined);
    const originTs = earliestStart != null ? Math.min(earliestStart, merged[0].timestamp) : merged[0].timestamp;
    if (merged[0].totalPnL !== 0 || merged[0].timestamp > originTs) {
      merged.unshift({ timestamp: originTs, totalPnL: 0 });
    }
    try {
      const img = await generatePnLProgressionChart(merged);
      if (this.generalChatId) TelegramService.queueMsgPriority(img, this.generalChatId);
      this.queueGeneralMessage(`Merged PnL chart (${merged.length} points from ${this.instances.length} instance(s)).`);
    } catch (err) {
      this.queueGeneralMessage(`Failed to generate merged chart: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private getHelpMessage(_options: { scope: "general" | "instance"; symbol?: string }): string {
    const symbolTag = _options.scope === "instance" && _options.symbol ? ` (${_options.symbol})` : "";
    const header = `[COMB] Combination bot – Telegram commands${symbolTag}`;
    const para = "\n";

    if (_options.scope === "general") {
      return [
        header,
        para,
        "/help — Show this list of commands.",
        para,
        "/chat_id — Show current chat id (Telegram global command).",
        para,
        "/fit_update — Short status: position, ROM, stops, filters, PnL.",
        para,
        "/full_update — Show a full status report.",
        para,
        "/pnl_graph — Render the PnL progression chart.",
        para,
        "/close_pos all|{SYMBOL} — Close position(s) \n(e.g. /close_pos all or /close_pos BTCUSDT).",
        para,
        "/virt_tm all|{SYMBOL} {num} [dynamic] — Virtual trail with multiplier {num} (must be lower than the current one). Static by default: placed once at the setup price and does not follow price. Add 'dynamic' to make it trail. Crossing it closes the position virtually. The trailing stop still clears the state \n(e.g. /virt_tm all 5, /virt_tm all 5 dynamic). 0 removes it. Cleared when position closes.",
        para,
        "/prevent_reopt_close all|{SYMBOL} [off?] — Keep an open position when reoptimization is due. The current trail multiplier is locked as a temp value until that position closes, and the new multiplier is used on the next position. off disables it.",
        para,
        "/set_margin all|{SYMBOL} percent_balance {percent} {equity} — Set MARGIN_TRADE_MODE=percent_balance. Next-entry size = percent% of paper equity \n(e.g. /set_margin all percent_balance 10 1000 → 100 USDT). Paper equity compounds on natural close, not virtual SL/TP.",
        para,
        "/set_margin all|{SYMBOL} fixed {usdt} — Set MARGIN_TRADE_MODE=fixed. Next-entry size is that USDT every trade. Balance resets to 10 × that amount and refills only up to that cap \n(e.g. /set_margin BTCUSDT fixed 150 → balance cap 1500). The symbol stops when the balance falls below the next-entry size.",
        para,
        "/set_leverage all|{SYMBOL} {newLeverage} — Set leverage \n(e.g. /set_leverage all 10 or /set_leverage BTCUSDT 15).",
        para,
        "/set_sl all|{SYMBOL} {percent} — Margin stop loss as % of margin \n(e.g. /set_sl all 60). 0 = disabled.",
        para,
        "/set_tp all|{SYMBOL} {percent} — Hard take profit as % of margin \n(e.g. /set_tp all 40). 0 = disabled.",
        para,
        "/set_partial_tp all|{SYMBOL} {amount} {sr_pct} {roc_pct} {readd_rom} [repeat|once] — Scale out {amount}% when live SR range and ROC hit, then re-add that slice when ROM from original entry falls to {readd_rom}% \n(e.g. /set_partial_tp all 50 1.2 0.6 20 repeat). roc_pct is percent (0.6 = 0.6%). off = disabled.",
        para,
        "/set_roc_filter all|{SYMBOL} {long_max} {short_max} — Too-strong ROC \n(e.g. /set_roc_filter all 0.6 0.6). 0 = unset that side's max.",
        para,
        "/set_roc_min_filter all|{SYMBOL} {long_min} {short_min} — Too-weak ROC \n(e.g. /set_roc_min_filter all 0.3 0.3). Match when rocHigh < min (long) or |rocLow| < min (short). 0 = unset that side's min.",
        para,
        "/set_roc_filter all|{SYMBOL} {long_min} {long_max} {short_min} {short_max} — Both min and max on the same filter \n(e.g. /set_roc_filter all 0.3 0.6 0.3 0.6).",
        para,
        "/set_sr_range_filter all|{SYMBOL} {min|off} {max|off} — Entry filter SR range % of support \n(e.g. /set_sr_range_filter all 0.5 2). off = unset that bound.",
        para,
        "/set_bad_entry_min_pnl all|{SYMBOL} {percent|off} — Virtual close only when candle-close uPnL (% of margin) is above this \n(e.g. /set_bad_entry_min_pnl all 10). off = skip the PnL gate. 0 means only when uPnL is positive.",
        para,
        "/set_mfe_pullback all|{SYMBOL} {percent} — Close when close uPnL ≤ MFE × percent/100. MFE uses candle high/low from 1m after entry. 100 = close as soon as gates pass. 0 = wait until close uPnL retraces to 0.",
        para,
        "/set_entry_filter_action all|{SYMBOL} virtual_close|skip_virtual_open — skip_virtual_open does not open on the exchange.",
        para,
        "/set_entry_filter_consolidation all|{SYMBOL} on|off — Require consolidation after breakout before a virtual close.",
        para,
        "/update_trail_cut {SYMBOL|ALL} {lock|cut} {percent} {min_mfe_pct} {stall_minutes} {max_roc_close_pct}",
        "lock = lock extreme, cut = shrink the trail multiplier. percent is 0–100. The close is always virtual.",
        "min_mfe_pct is the best open profit since entry. max_roc_close_pct can be negative. -1 disables a filter.",
        "Example: /update_trail_cut all lock 95 80 60 -0.1",
        "/update_trail_cut all off turns trail cut off.",
        para,
        "/add_symbol {symbol} {leverage} {margin} {N} {reoptimization_interval} {optimization_window} {minTrailMultiplier} {maxTrailMultiplier} {telegramChatID} [stopLoss] — Add and start a runtime-only symbol.",
        para,
        "/pause_symbol {SYMBOL} — Gracefully pause a symbol. An active position remains managed until resolved.",
        para,
        "/resume_symbol {SYMBOL} — Resume a symbol paused via /pause_symbol, or cancel a pending pause.",
        para,
        "/remove_symbol {SYMBOL} — Gracefully remove a symbol. An active position remains managed until resolved, then the instance is unregistered.",
        para,
        "/un_pnl — Show current unrealized PnL for all instances (one symbol per line).",
        para,
        "/reopt_ls — List all symbols with time until next reoptimization.",
        para,
        "/trigger_tools_rc all|{SYMBOL} — Start a trail-multiplier optimization run on the backtest dashboard using live instance params (start=runStart, end=now, optimization loop start from the instance, tag=RC_DD-MM-YYYY UTC).",
      ].join("\n");
    }

    return [
      header,
      para,
      "/help — Show this list of commands.",
      para,
      "/chat_id — Show current chat id (Telegram global command).",
      para,
      "/fit_update — Short status: position, ROM, stops, filters, PnL.",
        para,
        "/full_update — Show a full status report.",
      para,
      "/pnl_graph — Render the PnL progression chart.",
      para,
      "/close_pos — Close the active position for this bot instance (instance keeps running).",
      para,
      "/virt_tm {num} [dynamic] — Virtual trail with multiplier {num} (must be lower than the current one). Static by default: placed once at the setup price and does not follow price. Add 'dynamic' to make it trail. Crossing it closes the position virtually. The trailing stop still clears the state \n(e.g. /virt_tm 5, /virt_tm 5 dynamic). 0 removes it. Cleared when position closes.",
      para,
      "/prevent_reopt_close [off?] — Keep the open position when reoptimization is due. The current trail multiplier stays as a temp value until the position closes. The new multiplier is used on the next position. off disables it.",
      para,
      "Notes:",
      "",
      "• This is an instance channel. Commands act only on this symbol.",
      para,
      "• /close_pos closes the position; the instance continues running and waits for the next signal.",
      para,
      "• /set_margin (fixed vs percent_balance) is only available in the general channel.",
      para,
      "• /update_trail_cut is only available in the general channel.",
      "  /update_trail_cut {SYMBOL|ALL} {lock|cut} {percent} {min_mfe_pct} {stall_minutes} {max_roc_close_pct}",
      "  -1 disables a filter. /update_trail_cut {SYMBOL|ALL} off turns it off.",
    ].join("\n");
  }

  private isGeneralChat(chatId: string | number): boolean {
    return this.generalChatIdSet.has(String(chatId));
  }

  private findInstanceBySymbol(symbol: string): CombBotInstance | undefined {
    return this.instances.find((instance) => instance.symbol.toUpperCase() === symbol.trim().toUpperCase());
  }

  private async handleAddSymbolCommand(ctx: { chat?: { id: string | number }; text?: string }): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    if (!this.isGeneralChat(chatId)) {
      TelegramService.queueMsgPriority("Use /add_symbol in the general channel.", String(chatId));
      return;
    }

    const parts = (ctx.text ?? "").trim().split(/\s+/).filter(Boolean);
    const usage =
      "Usage: /add_symbol {symbol} {leverage} {margin} {N} {reoptimization_interval} {optimization_window} " +
      "{minTrailMultiplier} {maxTrailMultiplier} {telegramChatID} [stopLoss]";
    if (parts.length < 10 || parts.length > 11) {
      TelegramService.queueMsgPriority(usage, this.generalChatId);
      return;
    }

    const symbol = parts[1].toUpperCase();
    const leverage = Number(parts[2]);
    const margin = Number(parts[3]);
    const nSignal = Number(parts[4]);
    const updateIntervalMinutes = Number(parts[5]);
    const optimizationWindowMinutes = Number(parts[6]);
    const minTrailMultiplier = Number(parts[7]);
    const maxTrailMultiplier = Number(parts[8]);
    const telegramChatId = parts[9];
    const stopLoss = parts[10] === undefined ? undefined : Number(parts[10]);
    const hardTakeProfit = parts[11] === undefined ? undefined : Number(parts[11]);

    const errors: string[] = [];
    if (!Number.isInteger(leverage) || leverage <= 0) errors.push("leverage must be a positive integer");
    if (!Number.isFinite(margin) || margin <= 0) errors.push("margin must be a positive number");
    if (!Number.isInteger(nSignal) || nSignal <= 0) errors.push("N must be a positive integer");
    if (!Number.isFinite(updateIntervalMinutes) || updateIntervalMinutes <= 0) {
      errors.push("reoptimization_interval must be a positive number");
    }
    if (!Number.isFinite(optimizationWindowMinutes) || optimizationWindowMinutes <= 0) {
      errors.push("optimization_window must be a positive number");
    }
    if (!Number.isFinite(minTrailMultiplier) || minTrailMultiplier <= 0) {
      errors.push("minTrailMultiplier must be a positive number");
    }
    if (!Number.isFinite(maxTrailMultiplier) || maxTrailMultiplier <= 0) {
      errors.push("maxTrailMultiplier must be a positive number");
    }
    if (
      Number.isFinite(minTrailMultiplier) &&
      Number.isFinite(maxTrailMultiplier) &&
      minTrailMultiplier > maxTrailMultiplier
    ) {
      errors.push("minTrailMultiplier must be less than or equal to maxTrailMultiplier");
    }
    if (!/^-?\d+$/.test(telegramChatId)) errors.push("telegramChatID must be an integer chat ID");
    if (stopLoss !== undefined && (!Number.isFinite(stopLoss) || stopLoss < 0)) {
      errors.push("stopLoss must be 0 or a positive number");
    }
    if (hardTakeProfit !== undefined && (!Number.isFinite(hardTakeProfit) || hardTakeProfit < 0)) {
      errors.push("hardTakeProfit must be 0 or a positive number");
    }
    if (errors.length > 0) {
      TelegramService.queueMsgPriority(`Invalid /add_symbol arguments:\n- ${errors.join("\n- ")}\n\n${usage}`, this.generalChatId);
      return;
    }
    if (this.findInstanceBySymbol(symbol)) {
      TelegramService.queueMsgPriority(`Symbol ${symbol} already exists.`, this.generalChatId);
      return;
    }
    if (this.isGeneralChat(telegramChatId)) {
      TelegramService.queueMsgPriority("telegramChatID cannot be the general channel chat ID.", this.generalChatId);
      return;
    }
    if (this.chatIdToInstance.has(String(telegramChatId))) {
      TelegramService.queueMsgPriority("telegramChatID is already assigned to another symbol.", this.generalChatId);
      return;
    }

    try {
      const symbolInfo = await ExchangeService.getSymbolInfo(symbol);
      if (!symbolInfo) throw new Error("exchange returned no symbol information");
    } catch (error) {
      TelegramService.queueMsgPriority(
        `Cannot add ${symbol}: exchange symbol validation failed: ${error instanceof Error ? error.message : String(error)}`,
        this.generalChatId
      );
      return;
    }

    // Recheck after the asynchronous exchange lookup so concurrent commands cannot add duplicates.
    if (this.findInstanceBySymbol(symbol) || this.chatIdToInstance.has(String(telegramChatId))) {
      TelegramService.queueMsgPriority(`Cannot add ${symbol}: symbol or Telegram chat ID was registered concurrently.`, this.generalChatId);
      return;
    }

    TelegramService.queueMsgPriority(`✅ Add and starting new ${symbol}...`, this.generalChatId);

    const defaults = this.instances[0];
    const config: CombInstanceConfig = {
      SYMBOL: symbol,
      LEVERAGE: leverage,
      MARGIN: margin,
      MARGIN_TRADE_MODE: "fixed",
      TRIGGER_BUFFER_PERCENTAGE: defaults.triggerBufferPercentage,
      N_SIGNAL_AND_ATR_LENGTH: nSignal,
      UPDATE_INTERVAL_MINUTES: updateIntervalMinutes,
      OPTIMIZATION_WINDOW_MINUTES: optimizationWindowMinutes,
      TRAIL_BOUND_STEP_SIZE: defaults.trailBoundStepSize,
      TRAIL_MULTIPLIER_BOUNDS_MIN: minTrailMultiplier,
      TRAIL_MULTIPLIER_BOUNDS_MAX: maxTrailMultiplier,
      TELEGRAM_CHAT_ID: [telegramChatId],
      MARGIN_STOP_LOSS: stopLoss && stopLoss > 0 ? stopLoss : undefined,
      HARD_TAKE_PROFIT_PCT: hardTakeProfit && hardTakeProfit > 0 ? hardTakeProfit : undefined,
      PARTIAL_TP_AMOUNT_PERCENT: defaults.partialTpAmountPercent,
      PARTIAL_TP_SR_RANGE_PERCENT: defaults.partialTpSrRangePercent,
      PARTIAL_TP_ROC_THRESHOLD: defaults.partialTpRocThreshold,
      PARTIAL_TP_READD_ROM_PERCENT: defaults.partialTpReaddRomPercent,
      PARTIAL_TP_REPEAT_CYCLE: defaults.partialTpRepeatCycle,
      SCALE_IN_MIN_UNREALIZED_PNL_PERCENT: defaults.scaleInMinUnrealizedPnlPercent,
      SCALE_IN_MARGIN_PERCENT: defaults.scaleInMarginPercent,
      BAD_ENTRY_FILTERS: defaults.badEntryFilters,
      PREVENT_REOPT_CLOSE: defaults.preventReoptClose,
      TRAIL_CUT_PERCENT: defaults.trailCutPercent,
      TRAIL_CUT_MODE: defaults.trailCutMode,
      TRAIL_CUT_STALL_MINUTES: defaults.trailCutStallMinutes,
      TRAIL_CUT_MIN_MFE_PERCENT: defaults.trailCutMinMfePercent,
      TRAIL_CUT_MAX_ROC_CLOSE: defaults.trailCutMaxRocClose,
    };
    const instance = new CombBotInstance(config, this);
    this.registerInstance(instance);

    try {
      await this.startInstance(instance);
      TelegramService.queueMsgPriority(
        `✅ Added and started ${symbol} (BOT_${this.instances.length}). Configuration is runtime-only and will be lost on process restart.`,
        this.generalChatId
      );
      instance.queueMsg(`✅ ${symbol} was added at runtime from the general channel.`);
    } catch (error) {
      const reason = `runtime_add_initialization_failed: ${error instanceof Error ? error.message : String(error)}`;
      instance.stopInstance(reason);
      const mutex = this.instanceTransitionMutexes.get(instance)!;
      await mutex.acquire();
      try {
        await instance.currentState.onExit().catch(() => undefined);
        instance.currentState = instance.stoppedState;
        await instance.stoppedState.onEnter();
      } finally {
        mutex.release();
      }
      TelegramService.queueMsgPriority(
        `⚠️ ${symbol} was registered but could not start and is now stopped: ${reason}`,
        this.generalChatId
      );
    }
  }

  private handlePauseSymbolCommand(ctx: { chat?: { id: string | number }; text?: string }): void {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    if (!this.isGeneralChat(chatId)) {
      TelegramService.queueMsgPriority("Use /pause_symbol in the general channel.", String(chatId));
      return;
    }
    const parts = (ctx.text ?? "").trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 2) {
      TelegramService.queueMsgPriority("Usage: /pause_symbol {SYMBOL}", this.generalChatId);
      return;
    }
    const instance = this.findInstanceBySymbol(parts[1]);
    if (!instance) {
      TelegramService.queueMsgPriority(`Unknown symbol: ${parts[1]}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`, this.generalChatId);
      return;
    }
    if (instance.removeRequested) {
      TelegramService.queueMsgPriority(`${instance.symbol} is already waiting to be removed.`, this.generalChatId);
      return;
    }
    if (instance.isPausedByCommand || instance.pauseRequested) {
      TelegramService.queueMsgPriority(`${instance.symbol} is already ${instance.isPausedByCommand ? "paused" : "waiting to pause"}.`, this.generalChatId);
      return;
    }
    if (instance.isStopped) {
      TelegramService.queueMsgPriority(`${instance.symbol} is stopped by an internal/fatal condition and cannot be paused.`, this.generalChatId);
      return;
    }

    const result = instance.requestCommandPause();
    if (result === "paused") {
      instance.stateBus.emit(EEventBusEventType.StateChange, instance.stoppedState);
      TelegramService.queueMsgPriority(`⏸️ ${instance.symbol} is pausing now.`, this.generalChatId);
      instance.queueMsg(`⏸️ Pause requested for ${instance.symbol}.`);
      return;
    }
    TelegramService.queueMsgPriority(
      `⏳ Pause pending for ${instance.symbol}. Its active/in-flight position remains managed; the instance will pause when safe.`,
      this.generalChatId
    );
    instance.queueMsg(`⏳ Pause pending for ${instance.symbol}. No new entries will be started.`);
  }

  private handleResumeSymbolCommand(ctx: { chat?: { id: string | number }; text?: string }): void {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    if (!this.isGeneralChat(chatId)) {
      TelegramService.queueMsgPriority("Use /resume_symbol in the general channel.", String(chatId));
      return;
    }
    const parts = (ctx.text ?? "").trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 2) {
      TelegramService.queueMsgPriority("Usage: /resume_symbol {SYMBOL}", this.generalChatId);
      return;
    }
    const instance = this.findInstanceBySymbol(parts[1]);
    if (!instance) {
      TelegramService.queueMsgPriority(`Unknown symbol: ${parts[1]}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`, this.generalChatId);
      return;
    }

    if (instance.removeRequested) {
      TelegramService.queueMsgPriority(
        `${instance.symbol} is being removed and cannot be resumed. Wait for removal to finish, then use /add_symbol if needed.`,
        this.generalChatId
      );
      return;
    }

    const result = instance.resumeCommandPause();
    if (result === "not_paused") {
      TelegramService.queueMsgPriority(
        instance.isStopped
          ? `${instance.symbol} is stopped by an internal/fatal condition and cannot be resumed with /resume_symbol.`
          : `${instance.symbol} is already running.`,
        this.generalChatId
      );
      return;
    }
    if (result === "cancelled_pending") {
      TelegramService.queueMsgPriority(`▶️ Pending pause cancelled; ${instance.symbol} remains running.`, this.generalChatId);
      instance.queueMsg(`▶️ Pending pause cancelled for ${instance.symbol}.`);
      return;
    }
    TelegramService.queueMsgPriority(`▶️ Resuming ${instance.symbol}...`, this.generalChatId);
    instance.queueMsg(`▶️ Resume requested for ${instance.symbol}.`);
  }

  private shouldFinishRemove(instance: CombBotInstance): boolean {
    return (
      instance.removeRequested &&
      instance.isStopped &&
      !instance.currActivePosition &&
      !instance.isOpeningPosition
    );
  }

  private detachInstance(instance: CombBotInstance): void {
    this.instances = this.instances.filter((item) => item !== instance);
    for (const id of instance.telegramChatId) {
      this.chatIdToInstance.delete(String(id));
    }
    this.instanceTransitionMutexes.delete(instance);
    instance.disposeRuntimeResources();
  }

  private finishRemoveInstance(instance: CombBotInstance): void {
    if (!this.instances.includes(instance)) return;
    const remaining = this.instances.filter((item) => item !== instance).map((item) => item.symbol);
    instance.queueMsg(`🗑️ ${instance.symbol} was removed. This channel is no longer linked to a bot instance.`);
    TelegramService.queueMsgPriority(
      `🗑️ Removed ${instance.symbol}. Remaining: ${remaining.join(", ") || "(none)"}`,
      this.generalChatId
    );
    this.detachInstance(instance);
  }

  private handleRemoveSymbolCommand(ctx: { chat?: { id: string | number }; text?: string }): void {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    if (!this.isGeneralChat(chatId)) {
      TelegramService.queueMsgPriority("Use /remove_symbol in the general channel.", String(chatId));
      return;
    }
    const parts = (ctx.text ?? "").trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 2) {
      TelegramService.queueMsgPriority("Usage: /remove_symbol {SYMBOL}", this.generalChatId);
      return;
    }
    const instance = this.findInstanceBySymbol(parts[1]);
    if (!instance) {
      TelegramService.queueMsgPriority(`Unknown symbol: ${parts[1]}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`, this.generalChatId);
      return;
    }
    if (instance.removeRequested) {
      TelegramService.queueMsgPriority(
        `${instance.symbol} is already ${instance.isStopped ? "being removed" : "waiting to be removed"}.`,
        this.generalChatId
      );
      return;
    }
    const remainingKeepers = this.instances.filter((item) => item !== instance && !item.removeRequested);
    if (remainingKeepers.length === 0) {
      TelegramService.queueMsgPriority(
        `Cannot remove ${instance.symbol}: at least one symbol must remain. Add another symbol first, or keep this one.`,
        this.generalChatId
      );
      return;
    }

    const result = instance.requestCommandRemove();
    if (result === "pending") {
      TelegramService.queueMsgPriority(
        `⏳ Remove pending for ${instance.symbol}. Its active/in-flight position remains managed; the instance will be unregistered when safe.`,
        this.generalChatId
      );
      instance.queueMsg(`⏳ Remove pending for ${instance.symbol}. No new entries will be started.`);
      return;
    }

    if (instance.currentState === instance.stoppedState) {
      this.finishRemoveInstance(instance);
      return;
    }
    instance.stateBus.emit(EEventBusEventType.StateChange, instance.stoppedState);
    TelegramService.queueMsgPriority(`🗑️ ${instance.symbol} is being removed.`, this.generalChatId);
  }

  private registerTelegramHandlers(): void {
    TelegramService.appendTgCmdHandler(ETGCommand.Help, async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      if (this.isGeneralChat(chatId)) {
        TelegramService.queueMsgLongPriority(this.getHelpMessage({ scope: "general" }), this.generalChatId);
        return;
      }
      const bot = this.getInstanceByChatId(chatId);
      if (!bot) {
        TelegramService.queueMsg("Unknown channel. This chat is not linked to any bot.", String(chatId));
        return;
      }
      TelegramService.queueMsg(this.getHelpMessage({ scope: "instance", symbol: bot.symbol }), bot.telegramChatId);
    });

    TelegramService.appendTgCmdHandler(ETGCommand.FullUpdate, async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      if (this.isGeneralChat(chatId)) {
        try {
          const msg = await this.getGeneralFullUpdateMessage();
          TelegramService.queueMsgLongPriority(msg, this.generalChatId);
        } catch (err) {
          TelegramService.queueMsgPriority(`Failed to get general update: ${err instanceof Error ? err.message : String(err)}`, this.generalChatId);
        }
        return;
      }
      const bot = this.getInstanceByChatId(chatId);
      if (!bot) {
        TelegramService.queueMsg("Unknown channel. This chat is not linked to any bot.", String(chatId));
        return;
      }
      try {
        const msg = await bot.telegramHandler.getFullUpdateMessage();
        TelegramService.queueMsgPriority(msg, bot.telegramChatId);
      } catch (err) {
        TelegramService.queueMsg(`Failed to get update: ${err instanceof Error ? err.message : String(err)}`, String(chatId));
      }
    });

    TelegramService.appendTgCmdHandler("fit_update", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      try {
        if (this.isGeneralChat(chatId)) {
          TelegramService.queueMsgPriority(await this.getGeneralFitUpdateMessage(), this.generalChatId);
          return;
        }
        const bot = this.getInstanceByChatId(chatId);
        if (!bot) {
          TelegramService.queueMsg("Unknown channel. This chat is not linked to any bot.", String(chatId));
          return;
        }
        TelegramService.queueMsgPriority(await bot.telegramHandler.getFitUpdateMessage(), bot.telegramChatId);
      } catch (err) {
        TelegramService.queueMsg(`Failed to get update: ${err instanceof Error ? err.message : String(err)}`, String(chatId));
      }
    });

    TelegramService.appendTgCmdHandler("add_symbol", async (ctx) => {
      await this.handleAddSymbolCommand(ctx);
    });

    TelegramService.appendTgCmdHandler("pause_symbol", async (ctx) => {
      this.handlePauseSymbolCommand(ctx);
    });

    TelegramService.appendTgCmdHandler("resume_symbol", async (ctx) => {
      this.handleResumeSymbolCommand(ctx);
    });

    TelegramService.appendTgCmdHandler("remove_symbol", async (ctx) => {
      this.handleRemoveSymbolCommand(ctx);
    });

    TelegramService.appendTgCmdHandler("broadcast_open_position", async (ctx) => {
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);
      const symbol = parts[1];
      const side = parts[2];

      const msg: IOpenPositionMsgToCopyTrader = {
        id: generateRandomString(10),
        symbol,
        side: side ?? "BUY",
        msgType: "OPEN_POSITION",
        timestamp: Date.now(),
      }

      console.log("broadcast_open_position", msg);
      // this.combWsServerService.broadcastMsg(JSON.stringify(msg));
      // this.combMsgBrokerService.publishFanout(JSON.stringify(msg));
    });

    TelegramService.appendTgCmdHandler("broadcast_close_position", async (ctx) => {
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);
      const symbol = parts[1];

      const msg: IClosePositionMsgToCopyTrader = {
        id: generateRandomString(10),
        symbol,
        msgType: "CLOSE_POSITION",
        timestamp: Date.now(),
      }

      console.log("broadcast_close_position", msg);
      // this.combWsServerService.broadcastMsg(JSON.stringify(msg));
      // this.combMsgBrokerService.publishFanout(JSON.stringify(msg));
    });

    TelegramService.appendTgCmdHandler("pnl_graph", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      if (this.isGeneralChat(chatId)) {
        await this.handleGeneralPnlGraph();
        return;
      }
      const bot = this.getInstanceByChatId(chatId);
      if (!bot) {
        TelegramService.queueMsg("Unknown channel.", String(chatId));
        return;
      }
      await bot.telegramHandler.handlePnlGraph(ctx);
    });

    TelegramService.appendTgCmdHandler("restart", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      TelegramService.queueMsg("Restart command is disabled.", String(chatId));
    });

    TelegramService.appendTgCmdHandler("virt_tm", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const parseValue = (raw: string): number | null => {
        if (raw.toLowerCase() === "off") return 0;
        const value = Number(raw);
        return Number.isFinite(value) && value >= 0 ? value : null;
      };
      // Static unless explicitly "dynamic". null = unknown mode word.
      const parseDynamic = (raw: string | undefined): boolean | null => {
        if (raw == null) return false;
        const m = raw.toLowerCase();
        if (m === "dynamic" || m === "dyn") return true;
        if (m === "static") return false;
        return null;
      };

      if (this.isGeneralChat(chatId)) {
        const target = parts[1];
        const value = parts[2] != null ? parseValue(parts[2]) : null;
        const dynamic = parseDynamic(parts[3]);
        if (!target || value == null || dynamic == null) {
          TelegramService.queueMsgPriority(
            "Usage: /virt_tm all {num} [dynamic] or /virt_tm {SYMBOL} {num} [dynamic] (e.g. /virt_tm all 5). {num} must be lower than the current trail multiplier. Static by default (stays at the setup price); add 'dynamic' to make it follow price. 0 removes it.",
            this.generalChatId
          );
          return;
        }
        if (target.toLowerCase() === "all") {
          const targets = value === 0
            ? this.instances.filter((i) => i.virtualTrailMultiplier != null)
            : this.instances.filter((i) => i.currActivePosition && !i.justManuallyClosedBy);
          if (targets.length === 0) {
            TelegramService.queueMsgPriority(
              value === 0 ? "No instances have a virtual trail multiplier." : "No instances with live open position.",
              this.generalChatId
            );
            return;
          }
          const lines: string[] = [];
          for (const inst of targets) {
            const res = await inst.applyVirtualTrailFromTelegram(value, dynamic);
            lines.push(`${res.ok ? "✅" : "❌"} ${inst.symbol}: ${res.msg.split("\n")[0]}`);
          }
          TelegramService.queueMsgPriority(lines.join("\n"), this.generalChatId);
          return;
        }
        const inst = this.findInstanceBySymbol(target);
        if (!inst) {
          TelegramService.queueMsgPriority(
            `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
            this.generalChatId
          );
          return;
        }
        const res = await inst.applyVirtualTrailFromTelegram(value, dynamic);
        TelegramService.queueMsgPriority(`${res.ok ? "✅" : "❌"} ${inst.symbol}: ${res.msg}`, this.generalChatId);
        return;
      }

      const bot = this.getInstanceByChatId(chatId);
      if (!bot) {
        TelegramService.queueMsg("Unknown channel.", String(chatId));
        return;
      }
      const value = parts[1] != null ? parseValue(parts[1]) : null;
      const dynamic = parseDynamic(parts[2]);
      if (value == null || dynamic == null) {
        const cur = bot.virtualTrailMultiplier != null
          ? `${bot.virtualTrailMultiplier} (${bot.virtualTrailDynamic ? "dynamic" : "static"})`
          : "off";
        TelegramService.queueMsg(
          `Usage: /virt_tm {num} [dynamic] (e.g. /virt_tm 5). {num} must be lower than the current trail multiplier (${bot.getEffectiveTrailMultiplier()}). Static by default (stays at the setup price); add 'dynamic' to make it follow price. 0 removes it. Current: ${cur}.`,
          bot.telegramChatId
        );
        return;
      }
      await bot.applyVirtualTrailFromTelegram(value, dynamic);
    });

    TelegramService.appendTgCmdHandler("prevent_reopt_close", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const describe = (enabled: boolean) =>
        enabled
          ? "Prevent reopt close enabled. An open position stays open when reoptimization is due. Its current trail multiplier is locked as a temp value until that position closes. The new trail multiplier is used on the next position."
          : "Prevent reopt close disabled. The next reoptimization will close an open position before applying the new trail multiplier.";

      if (this.isGeneralChat(chatId)) {
        const target = parts[1];
        const mode = (parts[2] ?? "on").toLowerCase();
        if (!target || (mode !== "on" && mode !== "off")) {
          TelegramService.queueMsgPriority(
            "Usage: /prevent_reopt_close all|{SYMBOL} [off?] (e.g. /prevent_reopt_close all or /prevent_reopt_close BTCUSDT off)",
            this.generalChatId
          );
          return;
        }
        const enabled = mode === "on";
        if (target.toLowerCase() === "all") {
          if (this.instances.length === 0) {
            TelegramService.queueMsgPriority("No instances are running.", this.generalChatId);
            return;
          }
          for (const inst of this.instances) {
            inst.preventReoptClose = enabled;
            if (inst.telegramChatId) TelegramService.queueMsg(describe(enabled), inst.telegramChatId);
          }
          TelegramService.queueMsgPriority(
            `Prevent reopt close ${enabled ? "enabled" : "disabled"} for ${this.instances.map((inst) => inst.symbol).join(", ")}.`,
            this.generalChatId
          );
          return;
        }
        const inst = this.findInstanceBySymbol(target);
        if (!inst) {
          TelegramService.queueMsgPriority(
            `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
            this.generalChatId
          );
          return;
        }
        inst.preventReoptClose = enabled;
        const msg = `${inst.symbol}: ${describe(enabled)}`;
        TelegramService.queueMsgPriority(msg, this.generalChatId);
        if (inst.telegramChatId) TelegramService.queueMsg(describe(enabled), inst.telegramChatId);
        return;
      }

      const bot = this.getInstanceByChatId(chatId);
      if (!bot) {
        TelegramService.queueMsg("Unknown channel.", String(chatId));
        return;
      }
      const mode = (parts[1] ?? "on").toLowerCase();
      if (mode !== "on" && mode !== "off") {
        TelegramService.queueMsg("Usage: /prevent_reopt_close [off?]", bot.telegramChatId);
        return;
      }
      bot.preventReoptClose = mode === "on";
      TelegramService.queueMsg(describe(bot.preventReoptClose), bot.telegramChatId);
    });

    TelegramService.appendTgCmdHandler("set_margin", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);
      const setMarginUsage =
        "Usage (general channel):\n" +
        "/set_margin all|{SYMBOL} percent_balance {percent} {equity}\n" +
        "  MARGIN_TRADE_MODE=percent_balance. Next-entry size = percent% of paper equity.\n" +
        "  Example: /set_margin all percent_balance 10 1000 → 10% of 1000 = 100 USDT per trade.\n" +
        "/set_margin all|{SYMBOL} fixed {usdt}\n" +
        "  MARGIN_TRADE_MODE=fixed. Next-entry size = usdt every trade.\n" +
        "  Balance resets to 10 × usdt and refills only up to that cap.\n" +
        "  The symbol stops when the balance falls below the next-entry size.\n" +
        "  Example: /set_margin BTCUSDT fixed 150 → balance cap 1500.";

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority(
          "Use /set_margin in the general channel (not this instance chat).\n" + setMarginUsage,
          String(chatId)
        );
        return;
      }

      const target = parts[1];
      const modeRaw = parts[2]?.toLowerCase();
      if (!target || !modeRaw) {
        TelegramService.queueMsgPriority(setMarginUsage, this.generalChatId);
        return;
      }
      if (modeRaw !== "percent_balance" && modeRaw !== "fixed") {
        TelegramService.queueMsgPriority(
          `MARGIN_TRADE_MODE must be percent_balance or fixed.\n${setMarginUsage}`,
          this.generalChatId
        );
        return;
      }
      const mode = modeRaw as CombTradeMarginMode;

      let config:
        | { mode: "fixed"; margin: number }
        | { mode: "percent_balance"; percent: number; equity: number };
      if (mode === "fixed") {
        if (parts.length !== 4) {
          TelegramService.queueMsgPriority(
            `fixed (MARGIN_TRADE_MODE) takes exactly one USDT amount. Do not pass paper equity.\n${setMarginUsage}`,
            this.generalChatId
          );
          return;
        }
        const margin = Number(parts[3]);
        if (!Number.isFinite(margin) || margin <= 0) {
          TelegramService.queueMsgPriority("fixed next-entry size must be a positive USDT amount.", this.generalChatId);
          return;
        }
        config = { mode: "fixed", margin };
      } else {
        if (parts.length !== 5) {
          TelegramService.queueMsgPriority(
            `percent_balance (MARGIN_TRADE_MODE) requires {percent} and {equity} (paper equity).\n${setMarginUsage}`,
            this.generalChatId
          );
          return;
        }
        const percent = Number(parts[3]);
        const equity = Number(parts[4]);
        if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
          TelegramService.queueMsgPriority(
            "percent_balance percent must be > 0 and ≤ 100 (share of paper equity used as next-entry size).",
            this.generalChatId
          );
          return;
        }
        if (!Number.isFinite(equity) || equity <= 0) {
          TelegramService.queueMsgPriority(
            "percent_balance equity must be a positive USDT paper-equity amount.",
            this.generalChatId
          );
          return;
        }
        config = { mode: "percent_balance", percent, equity };
      }

      const applyToInstance = async (inst: CombBotInstance): Promise<void> => {
        inst.applyTradeMarginConfig(config);
        const slNote =
          inst.currActivePosition && inst.isMarginStopLossEnabled()
            ? "Stop-loss price recalculated for the open position."
            : "";
        const sizeNote = inst.currActivePosition
          ? "Open position size is unchanged; new next-entry size applies to the next trade only."
          : "";
        const extra = [slNote, sizeNote].filter(Boolean).join("\n");
        if (inst.telegramChatId) {
          TelegramService.queueMsg(
            `📐 Trade margin updated for ${inst.symbol}\n${inst.formatEquityStatus()}${extra ? `\n${extra}` : ""}`,
            inst.telegramChatId
          );
        }
        if (inst.currActivePosition) {
          await inst.refreshChartAndTrailingLevels();
        }
      };

      const describeConfig =
        config.mode === "fixed"
          ? `MARGIN_TRADE_MODE=fixed, next-entry size ${config.margin} USDT, balance reset to ${config.margin * 10} USDT (profits refill up to that cap)`
          : `MARGIN_TRADE_MODE=percent_balance, next-entry size ${config.percent}% of paper equity ${config.equity} USDT (compounding ON)`;

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(
          `Updating trade margin on all instances (${symbolsStr}).\n${describeConfig}`,
          this.generalChatId
        );
        for (const inst of this.instances) {
          await applyToInstance(inst);
        }
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      await applyToInstance(inst);
      TelegramService.queueMsgPriority(
        `📐 Trade margin updated for ${inst.symbol}\n${inst.formatEquityStatus()}`,
        this.generalChatId
      );
    });

    TelegramService.appendTgCmdHandler("set_leverage", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_leverage in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const valueStr = parts[2];
      if (!target || valueStr === undefined) {
        TelegramService.queueMsgPriority(
          "Usage: /set_leverage all {newLeverage} or /set_leverage {SYMBOL} {newLeverage} (e.g. /set_leverage all 10).",
          this.generalChatId
        );
        return;
      }
      const value = Number(valueStr);
      if (!Number.isInteger(value) || value <= 0) {
        TelegramService.queueMsgPriority("newLeverage must be a positive integer.", this.generalChatId);
        return;
      }

      const applyToInstance = async (inst: CombBotInstance): Promise<boolean> => {
        const previous = inst.leverage;
        let appliedOnExchange = false;
        try {
          ({ appliedOnExchange } = await inst.applyLeverage(value));
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          TelegramService.queueMsgPriority(
            `Failed to set leverage for ${inst.symbol} to X${value}: ${errMsg}`,
            this.generalChatId
          );
          if (inst.telegramChatId) {
            TelegramService.queueMsg(
              `Failed to set leverage for ${inst.symbol} to X${value}: ${errMsg}`,
              inst.telegramChatId
            );
          }
          return false;
        }
        const tpNote =
          inst.currActivePosition && inst.isHardTakeProfitEnabled()
            ? " Hard take-profit price recalculated for the open position."
            : "";
        const exchangeNote = appliedOnExchange
          ? " Applied on the exchange immediately."
          : " Open position kept at current exchange leverage; new leverage will be applied after close (before the next entry).";
        if (inst.telegramChatId) {
          TelegramService.queueMsg(
            `Leverage updated for ${inst.symbol}: X${previous} → X${inst.leverage}.${exchangeNote}${tpNote}`,
            inst.telegramChatId
          );
        }
        if (inst.currActivePosition) {
          await inst.refreshChartAndTrailingLevels();
        }
        return true;
      };

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(
          `Setting leverage to X${value} on all instances (${symbolsStr}).`,
          this.generalChatId
        );
        for (const inst of this.instances) {
          await applyToInstance(inst);
        }
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      const ok = await applyToInstance(inst);
      if (ok) {
        TelegramService.queueMsgPriority(
          `Leverage updated for ${inst.symbol}: X${inst.leverage}.`,
          this.generalChatId
        );
      }
    });

    TelegramService.appendTgCmdHandler("set_sl", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_sl in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const valueStr = parts[2];
      if (!target || valueStr === undefined) {
        TelegramService.queueMsgPriority(
          "Usage: /set_sl all {percent} or /set_sl {SYMBOL} {percent} (e.g. /set_sl all 60). 0 = disabled.",
          this.generalChatId
        );
        return;
      }
      const value = Number(valueStr);
      if (!Number.isFinite(value) || value < 0) {
        TelegramService.queueMsgPriority("Percent must be a non-negative number.", this.generalChatId);
        return;
      }

      const applyToInstance = async (inst: CombBotInstance): Promise<void> => {
        inst.applyMarginStopLossPercent(value);
        const status = inst.formatMarginStopLossStatus();
        if (inst.telegramChatId) {
          TelegramService.queueMsg(
            value === 0
              ? `Margin stop loss disabled for ${inst.symbol}.`
              : `${status} for ${inst.symbol}.${inst.currActivePosition ? " Recalculated for open position." : ""}`,
            inst.telegramChatId
          );
        }
        if (inst.currActivePosition) {
          await inst.refreshChartAndTrailingLevels();
        }
      };

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(
          value === 0
            ? `Margin stop loss disabled on all instances (${symbolsStr}).`
            : `Setting margin stop loss to ${value}% of margin on all instances (${symbolsStr}).`,
          this.generalChatId
        );
        for (const inst of this.instances) {
          await applyToInstance(inst);
        }
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      await applyToInstance(inst);
      TelegramService.queueMsgPriority(
        value === 0
          ? `Margin stop loss disabled for ${inst.symbol}.`
          : `${inst.formatMarginStopLossStatus()} for ${inst.symbol}.`,
        this.generalChatId
      );
    });

    const handleSetTp = async (ctx: { chat?: { id: string | number }; text?: string }) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);
      const cmd = (parts[0] || "/set_tp").replace(/^\//, "").toLowerCase();

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority(`Use /${cmd} in the general channel.`, String(chatId));
        return;
      }

      const target = parts[1];
      const valueStr = parts[2];
      if (!target || valueStr === undefined) {
        TelegramService.queueMsgPriority(
          `Usage: /${cmd} all {percent} or /${cmd} {SYMBOL} {percent} (e.g. /set_tp all 40). 0 = disabled.`,
          this.generalChatId
        );
        return;
      }
      const value = Number(valueStr);
      if (!Number.isFinite(value) || value < 0) {
        TelegramService.queueMsgPriority("Percent must be a non-negative number.", this.generalChatId);
        return;
      }

      const applyToInstance = async (inst: CombBotInstance): Promise<void> => {
        inst.applyHardTakeProfitPercent(value);
        const status = inst.formatHardTakeProfitStatus();
        if (inst.telegramChatId) {
          TelegramService.queueMsg(
            value === 0
              ? `Hard take profit disabled for ${inst.symbol}.`
              : `${status} for ${inst.symbol}.${inst.currActivePosition ? " Recalculated for open position." : ""}`,
            inst.telegramChatId
          );
        }
        if (inst.currActivePosition) {
          await inst.refreshChartAndTrailingLevels();
        }
      };

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(
          value === 0
            ? `Hard take profit disabled on all instances (${symbolsStr}).`
            : `Setting hard take profit to ${value}% of margin on all instances (${symbolsStr}).`,
          this.generalChatId
        );
        for (const inst of this.instances) {
          await applyToInstance(inst);
        }
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      await applyToInstance(inst);
      TelegramService.queueMsgPriority(
        value === 0
          ? `Hard take profit disabled for ${inst.symbol}.`
          : `${inst.formatHardTakeProfitStatus()} for ${inst.symbol}.`,
        this.generalChatId
      );
    };
    TelegramService.appendTgCmdHandler("set_tp", handleSetTp);
    TelegramService.appendTgCmdHandler("set_htp", handleSetTp);

    TelegramService.appendTgCmdHandler("set_partial_tp", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_partial_tp in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const amountStr = parts[2];
      const srStr = parts[3];
      const rocStr = parts[4];
      const readdStr = parts[5];
      const repeatStr = parts[6];
      const usage =
        "Usage: /set_partial_tp all {amount} {sr_pct} {roc_pct} {readd_rom} [repeat|once] or /set_partial_tp {SYMBOL} ... (e.g. /set_partial_tp all 50 1.2 0.6 20 repeat). roc_pct is percent (0.6 = 0.6%). off = disabled.";
      if (!target || amountStr === undefined) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }
      const disabling = amountStr.toLowerCase() === "off" || (amountStr === "0" && srStr === undefined);
      let update: {
        amountPercent: number;
        srRangePercent: number;
        rocThreshold: number;
        readdRomPercent: number;
        repeatCycle: boolean;
      } | null = null;
      if (!disabling) {
        if (srStr === undefined || rocStr === undefined || readdStr === undefined) {
          TelegramService.queueMsgPriority(usage, this.generalChatId);
          return;
        }
        const amount = Number(amountStr);
        const srRange = Number(srStr);
        const rocPct = Number(rocStr);
        const readdRom = Number(readdStr);
        const repeatCycle = repeatStr == null || repeatStr.toLowerCase() !== "once";
        const valid =
          Number.isFinite(amount) &&
          amount > 0 &&
          amount <= 100 &&
          Number.isFinite(srRange) &&
          srRange > 0 &&
          Number.isFinite(rocPct) &&
          rocPct > 0 &&
          Number.isFinite(readdRom) &&
          readdRom > 0;
        if (!valid) {
          TelegramService.queueMsgPriority(
            "amount must be 1–100. sr_pct, roc_pct, and readd_rom must be greater than 0. Use off to disable.",
            this.generalChatId
          );
          return;
        }
        update = {
          amountPercent: amount,
          srRangePercent: srRange,
          rocThreshold: rocPct / 100,
          readdRomPercent: readdRom,
          repeatCycle,
        };
      }

      const applyToInstance = async (inst: CombBotInstance): Promise<void> => {
        inst.applyPartialTakeProfit(update);
        const status = inst.formatPartialTakeProfitStatus();
        if (inst.telegramChatId) {
          TelegramService.queueMsg(
            disabling
              ? `Partial take profit disabled for ${inst.symbol}.`
              : `${inst.symbol}\n${status}${inst.currActivePosition ? "\nRecalculated for open position." : ""}`,
            inst.telegramChatId
          );
        }
        if (inst.currActivePosition) {
          await inst.refreshChartAndTrailingLevels();
        }
      };

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(
          disabling
            ? `Partial take profit disabled on all instances (${symbolsStr}).`
            : `Setting partial TP SR+ROC on all instances (${symbolsStr}).`,
          this.generalChatId
        );
        for (const inst of this.instances) {
          await applyToInstance(inst);
        }
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      await applyToInstance(inst);
      TelegramService.queueMsgPriority(
        disabling
          ? `Partial take profit disabled for ${inst.symbol}.`
          : `${inst.symbol}\n${inst.formatPartialTakeProfitStatus()}`,
        this.generalChatId
      );
    });

    const rocFilterUsage =
      "Usage: /set_roc_filter all {long_max} {short_max} (too strong) or /set_roc_filter all {long_min} {long_max} {short_min} {short_max}. /set_roc_min_filter all {long_min} {short_min} sets too-weak only. 0 unsets that bound.";

    const applyRocFilterToTarget = (
      target: string,
      apply: (inst: CombBotInstance) => void,
      allMessage: string,
    ): void => {
      if (target.toLowerCase() === "all") {
        TelegramService.queueMsgPriority(allMessage, this.generalChatId);
        for (const inst of this.instances) apply(inst);
        return;
      }
      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      apply(inst);
      TelegramService.queueMsgPriority(`${inst.symbol}\n${inst.formatBadEntryStatus()}`, this.generalChatId);
    };

    const notifyRocStatus = (inst: CombBotInstance): void => {
      if (inst.telegramChatId) {
        TelegramService.queueMsg(`${inst.symbol}\n${inst.formatBadEntryStatus()}`, inst.telegramChatId);
      }
    };

    const parseNonNegativePct = (raw: string): number | null => {
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };

    const rocMinBelowMax = (minPct: number, maxPct: number): boolean => {
      if (!(minPct > 0) || !(maxPct > 0)) return true;
      return minPct < maxPct;
    };

    TelegramService.appendTgCmdHandler("set_roc_filter", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_roc_filter in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const a = parts[2];
      const b = parts[3];
      const c = parts[4];
      const d = parts[5];
      if (!target || a === undefined || b === undefined || (c !== undefined) !== (d !== undefined)) {
        TelegramService.queueMsgPriority(rocFilterUsage, this.generalChatId);
        return;
      }

      if (c !== undefined && d !== undefined) {
        const longMin = parseNonNegativePct(a);
        const longMax = parseNonNegativePct(b);
        const shortMin = parseNonNegativePct(c);
        const shortMax = parseNonNegativePct(d);
        if (longMin == null || longMax == null || shortMin == null || shortMax == null) {
          TelegramService.queueMsgPriority("ROC min/max values must be non-negative numbers.", this.generalChatId);
          return;
        }
        if (!rocMinBelowMax(longMin, longMax) || !rocMinBelowMax(shortMin, shortMax)) {
          TelegramService.queueMsgPriority("ROC min must be below ROC max on each side.", this.generalChatId);
          return;
        }
        applyRocFilterToTarget(
          target,
          (inst) => {
            inst.applyBadEntryRocMinFilter(longMin, shortMin);
            inst.applyBadEntryRocFilter(longMax, shortMax);
            notifyRocStatus(inst);
          },
          `Setting ROC min/max (long ${longMin}%–${longMax}%, short ${shortMin}%–${shortMax}%) on all instances (${this.instances.map((i) => i.symbol).join(", ")}).`,
        );
        return;
      }

      const longMax = parseNonNegativePct(a);
      const shortMax = parseNonNegativePct(b);
      if (longMax == null || shortMax == null) {
        TelegramService.queueMsgPriority("Both long_max and short_max must be non-negative numbers.", this.generalChatId);
        return;
      }
      applyRocFilterToTarget(
        target,
        (inst) => {
          inst.applyBadEntryRocFilter(longMax, shortMax);
          notifyRocStatus(inst);
        },
        longMax === 0 && shortMax === 0
          ? `ROC max filter unset on all instances (${this.instances.map((i) => i.symbol).join(", ")}).`
          : `Setting ROC max filter (long ${longMax}%, short ${shortMax}%) on all instances (${this.instances.map((i) => i.symbol).join(", ")}).`,
      );
    });

    TelegramService.appendTgCmdHandler("set_roc_min_filter", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_roc_min_filter in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const longStr = parts[2];
      const shortStr = parts[3];
      if (!target || longStr === undefined || shortStr === undefined) {
        TelegramService.queueMsgPriority(
          "Usage: /set_roc_min_filter all {long_min} {short_min} or /set_roc_min_filter {SYMBOL} {long_min} {short_min} (e.g. /set_roc_min_filter all 0.3 0.3). 0 = unset that side's min.",
          this.generalChatId
        );
        return;
      }
      const longMin = parseNonNegativePct(longStr);
      const shortMin = parseNonNegativePct(shortStr);
      if (longMin == null || shortMin == null) {
        TelegramService.queueMsgPriority("Both long_min and short_min must be non-negative numbers.", this.generalChatId);
        return;
      }
      applyRocFilterToTarget(
        target,
        (inst) => {
          const filter = inst.badEntryFilters[0];
          const longMaxPct = filter?.longHighThreshold != null ? filter.longHighThreshold * 100 : 0;
          const shortMaxPct = filter?.shortLowThreshold != null ? Math.abs(filter.shortLowThreshold) * 100 : 0;
          if (!rocMinBelowMax(longMin, longMaxPct) || !rocMinBelowMax(shortMin, shortMaxPct)) {
            TelegramService.queueMsgPriority(
              `ROC min must be below ROC max for ${inst.symbol}.`,
              this.generalChatId
            );
            return;
          }
          inst.applyBadEntryRocMinFilter(longMin, shortMin);
          notifyRocStatus(inst);
        },
        longMin === 0 && shortMin === 0
          ? `ROC min filter unset on all instances (${this.instances.map((i) => i.symbol).join(", ")}).`
          : `Setting ROC min filter (long ${longMin}%, short ${shortMin}%) on all instances (${this.instances.map((i) => i.symbol).join(", ")}).`,
      );
    });

    TelegramService.appendTgCmdHandler("set_bad_entry_min_pnl", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const usage =
        "Usage: /set_bad_entry_min_pnl all {percent|off} or /set_bad_entry_min_pnl {SYMBOL} {percent|off} (e.g. /set_bad_entry_min_pnl all 10). off = consolidation alone. 0 means only when uPnL is positive. Negatives are allowed.";

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_bad_entry_min_pnl in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const valueRaw = parts[2];
      if (!target || valueRaw === undefined) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }

      const turningOff = valueRaw.toLowerCase() === "off";
      const percent = turningOff ? undefined : Number(valueRaw);
      if (!turningOff && (percent == null || !Number.isFinite(percent))) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }

      const applyToInstance = (inst: CombBotInstance): void => {
        inst.applyBadEntryMinUnrealizedPnlPercent(percent);
        if (inst.telegramChatId) {
          TelegramService.queueMsg(`${inst.symbol}\n${inst.formatBadEntryStatus()}`, inst.telegramChatId);
        }
      };

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(
          turningOff
            ? `Bad-entry min uPnL off on all instances (${symbolsStr}). Consolidation alone can close.`
            : `Setting bad-entry min uPnL to >${percent}% of margin on all instances (${symbolsStr}).`,
          this.generalChatId
        );
        for (const inst of this.instances) applyToInstance(inst);
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      applyToInstance(inst);
      TelegramService.queueMsgPriority(`${inst.symbol}\n${inst.formatBadEntryStatus()}`, this.generalChatId);
    });

    const applyEntryFilterToTarget = (
      target: string,
      apply: (inst: CombBotInstance) => void,
      allMessage: string,
    ): void => {
      const notify = (inst: CombBotInstance): void => {
        apply(inst);
        if (inst.telegramChatId) {
          TelegramService.queueMsg(`${inst.symbol}\n${inst.formatBadEntryStatus()}`, inst.telegramChatId);
        }
      };
      if (target.toLowerCase() === "all") {
        TelegramService.queueMsgPriority(allMessage, this.generalChatId);
        for (const inst of this.instances) notify(inst);
        return;
      }
      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      notify(inst);
      TelegramService.queueMsgPriority(`${inst.symbol}\n${inst.formatBadEntryStatus()}`, this.generalChatId);
    };

    TelegramService.appendTgCmdHandler("set_sr_range_filter", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const usage =
        "Usage: /set_sr_range_filter all|{SYMBOL} {min|off} {max|off} (e.g. /set_sr_range_filter all 0.5 2).";
      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_sr_range_filter in the general channel.", String(chatId));
        return;
      }
      const target = parts[1];
      const minRaw = parts[2];
      const maxRaw = parts[3];
      if (!target || minRaw === undefined || maxRaw === undefined) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }
      const parseBound = (raw: string): number | undefined | "invalid" => {
        if (raw.toLowerCase() === "off") return undefined;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) return "invalid";
        return n;
      };
      const minPercent = parseBound(minRaw);
      const maxPercent = parseBound(maxRaw);
      if (minPercent === "invalid" || maxPercent === "invalid") {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }
      if (minPercent != null && maxPercent != null && maxPercent < minPercent) {
        TelegramService.queueMsgPriority("max SR range must be ≥ min SR range.", this.generalChatId);
        return;
      }
      applyEntryFilterToTarget(
        target,
        (inst) => inst.applyBadEntrySrRangeFilter(minPercent, maxPercent),
        `Setting SR range filter (min ${minPercent ?? "off"}, max ${maxPercent ?? "off"}) on all instances.`,
      );
    });

    TelegramService.appendTgCmdHandler("set_mfe_pullback", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const usage = "Usage: /set_mfe_pullback all|{SYMBOL} {percent} (0–100).";
      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_mfe_pullback in the general channel.", String(chatId));
        return;
      }
      const target = parts[1];
      const percent = Number(parts[2]);
      if (!target || parts[2] === undefined || !Number.isFinite(percent) || percent < 0 || percent > 100) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }
      applyEntryFilterToTarget(
        target,
        (inst) => inst.applyBadEntryMfePullbackPercent(percent),
        `Setting MFE pullback to ${percent}% on all instances.`,
      );
    });

    TelegramService.appendTgCmdHandler("set_entry_filter_action", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const usage = "Usage: /set_entry_filter_action all|{SYMBOL} virtual_close|skip_virtual_open";
      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_entry_filter_action in the general channel.", String(chatId));
        return;
      }
      const target = parts[1];
      const actionRaw = parts[2]?.trim().toLowerCase();
      if (
        !target ||
        (actionRaw !== "virtual_close" && actionRaw !== "skip_virtual_open")
      ) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }
      applyEntryFilterToTarget(
        target,
        (inst) => inst.applyBadEntryAction(actionRaw),
        `Setting entry filter action to ${actionRaw} on all instances.`,
      );
    });

    TelegramService.appendTgCmdHandler("set_entry_filter_consolidation", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const usage = "Usage: /set_entry_filter_consolidation all|{SYMBOL} on|off";
      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /set_entry_filter_consolidation in the general channel.", String(chatId));
        return;
      }
      const target = parts[1];
      const flag = parts[2]?.trim().toLowerCase();
      if (!target || (flag !== "on" && flag !== "off")) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }
      applyEntryFilterToTarget(
        target,
        (inst) => inst.applyBadEntryRequireConsolidation(flag === "on"),
        `Setting entry-filter consolidation ${flag} on all instances.`,
      );
    });

    TelegramService.appendTgCmdHandler("update_trail_cut", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
      const usage =
        "Usage: /update_trail_cut {SYMBOL|ALL} {lock|cut} {percent} {min_mfe_pct} {stall_minutes} {max_roc_close_pct}\n" +
        "lock = lock extreme, cut = cut multiplier. The close is always virtual.\n" +
        "-1 disables a filter. max_roc_close_pct can be negative.\n" +
        "/update_trail_cut all off turns trail cut off.\n" +
        "Example: /update_trail_cut all lock 95 80 60 -0.1";

      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /update_trail_cut in the general channel.", String(chatId));
        return;
      }

      const target = parts[1];
      const modeRaw = parts[2];
      if (target && modeRaw?.toLowerCase() === "off") {
        const turnOff = async (inst: CombBotInstance): Promise<void> => {
          inst.disableTrailCut();
          if (inst.telegramChatId) {
            TelegramService.queueMsg(`Trail cut off for ${inst.symbol}.`, inst.telegramChatId);
          }
          if (inst.currActivePosition) {
            await inst.refreshChartAndTrailingLevels();
          }
        };
        if (target.toLowerCase() === "all") {
          const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
          TelegramService.queueMsgPriority(`Trail cut off on all instances (${symbolsStr}).`, this.generalChatId);
          for (const inst of this.instances) await turnOff(inst);
          return;
        }
        const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
        if (!inst) {
          TelegramService.queueMsgPriority(
            `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
            this.generalChatId
          );
          return;
        }
        await turnOff(inst);
        TelegramService.queueMsgPriority(`Trail cut off for ${inst.symbol}.`, this.generalChatId);
        return;
      }

      const percentRaw = parts[3];
      const mfeRaw = parts[4];
      const stallMinutesRaw = parts[5];
      const maxRocRaw = parts[6];
      if (!target || !modeRaw || percentRaw === undefined || mfeRaw === undefined || stallMinutesRaw === undefined || maxRocRaw === undefined) {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }

      const mode = modeRaw.toLowerCase() === "lock" ? "extreme" : modeRaw.toLowerCase() === "cut" ? "multiplier" : undefined;
      const percent = Number(percentRaw);
      const mfe = parseTrailCutTrigger(mfeRaw, true);
      const stallMinutes = parseTrailCutTrigger(stallMinutesRaw, false);
      const maxRoc = parseTrailCutSignedTrigger(maxRocRaw);
      if (!mode || !Number.isFinite(percent) || percent <= 0 || percent >= 100 || mfe === "invalid" || stallMinutes === "invalid" || maxRoc === "invalid") {
        TelegramService.queueMsgPriority(usage, this.generalChatId);
        return;
      }

      const applyToInstance = async (inst: CombBotInstance): Promise<void> => {
        inst.applyTrailCutConfig({
          mode,
          percent,
          stallMinutes: stallMinutes ?? undefined,
          minMfePercent: mfe ?? undefined,
          maxRocClose: maxRoc == null ? undefined : maxRoc / 100,
        });
        if (inst.telegramChatId) {
          TelegramService.queueMsg(`${inst.formatTrailCutStatus()} for ${inst.symbol}.`, inst.telegramChatId);
        }
        if (inst.currActivePosition) {
          await inst.refreshChartAndTrailingLevels();
        }
      };

      if (target.toLowerCase() === "all") {
        const symbolsStr = this.instances.map((i) => i.symbol).join(", ");
        TelegramService.queueMsgPriority(`Updating trail cut on all instances (${symbolsStr}).`, this.generalChatId);
        for (const inst of this.instances) {
          await applyToInstance(inst);
        }
        return;
      }

      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      await applyToInstance(inst);
      TelegramService.queueMsgPriority(`${inst.formatTrailCutStatus()} for ${inst.symbol}.`, this.generalChatId);
    });

    TelegramService.appendTgCmdHandler("close_pos", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const rawText = ctx.text || "";
      const parts = rawText.trim().split(/\s+/).filter(Boolean);
      const target = parts[1];

      // Instance channel: /close_pos (no args) closes this instance
      if (!this.isGeneralChat(chatId)) {
        const bot = this.getInstanceByChatId(chatId);
        if (!bot) {
          TelegramService.queueMsg("Unknown channel.", String(chatId));
          return;
        }
        await bot.telegramHandler.handleClosePositionCommand();
        return;
      }

      // General channel: /close_pos all or /close_pos {SYMBOL}
      if (!target) {
        TelegramService.queueMsgPriority("Usage: /close_pos all or /close_pos {SYMBOL} (e.g. /close_pos BTCUSDT)", this.generalChatId);
        return;
      }
      if (target.toLowerCase() === "all") {
        TelegramService.queueMsgPriority(`Sending close command to all (${this.instances.length}) instances...`, this.generalChatId);
        for (const inst of this.instances) {
          inst.telegramHandler.handleClosePositionCommand();
        }
        TelegramService.queueMsgPriority("All positions closed. Instances continue running.", this.generalChatId);
        return;
      }
      const inst = this.instances.find((i) => i.symbol.toUpperCase() === target.toUpperCase());
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      TelegramService.queueMsgPriority(`Sending close command to ${inst.symbol}...`, this.generalChatId);
      await inst.telegramHandler.handleClosePositionCommand();
      TelegramService.queueMsgPriority(`Close command sent for ${inst.symbol}.`, this.generalChatId);
    });

    TelegramService.appendTgCmdHandler("restart_all", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      TelegramService.queueMsg("Restart command is disabled.", String(chatId));
    });

    TelegramService.appendTgCmdHandler("un_pnl", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /un_pnl in the general channel.", String(chatId));
        return;
      }
      try {
        const lines: string[] = ["Current strategy unrealized PnL (USDT):", ""];
        let totalUnrealizedPnl = 0;
        let totalBufferedUnrealizedPnl = 0;
        for (const inst of this.instances) {
          const pos = inst.currActivePosition;
          if (!pos) {
            lines.push(`${inst.symbol} - No open position\n`);
            continue;
          }
          const ltpPrice = await ExchangeService.getLTPPrice(inst.symbol);
          const pnl = calc_UnrealizedPnl(pos, ltpPrice);
          const bufferedLtpPrice =
            pos.side === "long" ? ltpPrice * 0.999 : ltpPrice * 1.001;
          const bufferedUnrealizedPnL = calc_UnrealizedPnl(pos, bufferedLtpPrice);
          if (!inst.justManuallyClosedBy) {
            totalUnrealizedPnl += pnl;
            totalBufferedUnrealizedPnl += bufferedUnrealizedPnL;
          }
          const icon = pnl >= 0 ? "🟩" : "🟥";
          const side = pos.side.toUpperCase();
          const lastNetPnl = inst.lastNetPnl;
          const closingIndicator = inst.justManuallyClosedBy ? formatCombJustManuallyClosedIndicator(inst.justManuallyClosedBy, lastNetPnl) + "\n" : "";
          lines.push(
            `${inst.symbol} (${side === "LONG" ? "🟢" : "🔴"} ${side}) - ${icon} ${pnl.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT\n${closingIndicator}\n`
          );
        }
        const instancesWithOpenPosition = this.instances.filter(
          (i) => i.currActivePosition && !i.justManuallyClosedBy
        );
        if (instancesWithOpenPosition.length > 0) {
          const totalIcon = totalUnrealizedPnl >= 0 ? "🟩" : "🟥";
          const bufferedIcon = totalBufferedUnrealizedPnl >= 0 ? "🟩" : "🟥";
          const symbolsStr = instancesWithOpenPosition.map((i) => i.symbol).join(", ");
          lines.push(
            "",
            `--- Total (open positions only: ${symbolsStr}) ---`,
            `Total unrealized PnL: ${totalIcon} ${totalUnrealizedPnl.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`,
            `Total buffered unrealized PnL: ${bufferedIcon} ${totalBufferedUnrealizedPnl.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`,
            "",
            `Note: Closed positions are not included in the total unrealized PnL.`
          );
        }
        TelegramService.queueMsgLongPriority(lines.join("\n"), this.generalChatId);
      } catch (err) {
        TelegramService.queueMsgPriority(`Failed to get unrealized PnL: ${err instanceof Error ? err.message : String(err)}`, this.generalChatId);
      }
    });

    TelegramService.appendTgCmdHandler("reopt_ls", async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      if (!this.isGeneralChat(chatId)) {
        TelegramService.queueMsgPriority("Use /reopt_ls in the general channel.", String(chatId));
        return;
      }
      const now = Date.now();
      const lines: string[] = ["[COMB] Reoptimization due in:", ""];
      for (const inst of this.instances) {
        const remainingMs = getCombNextOptimizationRemainingMs(
          inst.lastOptimizationAtMs,
          inst.updateIntervalMinutes,
          now
        );
        const nextStr = formatDurationAsHoursMinutes(Math.floor(remainingMs / 1000));
        lines.push(`${inst.symbol} – ${nextStr}`);
      }
      TelegramService.queueMsgLongPriority(lines.join("\n"), this.generalChatId);
    });

    TelegramService.appendTgCmdHandler("trigger_tools_rc", async (ctx) => {
      await this.handleTriggerToolsRcCommand(ctx);
    });
  }

  private async handleTriggerToolsRcCommand(ctx: { chat?: { id: string | number }; text?: string }): Promise<void> {
    const chatId = ctx.chat?.id;
    if (chatId === undefined) return;
    const usage = "Usage: /trigger_tools_rc all|{SYMBOL} (e.g. /trigger_tools_rc all or /trigger_tools_rc BTCUSDT)";

    if (!this.isGeneralChat(chatId)) {
      TelegramService.queueMsgPriority("Use /trigger_tools_rc in the general channel.", String(chatId));
      return;
    }

    const parts = (ctx.text || "").trim().split(/\s+/).filter(Boolean);
    const target = parts[1];
    if (!target) {
      TelegramService.queueMsgPriority(usage, this.generalChatId);
      return;
    }

    let targets: CombBotInstance[];
    if (target.toLowerCase() === "all") {
      targets = [...this.instances];
      if (targets.length === 0) {
        TelegramService.queueMsgPriority("No instances are running.", this.generalChatId);
        return;
      }
    } else {
      const inst = this.findInstanceBySymbol(target);
      if (!inst) {
        TelegramService.queueMsgPriority(
          `Unknown symbol: ${target}. Available: ${this.instances.map((i) => i.symbol).join(", ")}`,
          this.generalChatId
        );
        return;
      }
      targets = [inst];
    }

    const tag = formatToolsRcTag();
    const symbolsStr = targets.map((i) => i.symbol).join(", ");
    TelegramService.queueMsgPriority(
      `🧪 Triggering tools RC run(s) tag=${tag} for ${symbolsStr}...`,
      this.generalChatId
    );

    const lines: string[] = [`[COMB] Tools RC results (tag=${tag}):`, ""];
    const now = new Date();
    for (const inst of targets) {
      try {
        const body = buildToolsRcRunRequest(inst, now);
        const created = await BacktestDashboardService.createTrailMultiplierOptimizationRun(body);
        lines.push(`✅ ${inst.symbol} — run ${created.id} (${created.status})`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lines.push(`❌ ${inst.symbol} — ${message}`);
      }
    }
    TelegramService.queueMsgLongPriority(lines.join("\n"), this.generalChatId);
  }

  async startMakeMoney(): Promise<void> {
    this.queueGeneralMessage(`🚀 Starting Combination Bot for ${this.instances.length} instance(s)`);
    // await this.startCopyTradingServices();

    console.log("[COMB] Starting", this.instances.length, "instance(s)");

    if (this.instances.length > 0) {
      const startBal = await this.instances[0].combUtils.getExchTotalUsdtBalance();
      this.startQuoteBalanceBn = startBal;
      console.log(
        `[COMB] General bot startQuoteBalance=${startBal.decimalPlaces(8, BigNumber.ROUND_HALF_UP).toFixed(8)} USDT`
      );
      for (let i = 0; i < this.instances.length; i++) {
        const inst = this.instances[i];
        const posInfo = inst.currActivePosition
          ? `${inst.currActivePosition.side} @ ${inst.currActivePosition.avgPrice} size=${inst.currActivePosition.size} liq=${inst.currActivePosition.liquidationPrice ?? "N/A"}`
          : "no position";
        console.log(`[COMB] Bot ${i + 1} (${inst.symbol}) position: ${posInfo}`);
      }
    }

    for (const instance of this.instances) {
      await this.startInstance(instance);
    }

    const fullMessage = await this.getGeneralFullUpdateMessage();
    const botListLines = this.instances.map((inst, i) => `Bot ${i + 1}: ${inst.symbol}`).join("\n");
    const accountEnd = fullMessage.indexOf("\n\n", fullMessage.indexOf("=== ACCOUNT ==="));
    const startupMessage =
      fullMessage.slice(0, accountEnd + 2) +
      "=== BOTS ===\n" +
      botListLines +
      "\n\n" +
      fullMessage.slice(accountEnd + 2);
    this.queueGeneralMessage(startupMessage);
  }
}

export default CombinationBot;
