import ExchangeService from "@/services/exchange-service/exchange-service";
import BigNumber from "bignumber.js";
import { getRunDuration } from "@/utils/maths.util";
import { formatFeeAwarePnLLine, getPositionDetailMsg } from "@/utils/strings.util";
import { generatePnLProgressionChart } from "@/utils/image-generator.util";
import { withRetries, isTransientError } from "./comb-retry";
import { EEventBusEventType } from "@/utils/event-bus.util";
import type CombBotInstance from "./comb-bot-instance";
import { formatDurationAsHoursMinutes, getCombNextOptimizationRemainingMs } from "./comb-utils";
import { formatCombJustManuallyClosedIndicator } from "./comb-candle-watcher";
import { calc_UnrealizedPnl } from "@/utils/maths.util";
import { exitReasonText, fmtMinutes, fmtSignedPct } from "./comb-msg-format";

function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

class CombTelegramHandler {
  constructor(private bot: CombBotInstance) { }

  private getFeeSummary() {
    const m = this.bot.getLastTradeMetrics();
    const net = m.netPnl;
    if ([m.grossPnl, m.feeEstimate, net].every((v) => typeof v !== "number" || !Number.isFinite(v))) return undefined;
    return { grossPnl: m.grossPnl, feeEstimate: m.feeEstimate, netPnl: net };
  }

  private formatLastTradeSummary(): string {
    const m = this.bot.getLastTradeMetrics();
    const fee = this.getFeeSummary();
    const feeLine = fee ? formatFeeAwarePnLLine(fee) : formatFeeAwarePnLLine();
    return `Last closed position ID: ${m.closedPositionId ?? "N/A"}\n${feeLine}`;
  }

  async getFullUpdateDetailsMsg(): Promise<string> {
    if (this.bot.removeRequested) {
      return this.bot.isStopped
        ? "Instance is being removed."
        : "Remove pending; active position remains managed until its strategy state is resolved.";
    }
    if (this.bot.isPausedByCommand) return "Instance is paused by command.";
    if (this.bot.pauseRequested) return "Pause pending; active position remains managed until its strategy state is resolved.";
    if (this.bot.isStopped) return `Instance stopped: ${this.bot.stopReason ?? "unknown reason"}.`;
    if (this.bot.currentState === this.bot.startingState) return "Bot in starting state.";
    if (this.bot.currentState === this.bot.waitForSignalState) return "Waiting for entry signal.";
    if (this.bot.currentState === this.bot.waitForResolveState) {
      const position = await withRetries(() => ExchangeService.getPosition(this.bot.symbol), { label: "[COMB] getPosition", retries: 3, minDelayMs: 2000, isTransientError, onRetry: (o) => console.warn(o.label, o.error) }) || this.bot.currActivePosition;
      return `Waiting for resolve.\n${position ? getPositionDetailMsg(position, { feeSummary: this.getFeeSummary() }) : ""}`;
    }
    return "State details unavailable.";
  }

  async getFullUpdateMessage(): Promise<string> {
    const nowMs = Date.now();
    const totalProfit = new BigNumber(this.bot.totalActualCalculatedProfit);
    const runStart = this.bot.runStartTs ?? new Date();
    const { runDurationDisplay } = getRunDuration(runStart);
    const avgSlippage = this.bot.numberOfTrades > 0 ? new BigNumber(this.bot.slippageAccumulation).div(this.bot.numberOfTrades).toFixed(5) : "0";

    return `
=== GENERAL ===
Run ID: ${this.bot.runId}
Run start: ${runStart.toISOString()}
Symbol: ${this.bot.symbol}
Leverage: X${this.bot.leverage}
${this.bot.formatEquityStatus()}
${this.bot.formatMarginStopLossStatus()}
${this.bot.formatHardTakeProfitStatus()}
${this.bot.formatPartialTakeProfitStatus()}
${this.bot.formatScaleInStatus()}
${this.bot.formatBadEntryStatus()}
${this.bot.formatTrailCutStatus()}
Buffer: ${this.bot.triggerBufferPercentage}%

=== PARAMS ===
N Signal: ${this.bot.nSignal}
Trailing ATR length: ${this.bot.trailingAtrLength}
Optimization window: ${this.bot.optimizationWindowMinutes} min
Update interval: ${this.bot.updateIntervalMinutes} min
Trail multiplier bounds: ${this.bot.trailMultiplierBounds.min} - ${this.bot.trailMultiplierBounds.max} | Step size: ${this.bot.trailBoundStepSize}
Current trail multiplier: ${this.bot.currTrailMultiplier}
Last optimized: ${this.bot.lastOptimizationAtMs > 0 ? toIso(this.bot.lastOptimizationAtMs + 1000) : "N/A"}
Next reoptimization in: ${formatDurationAsHoursMinutes(Math.floor(getCombNextOptimizationRemainingMs(this.bot.lastOptimizationAtMs, this.bot.updateIntervalMinutes, nowMs) / 1000))}
${this.bot.formatPreventReoptStatus()}${this.bot.temporaryTrailMultiplier != null ? `\nTemporary trail multiplier: ${this.bot.temporaryTrailMultiplier}` : ""}${this.bot.virtualTrailMultiplier != null ? `\nVirtual trail multiplier: ${this.bot.virtualTrailMultiplier} (${this.bot.virtualTrailDynamic ? "dynamic" : "static"})` : ""}

=== DETAILS ===
${await this.getFullUpdateDetailsMsg()}${this.bot.justManuallyClosedBy ? "\n" + formatCombJustManuallyClosedIndicator(this.bot.justManuallyClosedBy, this.bot.lastNetPnl) : ""}

=== PnL ===
Run time: ${runDurationDisplay}
Calculated profit: ${this.bot.totalActualCalculatedProfit.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} USDT
Total profit: ${totalProfit.gte(0) ? "🟩" : "🟥"} ${totalProfit.toNumber().toLocaleString("en-US")} USDT
Note: Entry fee not yet calculated until position is closed. and also Funding/interest is ignored in calculated profit, so wallet balance can differ even with correct fees.

=== LAST TRADE ===
${this.formatLastTradeSummary()}

=== SLIPPAGE ===
Slippage accumulation: ${this.bot.slippageAccumulation} pip(s)
Number of trades: ${this.bot.numberOfTrades}
Average slippage: ~${new BigNumber(avgSlippage).gt(0) ? "🟥" : "🟩"} ${avgSlippage} pip(s)
`;
  }

  /** Compact status (/fit_update): the few lines that matter right now. */
  async getFitUpdateMessage(): Promise<string> {
    const b = this.bot;
    const money = (v: number) =>
      `${v >= 0 ? "🟩 +" : "🟥 "}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const lines: string[] = [];
    const pos = b.currActivePosition;

    if (b.isStopped) {
      lines.push(`⛔ ${b.symbol} · stopped: ${b.stopReason ?? "unknown"}`);
    } else if (b.isPausedByCommand) {
      lines.push(`⏸️ ${b.symbol} · paused`);
    } else if (!pos) {
      const trig = (v: number | null) => (v != null ? v.toLocaleString("en-US", { maximumFractionDigits: b.pricePrecision }) : "n/a");
      lines.push(`⏳ ${b.symbol} · waiting for a breakout`);
      lines.push(`Long above ${trig(b.longTrigger)} · short below ${trig(b.shortTrigger)}`);
    } else if (b.justManuallyClosedBy || pos.marginMode === "virtual") {
      const noOrder = b.justManuallyClosedBy === "skip_virtual_open" || b.justManuallyClosedBy === "minority_prevention";
      const how = noOrder
          ? `no exchange order (${exitReasonText(b.justManuallyClosedBy)})`
          : `exchange closed by ${exitReasonText(b.justManuallyClosedBy === "close_pos" ? "close_command" : b.justManuallyClosedBy)}${b.lastNetPnl != null ? ` (${money(b.lastNetPnl)} USDT)` : ""}`;
      const trail = b.trailingStopTargets && b.trailingStopTargets.side === pos.side ? b.trailingStopTargets.bufferedLevel.toFixed(b.pricePrecision) : "pending";
      lines.push(`👻 ${b.symbol} ${pos.side.toUpperCase()} · ${how}`);
      lines.push(`Following the breakout virtually until trail ${trail}; no new entry before that`);
    } else {
      const ltp = await ExchangeService.getLTPPrice(b.symbol).catch(() => NaN);
      const held = b.lastEntryTime > 0 ? fmtMinutes(Math.max(1, Math.round((Date.now() - b.lastEntryTime) / 60_000))) : "?";
      const rom = Number.isFinite(ltp) ? b.romFromEntry(ltp) : null;
      const upnl = Number.isFinite(ltp) ? calc_UnrealizedPnl(pos, ltp) : null;
      lines.push(`📈 ${b.symbol} ${pos.side.toUpperCase()} · held ${held}`);
      lines.push(
        `Entry ${b.positionEntryPrice(pos)} · now ${Number.isFinite(ltp) ? ltp : "n/a"}` +
          (rom != null ? ` · ROM ${fmtSignedPct(rom)}` : "") +
          (upnl != null ? ` · ${money(upnl)} USDT` : ""),
      );
      const trail = b.trailingStopTargets && b.trailingStopTargets.side === pos.side ? b.trailingStopTargets.bufferedLevel.toFixed(b.pricePrecision) : null;
      const stops = [
        b.currStopLossPrice != null ? `SL ${b.currStopLossPrice}` : null,
        trail ? `trail ${trail}${b.formatExpectedPnl(Number(trail))}` : null,
        b.trailCutTightened ? "✂️ trail cut ON" : null,
      ].filter(Boolean);
      if (stops.length) lines.push(stops.join(" · "));
      const filters = b.formatEntryFilterLiveStatus();
      if (filters) lines.push(filters.replace(/^Entry filters: /, "Filters: "));
      const extras = [
        b.isScaleInEnabled() ? b.formatScaleInStatus(true) : "",
        b.isPartialTakeProfitEnabled() ? b.formatPartialTakeProfitStatus(undefined, true) : "",
      ].filter(Boolean);
      if (extras.length) lines.push(extras.join("\n"));
    }

    const reoptIn = formatDurationAsHoursMinutes(
      Math.floor(getCombNextOptimizationRemainingMs(b.lastOptimizationAtMs, b.updateIntervalMinutes, Date.now()) / 1000),
    );
    const mult =
      b.temporaryTrailMultiplier != null && pos
        ? `×${b.temporaryTrailMultiplier} (kept; next ×${b.trailingStopMultiplier})`
        : `×${b.getEffectiveTrailMultiplier()}`;
    lines.push(`Trail ${mult} · reopt in ${reoptIn} · keep on reopt ${b.preventReoptClose ? "ON" : "OFF"}`);
    const last = b.getLastTradeMetrics().netPnl;
    lines.push(
      `PnL ${money(b.totalActualCalculatedProfit)} USDT · ${b.numberOfTrades} trades` +
        (typeof last === "number" && Number.isFinite(last) ? ` · last ${money(last)}` : ""),
    );
    return lines.join("\n");
  }

  async handlePnlGraph(ctx: { text?: string }): Promise<void> {
    if (this.bot.pnlHistory.length === 0) {
      this.bot.queueMsgPriority("No PnL history recorded yet.");
      return;
    }
    const history = this.bot.pnlHistory;
    const chartHistory = history.map((e) => ({ timestamp: e.timestampMs, totalPnL: e.totalPnL }));
    const originTs = this.bot.runStartTs?.getTime() ?? chartHistory[0].timestamp;
    if (chartHistory[0].totalPnL !== 0 || chartHistory[0].timestamp > originTs) {
      chartHistory.unshift({ timestamp: Math.min(originTs, chartHistory[0].timestamp), totalPnL: 0 });
    }
    try {
      const img = await generatePnLProgressionChart(chartHistory);
      this.bot.queueMsgPriority(img);
      this.bot.queueMsgPriority(`📈 Full PnL chart sent. Points used: ${history.length}/${history.length}.`);
    } catch (error) {
      this.bot.queueMsgPriority(`⚠️ Failed to generate full PnL chart: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async handleClosePositionCommand(): Promise<void> {
    try {
      if (this.bot.justManuallyClosedBy) {
        this.bot.queueMsgPriority(`Position for ${this.bot.symbol} was already closed via ${this.bot.justManuallyClosedBy}. Not doing anything..`);
        return;
      }
      if (this.bot.isStopped) {
        this.bot.queueMsgPriority(`Instance is already stopped for ${this.bot.symbol}. Use /restart to start it again.`);
        return;
      }

      await this.bot.virtualClosePosition("close_command");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("No active position")) {
        this.bot.queueMsgPriority(`No active position for ${this.bot.symbol}. State unchanged.`);
        return;
      }
      this.bot.queueMsgPriority(`❌ Failed to close position for ${this.bot.symbol}: ${msg}`);
    }
  }

  async handleRestartCommand(): Promise<void> {
    if (!this.bot.isStopped) {
      this.bot.queueMsgPriority(`Instance is already running for ${this.bot.symbol}.`);
      return;
    }

    if (this.bot.currActivePosition) {
      this.bot.queueMsgPriority(
        `Cannot restart because a cached active position exists (id=${this.bot.currActivePosition.id}). ` +
        `Use /close_pos first or clear the position state.`
      );
      return;
    }

    this.bot.isStopped = false;
    this.bot.stopReason = undefined;
    this.bot.stopAtMs = undefined;
    this.bot.queueMsgPriority(`🔄 Restarting instance for ${this.bot.symbol}...`);
    this.bot.stateBus.emit(EEventBusEventType.StateChange, this.bot.startingState);
  }
}

export default CombTelegramHandler;
