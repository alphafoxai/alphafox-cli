import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, it } from "node:test";

import { closest, suggestCommands } from "../src/catalog/suggest";
import { editDistance } from "../src/commands/flags";
import { parseGlobalFlags } from "../src/commands/run";
import { parseEngineBacktestRunArgs, parseRangeFlag } from "../src/engine-backtest/parse-args";
import { createProgressEmitter } from "../src/engine-backtest/progress";
import { runReport, sweepReport } from "../src/engine-backtest/report";
import type { EngineBacktestRunSuccess, EngineBacktestSweepSuccess } from "../src/engine-backtest/types";
import { prefersChinese } from "../src/output/language";
import { displayWidth, plainText, renderText } from "../src/output/text";

process.env.ALPHAFOX_LANG = "en";

const cliPath = join(__dirname, "..", "..", "dist", "cli.js");
const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [cliPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ALPHAFOX_FORCE_FILE_KEYCHAIN: "1", ALPHAFOX_SKIP_UPDATE_CHECK: "1", ...env },
  });

describe("who gets text and who gets JSON", () => {
  const format = (args: string[], terminal: boolean) => parseGlobalFlags(args, terminal).flags.format;

  it("shows text at a terminal only, and JSON when somebody asks for it", () => {
    assert.equal(format(["whoami"], true), "text");
    assert.equal(format(["whoami"], false), "json");
    assert.equal(format(["whoami", "--format", "json"], true), "json");
    assert.equal(format(["whoami", "--format", "text"], false), "text");
    assert.equal(format(["whoami", "--no-input"], true), "json");
    assert.equal(format(["whoami", "--jq", ".data"], true), "json");
  });

  it("keeps one line of JSON for results and errors in a pipe", () => {
    assert.equal(run(["version"]).stdout.trim().split("\n").length, 1);
    const error = JSON.parse(run(["profile", "nope"]).stderr);
    assert.equal(error.error.type, "usage");
  });

  it("follows the language of the terminal", () => {
    assert.equal(prefersChinese({ LANG: "zh_CN.UTF-8" }), true);
    assert.equal(prefersChinese({ LANG: "en_US.UTF-8" }), false);
    assert.equal(prefersChinese({ LC_ALL: "de_DE.UTF-8", LANG: "zh_CN.UTF-8" }), false);
    assert.equal(prefersChinese({ ALPHAFOX_LANG: "zh", LANG: "en_US" }), true);
  });
});

describe("text of an API answer", () => {
  it("shows a page of a list as a table and names what it leaves out", () => {
    const text = renderText(
      {
        items: [
          { id: "a", name: "网格", pnl: 1.5, config: { deep: 1 } },
          { id: "bb", name: "grid", pnl: -20, config: { deep: 2 } },
        ],
        nextCursor: "c2",
      },
      80
    );
    const lines = text.split("\n");
    assert.equal(lines[0], "id  name  pnl");
    assert.equal(lines[2], "a   网格  1.5");
    assert.equal(lines[3], "bb  grid  -20");
    assert.match(text, /Not shown: config\. Use --format json/);
    assert.match(text, /nextCursor {2}c2/);
  });

  it("drops columns that do not fit and cuts long cells", () => {
    const text = renderText(
      [1, 2].map((n) => ({ first: "x".repeat(60), second: "y".repeat(30), third: n })),
      60
    );
    assert.ok(text.split("\n")[2]!.length <= 60);
    assert.match(text, /x…/);
    assert.match(text, /Not shown: second, third/);
  });

  it("shows fields, times, empty values and nested objects", () => {
    const text = renderText({
      data: {
        name: "A",
        expiresAt: Date.UTC(2026, 11, 31, 8),
        createdAt: "2026-12-31T08:00:00.123Z",
        ratio: 0.1 + 0.2,
        none: null,
        on: true,
        account: { plan: "pro", tags: ["a", "b"] },
        list: [],
      },
    });
    for (const line of [
      "expiresAt  2026-12-31 08:00:00Z",
      "createdAt  2026-12-31 08:00:00Z",
      "ratio      0.3",
      "none       –",
      "on         yes",
      "account:",
      "  tags  a, b",
    ]) {
      assert.ok(text.split("\n").includes(line), `${line}\n---\n${text}`);
    }
  });

  it("lets no name from the server control the terminal", () => {
    const name = "safe\u001b[2J\u001b]0;title\u0007\u202egnp\r\u009b31mX";
    assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/.test(plainText(name)), false);
    assert.equal(/\u001b/.test(renderText([{ name }, { name }])), false);
    assert.equal(displayWidth("网格a"), 5);
  });
});

describe("help and typing errors", () => {
  it("explains each command and prints the version for --version", () => {
    for (const name of ["auth", "doctor", "profile", "schema", "api", "whoami", "cache", "engine-backtest"]) {
      const help = JSON.parse(run([name, "--help"]).stdout);
      assert.equal(help.data.name, name);
      assert.ok(help.data.usage.some((line: string) => line.includes(name)), name);
    }
    assert.match(run(["--version", "--format", "text"]).stdout, /^alphafox \d+\.\d+\.\d+\n$/);
    assert.ok(JSON.parse(run(["help"]).stdout).data.domains.includes("trading"));
  });

  it("names the commands that were probably meant", () => {
    assert.equal(suggestCommands(["trading", "trader", "lst"])[0], "alphafox trading traders list");
    assert.equal(suggestCommands(["docter"])[0], "alphafox doctor");
    assert.ok(suggestCommands(["strategy"]).includes("alphafox trading strategy_definitions list"));
    assert.deepEqual(suggestCommands(["zzzzzz"]), []);
    const error = JSON.parse(run(["docter"]).stderr).error;
    assert.equal(error.subtype, "unknown_command");
    assert.match(error.hint, /alphafox doctor/);
    assert.equal(run(["docter"]).status, 64);
  });

  it("counts two swapped letters as one error", () => {
    assert.equal(editDistance("gird", "grid"), 1);
    assert.equal(closest("gird", ["dca", "grid", "smart_grid"]), "grid");
    assert.equal(closest("binnace", ["okx", "binance"]), "binance");
    assert.equal(closest("foo", ["grid", "dca"]), undefined);
  });

  it("cleans no cache when a flag is misspelled", () => {
    const result = run(["cache", "clean", "--runtme", "--dry-run"]);
    assert.equal(result.status, 64);
    assert.match(JSON.parse(result.stderr).error.hint, /--runtime/);
  });
});

describe("short ways to say a period", () => {
  const now = Date.UTC(2027, 2, 31, 15);
  const range = (raw: string) => {
    const { rangeStart, rangeEnd } = parseRangeFlag(raw, now);
    return `${rangeStart}..${rangeEnd}`;
  };

  it("counts full days back from yesterday", () => {
    assert.equal(range("1d"), "2027-03-30..2027-03-30");
    assert.equal(range("30d"), "2027-03-01..2027-03-30");
    assert.equal(range("last-2w"), "2027-03-17..2027-03-30");
    assert.equal(range("1mo"), "2027-03-01..2027-03-30");
    assert.equal(range("3mo"), "2026-12-31..2027-03-30");
    assert.equal(range("1y"), "2026-03-31..2027-03-30");
    assert.equal(range("2026-11-01..2026-11-02"), "2026-11-01..2026-11-02");
  });

  it("refuses what has no clear meaning", () => {
    for (const raw of ["0d", "30", "30m", "99999d", "d"]) {
      assert.throws(() => range(raw), { subtype: "invalid_range" }, raw);
    }
  });

  it("needs an experiment only to save", () => {
    const args = ["--definition", "grid", "--config", "{}", "--exchange", "binance", "--range", "7d"];
    const parsed = parseEngineBacktestRunArgs([...args, "--no-persist"]);
    assert.equal(parsed.initialEquity, 10_000);
    assert.equal(parsed.experimentId, undefined);
    assert.throws(() => parseEngineBacktestRunArgs(args), { subtype: "missing_experiment" });
  });
});

describe("progress at a terminal", () => {
  it("redraws one line and takes it away at the end", () => {
    const written: string[] = [];
    const emit = createProgressEmitter("text", () => assert.fail("no JSON"), {
      isTTY: true,
      write: (text) => written.push(text),
    });
    emit("replay", 0);
    emit("replay", 0.01);
    emit("replay", 1);
    emit.end();
    assert.equal(written.length, 3);
    assert.match(written[1]!, /^\r\u001b\[K█{20} 100% {2}Replaying/);
    assert.equal(written[2], "\r\u001b[K");
  });

  it("stays silent without a terminal", () => {
    const emit = createProgressEmitter("text", () => assert.fail("no JSON"), {
      write: () => assert.fail("no line"),
    });
    emit("replay", 1);
    emit.end();
  });
});

describe("backtest report", () => {
  const common = {
    definitionId: "grid",
    exchange: "binance_perp_usdt",
    symbols: ["BTC/USDT:USDT"],
    rangeStart: "2026-12-01",
    rangeEnd: "2026-12-31",
    replayTimeframe: "1m",
    runtime: "native",
    engineVersion: "sha",
    persisted: false,
    coverageWarnings: [],
    coverageIssues: [],
    coverageNotice: { severity: "none", prefix: [], internal: [], other: [], messages: [] },
  } as const;

  it("puts the result first and says what is missing", () => {
    const text = runReport({
      ...common,
      metrics: {
        initialEquity: 10_000, finalEquity: 11_234.5, netPnl: 1_234.5, returnPct: 12.345, maxDrawdownPct: 5,
        sharpeRatio: 1.234, orderCount: 9, filledOrderCount: 8, canceledOrderCount: 1, tradeCount: 4,
        winningTrades: 3, losingTrades: 1, winRatePct: 75, feesPaid: 12, slippagePaid: 0, fundingPnl: -3.2,
        maxLeverage: 2.25, liquidated: true,
      },
      warnings: ["funding history missing for BTC"],
      fundingIncomplete: true,
      hold: { returnPct: 3.2, maxDrawdownPct: 8 },
      notes: ["slower runtime"],
    } satisfies EngineBacktestRunSuccess);
    for (const part of [
      /^Backtest finished · grid · BTC\/USDT:USDT/, /Return +\+12\.3[45]% {2}\(\+1,234\.50\)/, /10,000\.00 → 11,234\.50/,
      /Funding +-3\.20/, /Buy and hold +\+3\.20%, max drawdown 8\.00%/, /Fees +-12\.00/, /was liquidated/, /funding history is missing/, /• slower runtime/, /Not saved/,
    ]) assert.match(text, part);
  });

  it("lists the first places with their check, and says what the ranking is worth", () => {
    const point = (value: number, rank: number, returnPct: number) => ({
      rank,
      coordinate: { values: [value, 1] },
      status: "ok" as const,
      metrics: {
        returnPct, liquidationCount: 0, maxDrawdownPct: 1, sharpeRatio: 1, winRatePct: 50, netPnl: 1, finalEquity: 1, tradeCount: 1,
        selection: { returnPct: 7, maxDrawdownPct: 1, liquidated: false },
        validation: { returnPct: -100, maxDrawdownPct: 100, liquidated: true },
      },
    });
    const points = Array.from({ length: 12 }, (_, i) => point(10 + i, i + 1, 30 - i));
    const success = {
      ...common,
      mode: "range", searchMode: "standard", requestedCombinationCount: 12, sampled: false, combinationCount: 12,
      successfulCount: 12, failedCount: 0, liquidatedCount: 0, elapsedMs: 1_500, best: null, points, concurrency: 1,
      axes: [
        { path: ["a", "spacing", "value"], current: 1, values: [1] },
        { path: ["a", "size", "value"], current: 1, values: [1] },
      ],
      split: {
        validationFromMs: 1, selectionStart: "2026-12-01", selectionEnd: "2026-12-21", selectionDays: 21,
        validationStart: "2026-12-22", validationEnd: "2026-12-31", validationDays: 10,
      },
      check: { places: 10, profitable: 4 },
      fragileAxis: "a.spacing.value",
      inertAxes: ["a.size.value"],
      hold: { returnPct: -3, maxDrawdownPct: 8 },
      notes: [],
      fundingIncomplete: true,
      experimentUrl: "https://example.test/x",
      persisted: true,
    } satisfies EngineBacktestSweepSuccess;
    const text = sweepReport(success);
    const lines = text.split("\n");
    assert.match(lines[2]!, /of the first 21 days \(2026-12-01 to 2026-12-21\)\. The last 10 days .* only check it/);
    assert.match(lines[4]!, /^Place +spacing\.value +size\.value +Ranking return +Check return +Whole return/);
    assert.match(lines[6]!, /^ +1 +10 +1 +\+7\.00% +liquidated +\+30\.00%/);
    assert.equal(text.includes("+20.00%"), false);
    for (const part of [
      /The first 10\./, /Buy and hold: -3\.00%, max drawdown 8\.00%/, /4 of the first 10 places made money/,
      /Moving spacing\.value to the next value changes the result a lot/, /size\.value changed nothing/, /funding history is missing/,
    ]) assert.match(text, part);
    const unchecked = sweepReport({ ...success, split: null, check: null });
    assert.match(unchecked, /of the whole range\. No days were kept back/);
    assert.equal(unchecked.includes("Check return"), false);
    assert.match(text, /Saved: https:\/\/example\.test\/x/);
  });
});
