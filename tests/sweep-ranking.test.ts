import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseEngineBacktestSweepArgs } from "../src/engine-backtest/parse-args";
import { hasFundingGap } from "../src/engine-backtest/funding-gap";
import { computeHoldBenchmark } from "../src/engine-backtest/hold-benchmark";
import type { SweepPoint, SweepStretchMetrics } from "../src/engine-backtest/sweep-kernel";
import { rankSweep } from "../src/engine-backtest/sweep-ranking";
import { resolveSweepSplit } from "../src/engine-backtest/sweep-split";

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T00:00:00Z");

const stretch = (returnPct: number, maxDrawdownPct = 10): SweepStretchMetrics => ({
  returnPct,
  maxDrawdownPct,
  liquidated: returnPct <= -100,
});

function point(
  values: number[],
  selection: SweepStretchMetrics,
  validation: SweepStretchMetrics,
  liquidationCount = 0
): SweepPoint {
  return {
    coordinate: { values },
    status: "ok",
    metrics: {
      returnPct: selection.returnPct + validation.returnPct,
      maxDrawdownPct: 20,
      sharpeRatio: 1,
      winRatePct: 50,
      liquidationCount,
      netPnl: 1,
      finalEquity: 1,
      tradeCount: 1,
      selection,
      validation,
    },
  };
}

const axis = (name: string) => ({ path: ["strategy", name], current: 2, values: [1, 2, 3, 4] });

describe("order of a parameter search", () => {
  it("ranks on the first part only and checks on the second", () => {
    const ranking = rankSweep(
      [
        point([1], stretch(10), stretch(90)),
        point([2], stretch(30), stretch(-5)),
        point([3], stretch(40, 40), stretch(5)),
        { coordinate: { values: [4] }, status: "failed", error: "no" },
      ],
      [axis("a")]
    );
    assert.deepEqual(
      ranking.points.map((item) => [item.coordinate.values[0], item.rank]),
      [[2, 1], [1, 2], [3, 2 + 1], [4, null]]
    );
    assert.deepEqual(ranking.check, { places: 3, profitable: 2 });
    assert.deepEqual(ranking.best?.coordinate.values, [2]);
  });

  it("picks the first place that survived the whole range", () => {
    const ranking = rankSweep(
      [point([1], stretch(50), stretch(-100), 1), point([2], stretch(20), stretch(1))],
      [axis("a")]
    );
    assert.equal(ranking.best?.rank, 2);
    assert.equal(ranking.check, null, "two places say nothing");
  });

  it("gives equal outcomes one place and names the parameter that did nothing", () => {
    const ranking = rankSweep(
      [1, 2].flatMap((a) => [1, 2].map((b) => point([a, b], stretch(a * 10), stretch(1)))),
      [axis("a"), axis("b")]
    );
    assert.deepEqual(ranking.points.map((item) => item.rank), [1, 1, 2, 2]);
    assert.deepEqual(ranking.points[0]?.coordinate.values, [2, 2], "the current setup comes first");
    assert.deepEqual(ranking.inertAxes, ["strategy.b"]);
  });

  it("names the parameter whose next value is liquidated", () => {
    const ranking = rankSweep(
      [point([1], stretch(-100), stretch(0), 1), point([2], stretch(40), stretch(1)), point([3], stretch(-100), stretch(0), 1)],
      [axis("a")]
    );
    assert.equal(ranking.fragileAxis, "strategy.a");
  });
});

describe("split of the range", () => {
  const range = (days: number) => ({
    fromMs: START,
    toMs: START + days * DAY,
    rangeStart: "2026-12-01",
    rangeEnd: new Date(START + days * DAY - 1).toISOString().slice(0, 10),
  });

  it("keeps the last third for the check, from 6 days on", () => {
    assert.equal(resolveSweepSplit(range(5)), null);
    assert.deepEqual(resolveSweepSplit(range(31)), {
      validationFromMs: START + 21 * DAY,
      selectionStart: "2026-12-01",
      selectionEnd: "2026-12-21",
      selectionDays: 21,
      validationStart: "2026-12-22",
      validationEnd: "2026-12-31",
      validationDays: 10,
    });
  });
});

describe("buy and hold", () => {
  const series = (symbol: string, startMs: number, prices: number[]) => {
    const columns = new Float64Array(prices.length * 6);
    prices.forEach((price, row) => {
      columns[row] = startMs + row * 3_600_000;
      columns[prices.length + row] = row === 0 ? price : prices[row - 1]!;
      columns[prices.length * 4 + row] = price;
    });
    return { ref: { symbol, timeframe: "1h", rows: prices.length, buffer: symbol }, buffer: columns.buffer };
  };
  const hold = (items: ReturnType<typeof series>[], hours: number) =>
    computeHoldBenchmark(
      {
        tape: { from: "", to: "", markets: {}, baseTimeframe: "1h", series: items.map((item) => item.ref) },
        buffers: Object.fromEntries(items.map((item) => [item.ref.buffer, item.buffer])),
      },
      { fromMs: START, toMs: START + hours * 3_600_000 }
    );

  it("splits the capital evenly and ignores the candles before the range", () => {
    const result = hold(
      [series("A", START - 3_600_000, [50, 100, 120, 60, 150]), series("B", START, [100, 100, 100, 100])],
      4
    );
    // A is bought at 50, the price at the first open of the range.
    assert.ok(result);
    assert.equal(Math.round(result.returnPct), 100);
    assert.equal(result.returns.length, 181);
    assert.equal(Math.round(result.maxDrawdownPct), Math.round((1 - 1.1 / 1.7) * 100));
  });

  it("is missing when there is nothing to buy", () => {
    assert.equal(hold([], 4), null);
  });
});

describe("funding of a search", () => {
  const tape = (fundingRates?: Record<string, unknown[]>, swap = true) => ({
    from: new Date(START).toISOString(),
    to: "",
    baseTimeframe: "1m",
    markets: { "BTC/USDT:USDT": { swap } },
    series: [],
    fundingRates,
  });

  it("reports missing and late history of perpetuals only", () => {
    assert.equal(hasFundingGap(tape()), true);
    assert.equal(hasFundingGap(tape({ "BTC/USDT:USDT": [{ timestamp: START + 9 * 3_600_000 }] })), true);
    assert.equal(hasFundingGap(tape({ "BTC/USDT:USDT": [{ timestamp: START + 8 * 3_600_000 }] })), false);
    assert.equal(hasFundingGap(tape(undefined, false)), false);
  });
});

describe("parallel runs", () => {
  const parse = (value: string) =>
    parseEngineBacktestSweepArgs([
      "--no-persist", "--definition", "grid", "--config", "{}", "--axes", "[]",
      "--exchange", "binance_perp_usdt", "--range", "30d", "--tier", "lite", "--concurrency", value,
    ]);

  it("takes 1 to 8 and refuses more instead of running fewer", () => {
    assert.equal(parse("8").concurrency, 8);
    assert.throws(() => parse("9"), /from 1 to 8/);
  });
});
