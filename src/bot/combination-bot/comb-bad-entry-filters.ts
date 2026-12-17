import type { CombBadEntryFilter, CombBadEntryFilterAction, CombSignalResult } from "./comb-types";

export type { CombBadEntryFilter, CombBadEntryFilterAction };

export type CombBadEntryLegacySource = {
  badEntryFilters?: CombBadEntryFilter[] | null;
  badEntryLongRocHighThreshold?: number;
  badEntryShortRocLowThreshold?: number;
  badEntryMinUnrealizedPnlPercent?: number;
};

export function filterHasRocThresholds(filter: CombBadEntryFilter): boolean {
  return (
    (filter.longHighThreshold != null && Number.isFinite(filter.longHighThreshold)) ||
    (filter.longHighMinThreshold != null && Number.isFinite(filter.longHighMinThreshold)) ||
    (filter.shortLowThreshold != null && Number.isFinite(filter.shortLowThreshold)) ||
    (filter.shortLowMinThreshold != null && Number.isFinite(filter.shortLowMinThreshold))
  );
}

export function filterHasSrRangeThresholds(filter: CombBadEntryFilter): boolean {
  return (
    (filter.minSRPct != null && Number.isFinite(filter.minSRPct)) ||
    (filter.maxSRPct != null && Number.isFinite(filter.maxSRPct))
  );
}

export function filterHasStdDevThresholds(filter: CombBadEntryFilter): boolean {
  return (
    (filter.stdDevMinPercent != null && Number.isFinite(filter.stdDevMinPercent)) ||
    (filter.stdDevMaxPercent != null && Number.isFinite(filter.stdDevMaxPercent))
  );
}

export function filterHasThresholds(filter: CombBadEntryFilter): boolean {
  return filterHasRocThresholds(filter) || filterHasSrRangeThresholds(filter) || filterHasStdDevThresholds(filter);
}

/** Same as the dashboard engine: true when min ≤ entry stdDev < max. A missing stdDev never matches. */
export function stdDevFilterMatches(filter: CombBadEntryFilter, signal: CombSignalResult): boolean {
  if (!filterHasStdDevThresholds(filter)) return false;
  const value = signal.stdDev;
  if (value == null || !Number.isFinite(value)) return false;
  const min = filter.stdDevMinPercent;
  const max = filter.stdDevMaxPercent;
  if (min != null && Number.isFinite(min) && value < min) return false;
  if (max != null && Number.isFinite(max) && value >= max) return false;
  return true;
}

export function entrySrRangePercent(signal: CombSignalResult | null | undefined): number | null {
  const support = signal?.support;
  const resistance = signal?.resistance;
  if (support == null || resistance == null) return null;
  if (!Number.isFinite(support) || !Number.isFinite(resistance) || support <= 0) return null;
  const width = resistance - support;
  if (!Number.isFinite(width) || width < 0) return null;
  const pct = (width / support) * 100;
  return Number.isFinite(pct) ? pct : null;
}

export function rocFilterMatches(
  filter: CombBadEntryFilter,
  signal: CombSignalResult,
  side: "long" | "short",
): boolean {
  if (filter.rocBetween === true) {
    // Band mode, same as the dashboard engine. Short ROC is read as -rocLow so the same positive bounds apply.
    const value = side === "long" ? signal.roc?.rocHigh ?? 0 : -(signal.roc?.rocLow ?? 0);
    const rawMin = side === "long" ? filter.longHighMinThreshold : filter.shortLowMinThreshold;
    const rawMax = side === "long" ? filter.longHighThreshold : filter.shortLowThreshold;
    const min = rawMin != null && Number.isFinite(rawMin) ? Math.abs(rawMin) : null;
    const max = rawMax != null && Number.isFinite(rawMax) && rawMax !== 0 ? Math.abs(rawMax) : null;
    if (min == null && max == null) return false;
    if (min != null && value < min) return false;
    if (max != null && value >= max) return false;
    return true;
  }
  if (side === "long") {
    const high = signal.roc?.rocHigh ?? 0;
    const max = filter.longHighThreshold;
    const min = filter.longHighMinThreshold;
    if (max != null && max > 0 && high > max) return true;
    if (min != null && min > 0 && high < min) return true;
    return false;
  }
  const low = signal.roc?.rocLow ?? 0;
  const max = filter.shortLowThreshold;
  const min = filter.shortLowMinThreshold;
  if (max != null && max !== 0 && low < -Math.abs(max)) return true;
  if (min != null && min > 0 && low > -Math.abs(min)) return true;
  return false;
}

export function srFilterMatches(
  filter: CombBadEntryFilter,
  signal: CombSignalResult | null,
): boolean {
  if (!filterHasSrRangeThresholds(filter)) return false;
  const pct = entrySrRangePercent(signal);
  if (pct == null) return true;
  if (filter.minSRPct != null && pct < filter.minSRPct) return true;
  if (filter.maxSRPct != null && pct > filter.maxSRPct) return true;
  return false;
}

/** Combined AND: every configured leg must match. */
export function badEntryFilterMatches(
  filter: CombBadEntryFilter,
  signal: CombSignalResult | null | undefined,
  side: "long" | "short",
): boolean {
  if (!signal) return false;
  const hasRoc = filterHasRocThresholds(filter);
  const hasSr = filterHasSrRangeThresholds(filter);
  const hasStd = filterHasStdDevThresholds(filter);
  if (!hasRoc && !hasSr && !hasStd) return false;
  if (hasRoc && !rocFilterMatches(filter, signal, side)) return false;
  if (hasSr && !srFilterMatches(filter, signal)) return false;
  if (hasStd && !stdDevFilterMatches(filter, signal)) return false;
  return true;
}

export function matchingBadEntryFilters(
  filters: CombBadEntryFilter[],
  signal: CombSignalResult | null | undefined,
  side: "long" | "short",
): CombBadEntryFilter[] {
  if (!filters.length || !signal) return [];
  return filters.filter((f) => badEntryFilterMatches(f, signal, side));
}

export function badEntryMfePullbackFraction(filter: CombBadEntryFilter): number {
  const p = filter.mfePullbackPercent;
  if (p == null || !Number.isFinite(p) || p >= 100) return 1;
  if (p <= 0) return 0;
  return p / 100;
}

export function filterVirtualCloseGatePasses(
  filter: CombBadEntryFilter,
  unrealizedPnl: number | null,
  consolidationFromPreviousBar: boolean,
): boolean {
  if (filter.action !== "virtual_close") return false;
  const needConsolidation = filter.requireConsolidation !== false;
  if (needConsolidation && !consolidationFromPreviousBar) return false;
  if (filter.minUnrealizedPnlPercent != null) {
    if (unrealizedPnl == null) return false;
    if (unrealizedPnl <= filter.minUnrealizedPnlPercent) return false;
  }
  return true;
}

export function resolveCombBadEntryFilters(source: CombBadEntryLegacySource): CombBadEntryFilter[] {
  if (source.badEntryFilters != null && source.badEntryFilters.length > 0) {
    return source.badEntryFilters.filter(filterHasThresholds);
  }
  const hasRoc =
    (source.badEntryLongRocHighThreshold != null &&
      Number.isFinite(source.badEntryLongRocHighThreshold) &&
      source.badEntryLongRocHighThreshold > 0) ||
    (source.badEntryShortRocLowThreshold != null &&
      Number.isFinite(source.badEntryShortRocLowThreshold) &&
      source.badEntryShortRocLowThreshold !== 0);
  if (!hasRoc) return [];

  const filter: CombBadEntryFilter = {
    kind: "combined",
    action: "virtual_close",
  };
  if (
    source.badEntryLongRocHighThreshold != null &&
    Number.isFinite(source.badEntryLongRocHighThreshold) &&
    source.badEntryLongRocHighThreshold > 0
  ) {
    filter.longHighThreshold = source.badEntryLongRocHighThreshold;
  }
  if (
    source.badEntryShortRocLowThreshold != null &&
    Number.isFinite(source.badEntryShortRocLowThreshold) &&
    source.badEntryShortRocLowThreshold !== 0
  ) {
    filter.shortLowThreshold = Math.abs(source.badEntryShortRocLowThreshold);
  }
  if (
    source.badEntryMinUnrealizedPnlPercent != null &&
    Number.isFinite(source.badEntryMinUnrealizedPnlPercent)
  ) {
    filter.minUnrealizedPnlPercent = source.badEntryMinUnrealizedPnlPercent;
  }
  return [filter];
}

export function parseCombBadEntryFiltersJson(raw: string | undefined): CombBadEntryFilter[] | undefined {
  if (raw == null || raw.trim() === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const out: CombBadEntryFilter[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const action = rec.action === "skip_virtual_open" ? "skip_virtual_open" : "virtual_close";
      const filter: CombBadEntryFilter = { kind: "combined", action };
      if (typeof rec.longHighThreshold === "number" && Number.isFinite(rec.longHighThreshold)) {
        filter.longHighThreshold = rec.longHighThreshold;
      }
      if (typeof rec.longHighMinThreshold === "number" && Number.isFinite(rec.longHighMinThreshold)) {
        filter.longHighMinThreshold = rec.longHighMinThreshold;
      }
      if (typeof rec.shortLowThreshold === "number" && Number.isFinite(rec.shortLowThreshold)) {
        filter.shortLowThreshold = rec.shortLowThreshold;
      }
      if (typeof rec.shortLowMinThreshold === "number" && Number.isFinite(rec.shortLowMinThreshold)) {
        filter.shortLowMinThreshold = rec.shortLowMinThreshold;
      }
      const minSR =
        typeof rec.minSRPct === "number" && Number.isFinite(rec.minSRPct)
          ? rec.minSRPct
          : typeof rec.minPercent === "number" && Number.isFinite(rec.minPercent)
            ? rec.minPercent
            : undefined;
      const maxSR =
        typeof rec.maxSRPct === "number" && Number.isFinite(rec.maxSRPct)
          ? rec.maxSRPct
          : typeof rec.maxPercent === "number" && Number.isFinite(rec.maxPercent)
            ? rec.maxPercent
            : undefined;
      if (minSR != null) filter.minSRPct = minSR;
      if (maxSR != null) filter.maxSRPct = maxSR;
      if (rec.rocBetween === true) filter.rocBetween = true;
      if (typeof rec.stdDevMinPercent === "number" && Number.isFinite(rec.stdDevMinPercent)) {
        filter.stdDevMinPercent = rec.stdDevMinPercent;
      }
      if (typeof rec.stdDevMaxPercent === "number" && Number.isFinite(rec.stdDevMaxPercent)) {
        filter.stdDevMaxPercent = rec.stdDevMaxPercent;
      }
      if (typeof rec.minUnrealizedPnlPercent === "number" && Number.isFinite(rec.minUnrealizedPnlPercent)) {
        filter.minUnrealizedPnlPercent = rec.minUnrealizedPnlPercent;
      }
      if (typeof rec.requireConsolidation === "boolean") {
        filter.requireConsolidation = rec.requireConsolidation;
      }
      if (typeof rec.mfePullbackPercent === "number" && Number.isFinite(rec.mfePullbackPercent)) {
        filter.mfePullbackPercent = rec.mfePullbackPercent;
      }
      if (filterHasThresholds(filter)) out.push(filter);
    }
    return out;
  } catch {
    return undefined;
  }
}

export function ensureWorkingFilter(filters: CombBadEntryFilter[]): CombBadEntryFilter {
  if (filters.length > 0) return filters[0];
  const created: CombBadEntryFilter = { kind: "combined", action: "virtual_close", requireConsolidation: true };
  filters.push(created);
  return created;
}

export function pruneEmptyFilters(filters: CombBadEntryFilter[]): CombBadEntryFilter[] {
  return filters.filter(filterHasThresholds);
}
