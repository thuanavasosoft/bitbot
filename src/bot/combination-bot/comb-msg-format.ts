/**
 * Plain-language Telegram text for the comb bot features: entry filters, scale-in, partial TP,
 * prevent-reopt-close. Pure functions, no trading logic.
 *
 * Units: ROM = PnL as % of the entry margin, measured from the ORIGINAL entry fill
 * (the rules keep reading it after a scale-in or a partial re-add moves the exchange average).
 */
import type { CombBadEntryFilter, CombSignalResult } from "./comb-types";
import { badEntryFilterMatches, entrySrRangePercent } from "./comb-bad-entry-filters";

/** Number already in percent units → "0.3%", "-0.75%". Trims trailing zeros. */
export function fmtPct(value: number, maxDigits = 2): string {
  return `${+value.toFixed(maxDigits)}%`;
}

/** Fraction → percent text: 0.0075 → "0.75%". */
export function fmtFracPct(value: number, maxDigits = 3): string {
  return fmtPct(value * 100, maxDigits);
}

export function fmtSignedPct(value: number, maxDigits = 2): string {
  const v = +value.toFixed(maxDigits);
  return `${v > 0 ? "+" : ""}${v}%`;
}

/** 10080 → "7d", 90 → "1h30m". */
export function fmtMinutes(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return `${minutes}m`;
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = Math.round(minutes % 60);
  return [d ? `${d}d` : "", h ? `${h}h` : "", m ? `${m}m` : ""].join("") || "0m";
}

/** User-facing exit reason names. */
const EXIT_REASON_TEXT: Record<string, string> = {
  atr_trailing: "trailing stop",
  signal_change: "reoptimization / external close",
  liquidation_exit: "liquidation",
  end: "end",
  tp_pullback: "TP pullback",
  close_command: "/close_pos",
  minority_prevention: "minority prevention",
  margin_stop_loss: "stop loss",
  bad_signal: "quick profit (entry filter)",
  skip_virtual_open: "skipped open (entry filter)",
  hard_take_profit: "take profit",
  trail_cut: "trail cut",
  virtual_trail: "virtual trail",
  restored_virtual: "restored from the backtest after a restart",
};

export function exitReasonText(reason: string | undefined | null): string {
  if (!reason) return "unknown";
  return EXIT_REASON_TEXT[reason] ?? reason;
}

function rocCondition(filter: CombBadEntryFilter): string | null {
  const lMax = filter.longHighThreshold;
  const lMin = filter.longHighMinThreshold;
  const sMax = filter.shortLowThreshold;
  const sMin = filter.shortLowMinThreshold;
  const has = (v: number | undefined): v is number => v != null && Number.isFinite(v) && v !== 0;

  if (filter.rocBetween === true) {
    // Band mode: long reads ROC high, short reads −ROC low, so the same positive bounds apply.
    const band = (min: number | undefined, max: number | undefined): string | null => {
      const lo = has(min) ? Math.abs(min) : null;
      const hi = has(max) ? Math.abs(max) : null;
      if (lo != null && hi != null) return `between ${fmtFracPct(lo)} and ${fmtFracPct(hi)}`;
      if (lo != null) return `≥ ${fmtFracPct(lo)}`;
      if (hi != null) return `< ${fmtFracPct(hi)}`;
      return null;
    };
    const long = band(lMin, lMax);
    const short = band(sMin, sMax);
    if (long && short && long === short) {
      return `breakout ROC ${long} (ROC-between band; long reads ROC high, short reads -ROC low)`;
    }
    const parts = [long ? `long ROC high ${long}` : null, short ? `short -ROC low ${short}` : null].filter(Boolean);
    return parts.length ? `${parts.join(" / ")} (ROC-between band)` : null;
  }

  // Outside mode: a leg matches when ROC is above max OR below min.
  const longParts: string[] = [];
  if (has(lMax) && lMax > 0) longParts.push(`> ${fmtFracPct(lMax)}`);
  if (has(lMin) && lMin > 0) longParts.push(`< ${fmtFracPct(lMin)}`);
  const shortParts: string[] = [];
  if (has(sMax)) shortParts.push(`< -${fmtFracPct(Math.abs(sMax))}`);
  if (has(sMin) && sMin > 0) shortParts.push(`> -${fmtFracPct(Math.abs(sMin))}`);
  const parts: string[] = [];
  if (longParts.length) parts.push(`long ROC high ${longParts.join(" or ")}`);
  if (shortParts.length) parts.push(`short ROC low ${shortParts.join(" or ")}`);
  if (!parts.length) return null;
  const almostAll =
    (!has(lMax) && has(lMin) && lMin >= 0.1) || (!has(sMax) && has(sMin) && Math.abs(sMin) >= 0.1);
  return `${parts.join(" / ")}${almostAll ? " (≈ every entry)" : ""}`;
}

/** The entry conditions of one filter, all of which must hold (AND). */
export function describeFilterCondition(filter: CombBadEntryFilter): string {
  const parts: string[] = [];
  const roc = rocCondition(filter);
  if (roc) parts.push(roc);
  if (filter.minSRPct != null) parts.push(`S/R range < ${fmtPct(filter.minSRPct)}`);
  if (filter.maxSRPct != null) parts.push(`S/R range > ${fmtPct(filter.maxSRPct)}`);
  if (filter.stdDevMinPercent != null && filter.stdDevMaxPercent != null) {
    parts.push(`stdDev ${fmtPct(filter.stdDevMinPercent, 4)}–${fmtPct(filter.stdDevMaxPercent, 4)}`);
  } else if (filter.stdDevMinPercent != null) {
    parts.push(`stdDev ≥ ${fmtPct(filter.stdDevMinPercent, 4)}`);
  } else if (filter.stdDevMaxPercent != null) {
    parts.push(`stdDev < ${fmtPct(filter.stdDevMaxPercent, 4)}`);
  }
  return parts.length ? parts.join(" AND ") : "no condition";
}

/** What the filter does once the entry matches. */
export function describeFilterAction(filter: CombBadEntryFilter): string {
  if (filter.action === "skip_virtual_open") {
    return "skip the exchange open (tracked virtually until the trail clears it)";
  }
  const gate: string[] = [];
  if (filter.minUnrealizedPnlPercent != null) gate.push(`ROM > ${fmtPct(filter.minUnrealizedPnlPercent)}`);
  if (filter.requireConsolidation !== false) gate.push("after a consolidation bar");
  const pullback = filter.mfePullbackPercent;
  const when =
    pullback == null || pullback >= 100
      ? "close at that candle close"
      : `then close when ROM falls to ${fmtPct(pullback)} of its peak`;
  return `quick profit: once a 1m close has ${gate.length ? gate.join(" ") : "any ROM"}, ${when}`;
}

export function describeFilter(filter: CombBadEntryFilter, index: number): string {
  return `#${index + 1} If ${describeFilterCondition(filter)} → ${describeFilterAction(filter)}`;
}

/** Breakout values the filters read at entry. ROC is in the trade direction (long: high, short: low). */
export function describeEntryValues(signal: CombSignalResult | null | undefined, side: "long" | "short"): string {
  if (!signal) return "Entry values: n/a";
  const roc = side === "long" ? signal.roc?.rocHigh : signal.roc?.rocLow;
  const sr = entrySrRangePercent(signal);
  const parts = [
    `ROC ${side === "long" ? "high" : "low"} ${roc != null && Number.isFinite(roc) ? fmtSignedPct(roc * 100, 3) : "n/a"}`,
    `stdDev ${signal.stdDev != null && Number.isFinite(signal.stdDev) ? fmtPct(signal.stdDev, 4) : "n/a"}`,
    `S/R range ${sr != null ? fmtPct(sr, 2) : "n/a"}`,
  ];
  return `Entry values: ${parts.join(" · ")}`;
}

/** 0-based indices of filters that match this entry. */
export function matchingFilterIndices(
  filters: CombBadEntryFilter[],
  signal: CombSignalResult | null | undefined,
  side: "long" | "short",
): number[] {
  const out: number[] = [];
  filters.forEach((f, i) => {
    if (badEntryFilterMatches(f, signal, side)) out.push(i);
  });
  return out;
}

export function fmtFilterRefs(indices: number[]): string {
  return indices.map((i) => `#${i + 1}`).join(", ");
}

export function describePreventReoptClose(args: {
  enabled: boolean;
  updateIntervalMinutes: number;
  temporaryTrailMultiplier?: number;
  nextMultiplier?: number;
}): string {
  const every = fmtMinutes(args.updateIntervalMinutes);
  if (!args.enabled) {
    return `Prevent close on reopt: OFF (an open position is closed at every reoptimization, each ${every})`;
  }
  const lines = [
    `Prevent close on reopt: ON (every ${every} the trail multiplier is reoptimized; an open position is NOT closed. ` +
      `It keeps the multiplier it had until it closes, and the new multiplier starts with the next position)`,
  ];
  if (args.temporaryTrailMultiplier != null) {
    lines.push(
      `Now: this position keeps ×${args.temporaryTrailMultiplier}` +
        (args.nextMultiplier != null && args.nextMultiplier !== args.temporaryTrailMultiplier
          ? `; next position uses ×${args.nextMultiplier}`
          : ""),
    );
  }
  return lines.join("\n");
}

/** What an exchange close that keeps the bot's breakout state means, in one line. */
export const VIRTUAL_CLOSE_STATE_NOTE =
  "The exchange position is closed. The bot keeps following this breakout until the normal trailing stop is hit " +
  "(or a reoptimization closes it when prevent close on reopt is OFF), as the backtest does. No new entry before that.";
