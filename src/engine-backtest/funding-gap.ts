import type { EngineBacktestTapeInput } from "./types";

/** The longest step between two settlements on any exchange. */
const LONGEST_INTERVAL_MS = 8 * 3_600_000;

/**
 * Whether funding of a perpetual is missing or starts late. The Engine warns
 * about it by the same rule (`pkg/backtest/funding.go`), but only for a single
 * run: a batch returns no warnings.
 */
export function hasFundingGap(tape: EngineBacktestTapeInput): boolean {
  const from = Date.parse(tape.from);
  return Object.entries(tape.markets).some(([symbol, market]) => {
    if (!(market as { swap?: unknown } | null)?.swap) return false;
    const first = tape.fundingRates?.[symbol]?.[0] as
      | { timestamp?: unknown }
      | undefined;
    return (
      typeof first?.timestamp !== "number" ||
      first.timestamp > from + LONGEST_INTERVAL_MS
    );
  });
}
