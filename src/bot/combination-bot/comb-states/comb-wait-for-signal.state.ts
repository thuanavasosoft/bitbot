import ExchangeService from "@/services/exchange-service/exchange-service";
import { TPositionSide } from "@/services/exchange-service/exchange-type";
import { getPositionDetailMsg } from "@/utils/strings.util";
import BigNumber from "bignumber.js";
import { EEventBusEventType } from "@/utils/event-bus.util";
import type CombBotInstance from "../comb-bot-instance";
import { matchingBadEntryFilters } from "../comb-bad-entry-filters";
import { describeEntryValues } from "../comb-msg-format";

type EntryGuardResult = {
  allowed: boolean;
  release: () => void;
  blockedCounts?: { long: number; short: number };
  blockedActivePositionsText?: string;
  blockedReason?: string;
};

class CombWaitForSignalState {
  private ltpListenerRemover?: () => void;
  private entryCooldownNoticeBoundaryMs?: number;
  private lastEquityDepletedNoticeAtMs = 0;

  constructor(private bot: CombBotInstance) { }

  private isPositionNotDetectedError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const msg = error.message || "";
    return msg.includes("Position not detected within") || msg.includes("Position not detected");
  }

  async onEnter() {
    this.bot.queueMsg(`🔜 Waiting for entry signal - monitoring price for breakout...`);
    this.entryCooldownNoticeBoundaryMs = undefined;
    this.ltpListenerRemover = ExchangeService.hookTradeListener(this.bot.symbol, (trade) => {
      void this._handlePriceUpdate(trade.price);
    });
  }

  private async _handlePriceUpdate(price: number) {
    try {
      if (
        this.bot.stopIfFixedBankrollBelowMargin() ||
        (this.bot.longTrigger === null && this.bot.shortTrigger === null) ||
        this.bot.currActivePosition ||
        this.bot.isOpeningPosition ||
        this.bot.pauseRequested ||
        this.bot.removeRequested ||
        this.bot.isStopped
      ) return;
      const nowMs = Date.now();
      const priceNum = new BigNumber(price);

      const longCross = this.bot.longTrigger !== null && priceNum.gte(this.bot.longTrigger);
      const shortCross = this.bot.shortTrigger !== null && priceNum.lte(this.bot.shortTrigger);

      const entryAllowedAt = this.bot.nextEntryAllowedAtMs;
      if (entryAllowedAt != null && nowMs < entryAllowedAt) {
        if ((longCross || shortCross) && this.entryCooldownNoticeBoundaryMs !== entryAllowedAt) {
          this.entryCooldownNoticeBoundaryMs = entryAllowedAt;
          const side = longCross ? "LONG" : "SHORT";
          const trigger = longCross ? this.bot.longTrigger : this.bot.shortTrigger;
          this.bot.queueMsg(
            `⏳ Entry blocked until the next minute (:00) after the last position closed\n` +
            `Symbol: ${this.bot.symbol}\n` +
            `Side: ${side}\n` +
            `Price: ${price}\n` +
            `Trigger: ${trigger}\n` +
            `Entry allowed at: ${new Date(entryAllowedAt).toISOString()}`
          );
        }
        return;
      }
      if (this.bot.lastExitTime > 0 && this.bot.lastSRUpdateTime <= this.bot.lastExitTime) return;
      let shouldEnter = false;
      let posDir: TPositionSide | null = null;
      if (this.bot.longTrigger !== null && priceNum.gte(this.bot.longTrigger)) {
        shouldEnter = true;
        posDir = "long";
      } else if (this.bot.shortTrigger !== null && priceNum.lte(this.bot.shortTrigger)) {
        shouldEnter = true;
        posDir = "short";
      }
      if (shouldEnter && posDir) {
        const entryMatches = matchingBadEntryFilters(
          this.bot.badEntryFilters,
          this.bot.lastSignalResult,
          posDir,
        );
        if (entryMatches.some((f) => f.action === "skip_virtual_open")) {
          this.bot.isOpeningPosition = true;
          try {
            const triggerTs = Date.now();
            const triggerLevel = posDir === "long" ? this.bot.longTrigger : this.bot.shortTrigger;
            await this.bot.activateDummyPosition({
              requestedSide: posDir,
              price,
              trigger: triggerLevel,
              triggerTs,
              closedBy: "skip_virtual_open",
            });
            this.bot.lastEntrySignal = this.bot.lastSignalResult;
            this.bot.stateBus.emit(EEventBusEventType.StateChange);
          } finally {
            this.bot.isOpeningPosition = false;
          }
          return;
        }
        this.bot.syncTradeMarginFromEquity();
        if (this.bot.isEquitySizingEnabled() && !(this.bot.margin > 0)) {
          const now = Date.now();
          if (now - this.lastEquityDepletedNoticeAtMs > 60_000) {
            this.lastEquityDepletedNoticeAtMs = now;
            this.bot.queueMsg(
              `⛔ Entry skipped: paper equity depleted (MARGIN_TRADE_MODE: percent_balance).\n` +
              `Paper equity: ${this.bot.equity} USDT → next-entry size ${this.bot.margin} USDT.\n` +
              `In the general channel use /set_margin ${this.bot.symbol} percent_balance {percent} {equity}, or /set_margin ${this.bot.symbol} fixed {usdt}.`
            );
          }
          return;
        }
        this.ltpListenerRemover?.();
        this.bot.isOpeningPosition = true;
        const triggerTs = Date.now();
        const entryCandleOpenMs = Math.floor(triggerTs / 60_000) * 60_000;
        const triggerLevel = posDir === "long" ? this.bot.longTrigger : this.bot.shortTrigger;
        let entryGuard: EntryGuardResult | undefined;
        try {
          entryGuard = await this.bot.combinationBot.beginMinorityProtectedEntry(posDir);
          if (!entryGuard.allowed) {
            this.bot.activateDummyPosition({
              requestedSide: posDir,
              price,
              trigger: triggerLevel,
              triggerTs,
              activePositionsText: entryGuard.blockedActivePositionsText,
              blockedReason: entryGuard.blockedReason,
            });
            this.bot.stateBus.emit(EEventBusEventType.StateChange);
            return;
          }

          // A pause may arrive while the minority-entry guard is being acquired.
          // Do not place a new order once the pause has been requested.
          if (this.bot.pauseRequested || this.bot.removeRequested) return;

          const budget = new BigNumber(this.bot.margin).times(this.bot.leverage).toFixed(2, BigNumber.ROUND_DOWN);
          console.log(`[COMB] waitForSignal entryTrigger symbol=${this.bot.symbol} side=${posDir} price=${price} trigger=${triggerLevel}`);
          this.bot.queueMsg(
            posDir === "long"
              ? `📈 Long entry trigger: Price ${price} >= Long Trigger ${triggerLevel}`
              : `📉 Short entry trigger: Price ${price} <= Short Trigger ${triggerLevel}`
          );
          this.bot.queueMsg(`✨️ Opening ${posDir} position`);
          let position;
          try {
            position = await this.bot.orderExecutor.triggerOpenSignal(posDir, budget);
          } catch (error) {
            if (this.isPositionNotDetectedError(error)) {
              const errMsg = error instanceof Error ? error.message : String(error);
              const clientOrderId = this.bot.lastOpenClientOrderId ?? "N/A";
              const reason = `no_position_detected: ${errMsg}`;
              this.bot.stopInstance(reason);
              for (let i = 0; i < 3; i++) {
                this.bot.queueMsg(
                  `🚨🚨🚨 NO POSITION DETECTED AFTER OPEN\n` +
                  `Symbol: ${this.bot.symbol}\n` +
                  `Side: ${posDir}\n` +
                  `Client Order ID: ${clientOrderId}\n` +
                  `Budget (quote): ${budget}\n` +
                  `Trigger time: ${new Date(triggerTs).toISOString()}\n` +
                  `Error: ${errMsg}\n\n` +
                  `Stopping this symbol instance (other symbols keep running).`
                );
              }
              this.bot.stateBus.emit(EEventBusEventType.StateChange, this.bot.stoppedState);
              return;
            }
            throw error;
          }

          if (this.bot.isStopped) {
            this.bot.queueMsg(
              `Instance was stopped while opening position for ${this.bot.symbol}. Closing the newly opened position...`
            );
            try {
              const closeTriggerTs = Date.now();
              const closedPosition = await this.bot.orderExecutor.triggerCloseSignal(position);
              const fillTimestamp = this.bot.resolveWsPrice?.time?.getTime() ?? closedPosition.updateTime ?? Date.now();
              await this.bot.finalizeClosedPosition(closedPosition, {
                activePosition: position,
                triggerTimestamp: closeTriggerTs,
                fillTimestamp,
                triggerPrice: price,
                isLiquidation: false,
                exitReason: "end",
                suppressStateChange: true,
              });
              this.bot.currActivePosition = undefined;
              this.bot.queueMsg(`Position closed. Instance remains stopped.`);
            } catch (closeErr) {
              const closeMsg = closeErr instanceof Error ? closeErr.message : String(closeErr);
              this.bot.queueMsg(
                `Failed to close the position opened during stop: ${closeMsg}. Instance is stopped; close manually or use /close_pos.`
              );
            }
            return;
          }

          this.bot.currActivePosition = position;
          this.bot.lockCurrPositionTradeMargin();
          this.bot.isClosingPosition = false;
          this.bot.isFinalizingPosition = false;
          this.bot.isPnlRecorded = false;
          this.bot.nextEntryAllowedAtMs = undefined;
          this.bot.resetTrailingStopTracking();
          const breakoutLevel = posDir === "long" ? this.bot.currentResistance : this.bot.currentSupport;
          this.bot.beginTrailCut(breakoutLevel);
          this.bot.virtualTrailMultiplier = undefined;
          this.bot.virtualTrailDynamic = false;
          this.bot.updateCurrStopLossFromPosition();
          this.bot.updateCurrTakeProfitFromPosition();
          this.bot.beginPartialCycle(position.avgPrice);
          this.bot.entryCandleOpenMs = entryCandleOpenMs;
          this.bot.lastEntryTime = triggerTs;
          this.bot.lastEntrySignal = this.bot.lastSignalResult;
          this.bot.isBadEntrySignal = matchingBadEntryFilters(
            this.bot.badEntryFilters,
            this.bot.lastEntrySignal,
            posDir,
          ).some((f) => f.action === "virtual_close");
          this.bot.isConsolidationAfterBreakout = false;
          this.bot.numberOfTrades++;

          const positionAvgPrice = position.avgPrice;
          const entryFill = this.bot.entryWsPrice;
          const positionTriggerTs = entryFill?.time ? entryFill.time.getTime() : Date.now();
          const timeDiffMs = positionTriggerTs - triggerTs;

          let srLevel: number | null = null;
          if (posDir === "long") {
            srLevel = this.bot.currentResistance;
          } else {
            srLevel = this.bot.currentSupport;
          }

          if (srLevel === null) {
            console.warn(`⚠️ Cannot calculate slippage: ${posDir === "long" ? "resistance" : "support"} level is null`);
            this.bot.queueMsg(
              `⚠️ Warning: Cannot calculate slippage - ${posDir === "long" ? "resistance" : "support"} level not available`
            );
          }

          const priceDiff = srLevel !== null
            ? posDir === "short"
              ? new BigNumber(srLevel).minus(positionAvgPrice).toNumber()
              : new BigNumber(positionAvgPrice).minus(srLevel).toNumber()
            : 0;

          const icon = priceDiff <= 0 ? "🟩" : "🟥";
          if (icon === "🟥") {
            this.bot.slippageAccumulation += Math.abs(priceDiff);
          } else {
            this.bot.slippageAccumulation -= Math.abs(priceDiff);
          }

          this.bot.queueMsg(`
-- Open Slippage: --
Time Diff: ${timeDiffMs} ms
Price Diff(pips): ${icon} ${priceDiff}
`);
          console.log(`[COMB] waitForSignal positionOpened symbol=${this.bot.symbol} positionId=${position.id} side=${position.side} avgPrice=${position.avgPrice} size=${position.size}`);
          this.bot.notifyInstanceEvent({ type: "position_opened", position, symbol: this.bot.symbol });
          const slLine = this.bot.isMarginStopLossEnabled()
            ? `\n${this.bot.formatMarginStopLossStatus()}`
            : "";
          const tpLine = this.bot.isHardTakeProfitEnabled()
            ? `\n${this.bot.formatHardTakeProfitStatus()}`
            : "";
          const filterLines = this.bot.badEntryFilters.length
            ? `\n${describeEntryValues(this.bot.lastEntrySignal, posDir)}\n${this.bot.formatEntryFilterLiveStatus() ?? ""}`
            : "";
          const scaleInLine = this.bot.isScaleInEnabled() ? `\n${this.bot.formatScaleInStatus(true)}` : "";
          const partialLine = this.bot.isPartialTakeProfitEnabled()
            ? `\n${this.bot.formatPartialTakeProfitStatus(undefined, true)}`
            : "";
          const trailCutLine = this.bot.isTrailCutEnabled() ? `\n${this.bot.formatTrailCutStatus()}` : "";
          this.bot.queueMsg(
            `🥳 New ${posDir.toUpperCase()} position opened (${this.bot.symbol})\n${this.bot.formatEquityStatus()}\n${getPositionDetailMsg(position)}` +
              `\n\n-- What can close or change it --${slLine}${tpLine}${filterLines}${scaleInLine}${partialLine}${trailCutLine}` +
              `\nTrail multiplier: ×${this.bot.getEffectiveTrailMultiplier()}\n${this.bot.formatPreventReoptStatus()}`
          );
          await this.bot.combinationBot.handleMinorityPreventionAfterOpen(this.bot);
          this.bot.stateBus.emit(EEventBusEventType.StateChange);
        } finally {
          entryGuard?.release();
          this.bot.isOpeningPosition = false;
          if (this.bot.completeCommandRemoveIfSafe() || this.bot.completeCommandPauseIfSafe()) {
            this.bot.stateBus.emit(EEventBusEventType.StateChange, this.bot.stoppedState);
          }
        }
      }
    } catch (error) {
      console.error("[COMB] WaitForSignal price listener error:", error);
      this.bot.queueMsg(`⚠️ Entry price listener error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async onExit() {
    console.log(`[COMB] CombWaitForSignalState onExit symbol=${this.bot.symbol}`);
    this.ltpListenerRemover?.();
  }
}

export default CombWaitForSignalState;
