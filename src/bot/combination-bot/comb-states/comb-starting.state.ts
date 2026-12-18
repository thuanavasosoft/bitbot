import { EEventBusEventType } from "@/utils/event-bus.util";
import ExchangeService from "@/services/exchange-service/exchange-service";
import { withRetries, isTransientError } from "../comb-retry";
import type CombBotInstance from "../comb-bot-instance";

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

class CombStartingState {
  constructor(private bot: CombBotInstance) { }

  private async _ensureMarginAvailable() {
    this.bot.syncTradeMarginFromEquity();
    const bal = await this.bot.combUtils.getExchFreeUsdtBalance();
    if (bal.lt(this.bot.margin)) throw new Error(`Exchange balance ${bal} < margin ${this.bot.margin}`);
  }

  private async _loadSymbolInfo(): Promise<void> {
    this.bot.symbolInfo = await withRetries(
      () => ExchangeService.getSymbolInfo(this.bot.symbol),
      {
        label: "[COMB] getSymbolInfo",
        retries: 5,
        minDelayMs: 5000,
        isTransientError,
        onRetry: ({ attempt, delayMs, error, label }) =>
          console.warn(`${label} retrying (attempt=${attempt}, delayMs=${delayMs}):`, error),
      }
    );
    this.bot.pricePrecision = this.bot.symbolInfo?.pricePrecision ?? 0;
    this.bot.tickSize = Math.pow(10, -this.bot.pricePrecision);
  }

  async onEnter() {
    console.log(`[COMB] CombStartingState onEnter symbol=${this.bot.symbol} runId=${this.bot.runId}`);
    await Promise.all([
      this._ensureMarginAvailable(),
      (async () => {
        this.bot.queueMsg(`Updating leverage of ${this.bot.symbol} to X${this.bot.leverage}...`);
        await ExchangeService.setLeverage(this.bot.symbol, this.bot.leverage);
        await ExchangeService.setMarginMode(this.bot.symbol, "isolated");
        this.bot.queueMsg("Leverage and isolated (exchange) margin type updated successfully");
      })(),
      this._loadSymbolInfo(),
    ]);
    if (this.bot.currTrailMultiplier === undefined) {
      await this.bot.combUtils.updateCurrTrailMultiplier();
      if (this.bot.currTrailMultiplier !== undefined) {
        this.bot.trailingStopMultiplier = this.bot.currTrailMultiplier;
        const intervalMs = this.bot.updateIntervalMinutes * 60_000;
        const nextOptimizationMs = this.bot.lastOptimizationAtMs + intervalMs + 1000;
        const scheduleOrigin =
          this.bot.optimizationLoopStartTimeMs != null
            ? `\nSchedule origin: ${toIso(this.bot.optimizationLoopStartTimeMs)}\nLast aligned slot: ${toIso(this.bot.lastOptimizationAtMs)}`
            : "";
        this.bot.queueMsg(
          `🧠 Initial optimization complete\n` +
          `Trailing ATR Length: ${this.bot.trailingAtrLength} (fixed)\n` +
          `Trailing Multiplier: ${this.bot.trailingStopMultiplier}\n` +
          `Next optimization: ${toIso(nextOptimizationMs)}` +
          scheduleOrigin
        );
      }
    }
    this.bot.startOptimizationLoop();
    if (!this.bot.combCandleWatcher.isCandleWatcherStarted) {
      void this.bot.combCandleWatcher.startWatchingCandles().catch((err) => {
        console.error("[COMB] Candle watcher crashed:", err);
        this.bot.queueMsg(`⚠️ Candle watcher crashed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    if (!this.bot.runStartTs) this.bot.runStartTs = new Date();
    this.bot.queueMsg("⚙️ Starting Combination Bot (instance)");
    const msg = `
🟢 COMB BOT INSTANCE STARTED
Start time: ${toIso(this.bot.runStartTs.getTime())}
Symbol: ${this.bot.symbol}
Leverage: X${this.bot.leverage}
${this.bot.formatEquityStatus()}
Trigger buffer percentage: ${this.bot.triggerBufferPercentage}%
${this.bot.formatMarginStopLossStatus()}
${this.bot.formatHardTakeProfitStatus()}
${this.bot.formatBadEntryStatus()}
${this.bot.formatPartialTakeProfitStatus()}
${this.bot.formatScaleInStatus()}
${this.bot.formatTrailCutStatus()}
${this.bot.formatPreventReoptStatus()}

Optimization window: ${this.bot.optimizationWindowMinutes} minutes
Update interval: ${this.bot.updateIntervalMinutes} minutes

N signal: ${this.bot.nSignal}
Trailing ATR length: ${this.bot.trailingAtrLength} (fixed)
Trail multiplier bounds: ${this.bot.trailMultiplierBounds.min} to ${this.bot.trailMultiplierBounds.max}
Current trail multiplier: ${this.bot.trailingStopMultiplier}

Current PnL: ${this.bot.totalActualCalculatedProfit >= 0 ? "🟩" : "🟥"} ${this.bot.totalActualCalculatedProfit.toFixed(4)} USDT
`;
    this.bot.queueMsg(msg);
    this.bot.stateBus.emit(EEventBusEventType.StateChange);
  }

  async onExit() {
    console.log(`[COMB] CombStartingState onExit symbol=${this.bot.symbol}`);
  }
}

export default CombStartingState;
