import { replayTimeframeMs } from "./replay-timeframe";
import type { HoldFigures, TapeLoadResult } from "./types";

/** Evenly spaced over the range, first and last moment included. */
const ENGINE_BACKTEST_HOLD_POINTS = 181;

/** Stored with a run; the website draws `returns` next to the equity curve. */
export interface EngineBacktestHoldBenchmark {
  readonly returnPct: number;
  readonly maxDrawdownPct: number;
  /** Return since the start as a ratio, without timestamps. */
  readonly returns: readonly number[];
}

/** For the answer of a command: without the 181 values of the curve. */
export function holdFigures(
  hold: EngineBacktestHoldBenchmark | null
): HoldFigures | null {
  return hold
    ? { returnPct: hold.returnPct, maxDrawdownPct: hold.maxDrawdownPct }
    : null;
}

/** Candles of one market as columns: time, open, high, low, close, volume. */
interface HoldSeries {
  readonly symbol: string;
  readonly timeframe: string;
  readonly rows: number;
  readonly buffer: ArrayBuffer;
}

const OHLCV_COLUMN_COUNT = 6;

interface HoldLeg {
  readonly times: Float64Array;
  readonly closes: Float64Array;
  readonly entryPrice: number;
  cursor: number;
  value: number;
}

/**
 * The same capital split evenly over the run's markets, bought at the first
 * price of the range and kept to the end: no leverage, fee or funding. Read
 * from the candles the run replayed, so both sides saw the same prices. Same
 * figures as `hold-benchmark.ts` of alphafox-web.
 */
export function computeHoldBenchmark(
  { tape, buffers }: Pick<TapeLoadResult, "tape" | "buffers">,
  { fromMs, toMs }: { readonly fromMs: number; readonly toMs: number }
): EngineBacktestHoldBenchmark | null {
  if (!(toMs > fromMs)) return null;
  const series = tape.series.flatMap((item): HoldSeries[] => {
    const buffer = buffers[item.buffer];
    return buffer ? [{ ...item, buffer }] : [];
  });
  const legs = selectSeries(series, tape.baseTimeframe).flatMap(
    (item) => openLeg(item, fromMs, toMs) ?? []
  );
  if (legs.length === 0) return null;

  const times = mergeTimes(legs.map((leg) => leg.times));
  const returns: number[] = [0];
  const pointStep = (toMs - fromMs) / (ENGINE_BACKTEST_HOLD_POINTS - 1);
  // A close is known when its candle ends.
  const candleMs = replayTimeframeMs(tape.baseTimeframe);
  let value = 1;
  let peak = 1;
  let maxDrawdown = 0;
  for (const time of times) {
    while (
      returns.length < ENGINE_BACKTEST_HOLD_POINTS &&
      fromMs + returns.length * pointStep < time + candleMs
    ) {
      returns.push(roundRatio(value - 1));
    }
    value = 0;
    for (const leg of legs) {
      while (
        leg.cursor < leg.times.length &&
        (leg.times[leg.cursor] ?? Infinity) <= time
      ) {
        leg.value = (leg.closes[leg.cursor] ?? 0) / leg.entryPrice;
        leg.cursor += 1;
      }
      value += leg.value / legs.length;
    }
    peak = Math.max(peak, value);
    maxDrawdown = Math.max(maxDrawdown, 1 - value / peak);
  }
  while (returns.length < ENGINE_BACKTEST_HOLD_POINTS) {
    returns.push(roundRatio(value - 1));
  }
  return {
    returnPct: (value - 1) * 100,
    maxDrawdownPct: maxDrawdown * 100,
    returns,
  };
}

/** Five decimals draw the line to a thousandth of a percent. */
function roundRatio(value: number): number {
  return Math.round(value * 1e5) / 1e5 || 0;
}

/** One series per market: the base candles, or the only ones there are. */
function selectSeries(
  series: readonly HoldSeries[],
  baseTimeframe: string
): readonly HoldSeries[] {
  const bySymbol = new Map<string, HoldSeries>();
  for (const item of series) {
    if (!bySymbol.has(item.symbol) || item.timeframe === baseTimeframe) {
      bySymbol.set(item.symbol, item);
    }
  }
  return [...bySymbol.values()];
}

/** Columns without the warm-up rows; the leg waits in cash for a late start. */
function openLeg(
  { buffer, rows }: HoldSeries,
  fromMs: number,
  toMs: number
): HoldLeg | null {
  if (
    rows <= 0 ||
    buffer.byteLength <
      rows * OHLCV_COLUMN_COUNT * Float64Array.BYTES_PER_ELEMENT
  ) {
    return null;
  }
  const column = (index: number) =>
    new Float64Array(
      buffer,
      index * rows * Float64Array.BYTES_PER_ELEMENT,
      rows
    );
  const times = column(0);
  const first = lowerBound(times, fromMs);
  const end = lowerBound(times, toMs);
  const entryPrice = column(1)[first];
  if (first >= end || entryPrice === undefined || !(entryPrice > 0)) {
    return null;
  }
  return {
    times: times.subarray(first, end),
    closes: column(4).subarray(first, end),
    entryPrice,
    cursor: 0,
    value: 1,
  };
}

function lowerBound(times: Float64Array, target: number): number {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((times[mid] ?? Infinity) < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Markets of one run share their minutes, so one list mostly covers all. */
function mergeTimes(columns: readonly Float64Array[]): Float64Array {
  const longest = columns.reduce((left, right) =>
    right.length > left.length ? right : left
  );
  const known = new Set(longest);
  const extra = columns.flatMap((column) =>
    column === longest ? [] : [...column].filter((time) => !known.has(time))
  );
  if (extra.length === 0) return longest;
  return Float64Array.from(new Set([...longest, ...extra])).sort();
}
