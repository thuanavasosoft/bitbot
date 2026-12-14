export function liveSrRocHitsPartial(args: {
  side: "long" | "short";
  srRangePercent: number | null;
  rocHigh: number | null | undefined;
  rocLow: number | null | undefined;
  minSrRangePercent: number;
  rocThreshold: number;
}): boolean {
  if (args.srRangePercent == null || !Number.isFinite(args.srRangePercent)) return false;
  if (args.srRangePercent < args.minSrRangePercent) return false;
  if (!(args.rocThreshold > 0)) return false;
  if (args.side === "long") return (args.rocHigh ?? 0) > args.rocThreshold;
  return (args.rocLow ?? 0) < -Math.abs(args.rocThreshold);
}

/** Arm re-add only when the partial printed more ROM than the revert level. */
export function armPartialReadd(romAtPartialPercent: number, readdRomPercent: number): boolean {
  return Number.isFinite(romAtPartialPercent) && romAtPartialPercent > readdRomPercent;
}

export function shouldReaddPartial(romNowPercent: number, readdRomPercent: number): boolean {
  return Number.isFinite(romNowPercent) && romNowPercent <= readdRomPercent;
}

/** After the first scale-out, only scale out again when repeat is on. Pending scale-in is unchanged. */
export function allowAnotherScaleOut(repeatCycle: boolean, didPartial: boolean): boolean {
  return !didPartial || repeatCycle;
}

/** Restore the closed slice notional at the revert fill. Lower price → more base size. */
export function readdBaseFromNotional(closedNotional: number, fillPrice: number): number {
  if (!(closedNotional > 0) || !(fillPrice > 0)) return 0;
  return closedNotional / fillPrice;
}
