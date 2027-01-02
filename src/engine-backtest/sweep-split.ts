import type { InclusiveUtcDateRange } from "./types";

const DAY_MS = 86_400_000;
/** Below this the check would rest on a day or two. */
const MIN_SPLIT_DAYS = 6;

/** Whole UTC days, first and last included, like the range itself. */
export interface SweepSplit {
  readonly validationFromMs: number;
  readonly selectionStart: string;
  readonly selectionEnd: string;
  readonly selectionDays: number;
  readonly validationStart: string;
  readonly validationEnd: string;
  readonly validationDays: number;
}

/**
 * A search ranks combinations on the first two thirds of the days and checks
 * them on the rest. Null when the range is short. Same rule as
 * `sweep-split.ts` of alphafox-web.
 */
export function resolveSweepSplit(
  range: InclusiveUtcDateRange
): SweepSplit | null {
  const days = Math.round((range.toMs - range.fromMs) / DAY_MS);
  if (days < MIN_SPLIT_DAYS) return null;
  const selectionDays = Math.round((days * 2) / 3);
  const validationFromMs = range.fromMs + selectionDays * DAY_MS;
  return {
    validationFromMs,
    selectionStart: range.rangeStart,
    selectionEnd: new Date(validationFromMs - 1).toISOString().slice(0, 10),
    selectionDays,
    validationStart: new Date(validationFromMs).toISOString().slice(0, 10),
    validationEnd: range.rangeEnd,
    validationDays: days - selectionDays,
  };
}
