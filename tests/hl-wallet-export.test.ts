import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";

import type { ProfileConfig } from "../src/config/profiles";
import type { ApiRequestOptions, ApiResponse } from "../src/http/client";
import { csvLine, parseCsv, parseFillCsv } from "../src/hl-wallet/csv";
import { CliError } from "../src/errors";
import { HlWalletExportError } from "../src/hl-wallet/errors";
import { HlWalletExporter } from "../src/hl-wallet/export";
import { parseHlWalletExportArgs } from "../src/hl-wallet/parse-args";
import { RoundTripBuilder } from "../src/hl-wallet/round-trips";

const ADDRESS = "0x0a506b1e47726e769949086ea60b5b01cbaf956a";
const PROFILE = {
  name: "local",
  apiBaseUrl: "http://127.0.0.1:3000/api/v1",
} as unknown as ProfileConfig;

function response(status: number, json: unknown, headers: Record<string, string> = {}): ApiResponse {
  return {
    status,
    headers: new Headers(headers),
    bodyText: JSON.stringify(json),
    requestId: "req",
    json,
  };
}

function coverage(applied: string[], missing: string[] = []) {
  return {
    generated_at: "2026-10-17T00:00:00Z",
    stale: false,
    complete: false,
    applied,
    partial: [],
    provisional: [],
    missing,
    error: [],
    review: [],
    waiting: [],
  };
}

function fill(day: string, n: number, extra: Record<string, string> = {}) {
  return {
    day,
    source: "reservoir_fills",
    source_object: "fills.parquet",
    row_index: String(n),
    address: ADDRESS,
    coin: "BTC",
    asset_class: "perp",
    side: "buy",
    direction: "Open Long",
    event_time: `${day}T01:00:00.000Z`,
    price: "100",
    size: "1",
    start_position: "0",
    realized_pnl: "0",
    fee: "0.1",
    fee_token: "USDC",
    order_id: String(n),
    trade_id: String(1000 - n),
    ...extra,
  };
}

interface FakeApi {
  readonly calls: string[];
  readonly api: (options: ApiRequestOptions) => Promise<ApiResponse>;
}

/** Serves fills per day in pages of `pageSize` from `days`, plus a summary. */
function fakeApi(
  days: Record<string, { status: "applied" | "missing"; fills: object[] }>,
  options: {
    pageSize?: number;
    conflictOnce?: string;
    rateLimitOnce?: boolean;
    summary?: Record<string, number>;
  } = {}
): FakeApi {
  const calls: string[] = [];
  let conflicted = false;
  let limited = false;
  const pageSize = options.pageSize ?? 2;
  return {
    calls,
    api: async (req) => {
      calls.push(req.path);
      const url = new URL(`http://x${req.path}`);
      if (url.pathname === "/api/v1/hl-wallet/summary") {
        const counts =
          options.summary ??
          Object.fromEntries(
            Object.entries(days)
              .filter(([, d]) => d.status === "applied" && d.fills.length > 0)
              .map(([day, d]) => [day, d.fills.length])
          );
        return response(200, {
          status: "partial",
          days: Object.entries(counts).map(([day, fills]) => ({ day, fills })),
        });
      }
      if (options.rateLimitOnce && !limited) {
        limited = true;
        return response(429, { error: "rate_limited", message: "slow down" }, { "retry-after": "1" });
      }
      const day = url.searchParams.get("day")!;
      const cursor = url.searchParams.get("cursor");
      if (options.conflictOnce === day && cursor && !conflicted) {
        conflicted = true;
        return response(409, { error: "analytics_unavailable", message: "republished" });
      }
      const entry = days[day] ?? { status: "missing", fills: [] };
      const offset = cursor ? Number(cursor) : 0;
      const data = entry.fills.slice(offset, offset + pageSize);
      const next = offset + pageSize < entry.fills.length ? String(offset + pageSize) : null;
      return response(200, {
        status: "partial",
        coverage:
          entry.status === "applied" ? coverage([day]) : coverage([], [day]),
        data,
        page: { limit: 1000, has_more: next !== null, next_cursor: next },
      });
    },
  };
}

function exporter(api: FakeApi["api"], sleeps: number[] = []) {
  let clock = 0;
  return new HlWalletExporter({
    apiRequest: api,
    profile: PROFILE,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
}

function readDay(dir: string, day: string) {
  return parseFillCsv(
    gunzipSync(readFileSync(join(dir, ADDRESS, "fills", `${day}.csv.gz`))).toString("utf8")
  );
}

describe("hl_wallet export", () => {
  it("walks each day's pages in archive order, restarts a republished day, and checks counts", async () => {
    const out = mkdtempSync(join(tmpdir(), "hl-export-"));
    try {
      const day1 = [1, 2, 3].map((n) => fill("2026-10-14", n));
      const fake = fakeApi(
        {
          "2026-10-14": { status: "applied", fills: day1 },
          "2026-10-15": { status: "applied", fills: [] },
          "2026-10-16": { status: "missing", fills: [] },
        },
        { conflictOnce: "2026-10-14" }
      );
      const result = await exporter(fake.api).exportWallet(
        ADDRESS,
        { from: "2026-10-14", to: "2026-10-16", out },
        "2026-10-17"
      );
      assert.equal(result.fills, 3);
      assert.equal(result.applied, 2);
      assert.deepEqual(result.notFinal, { missing: ["2026-10-16"] });
      assert.equal(result.verified, "all_applied_days");
      assert.deepEqual(result.mismatches, []);
      // Trade ids descend while the archive order ascends: the file keeps the archive order.
      assert.deepEqual(
        readDay(out, "2026-10-14").map((r) => r.order_id),
        ["1", "2", "3"]
      );
      // First page, a 409 on the cursor page, then the day again from the start.
      const day1Calls = fake.calls.filter((c) => c.includes("day=2026-10-14"));
      assert.equal(day1Calls.length, 4);
      assert.ok(!day1Calls[2]!.includes("cursor="));
      assert.ok(fake.calls.some((c) => c.includes("/summary?") && c.includes("range=7d")));
      const manifest = JSON.parse(readFileSync(join(out, ADDRESS, "manifest.json"), "utf8"));
      assert.deepEqual(manifest.days["2026-10-14"], { status: "applied", rows: 3, expected: 3 });
      assert.equal(manifest.days["2026-10-16"].status, "missing");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("reports an applied day whose rows differ from the summary", async () => {
    const out = mkdtempSync(join(tmpdir(), "hl-export-"));
    try {
      const fake = fakeApi(
        { "2026-10-16": { status: "applied", fills: [fill("2026-10-16", 1)] } },
        { summary: { "2026-10-16": 2 } }
      );
      const result = await exporter(fake.api).exportWallet(
        ADDRESS,
        { from: "2026-10-16", to: "2026-10-16", out },
        "2026-10-17"
      );
      assert.deepEqual(result.mismatches, [{ day: "2026-10-16", exported: 1, expected: 2 }]);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("resumes applied days and fetches days that were not final again", async () => {
    const out = mkdtempSync(join(tmpdir(), "hl-export-"));
    try {
      const days = {
        "2026-10-15": { status: "applied" as const, fills: [fill("2026-10-15", 1)] },
        "2026-10-16": { status: "missing" as const, fills: [] },
      };
      await exporter(fakeApi(days).api).exportWallet(ADDRESS, { from: "2026-10-15", to: "2026-10-16", out }, "2026-10-17");
      const second = fakeApi({ ...days, "2026-10-16": { status: "applied", fills: [fill("2026-10-16", 2)] } });
      const result = await exporter(second.api).exportWallet(ADDRESS, { from: "2026-10-15", to: "2026-10-16", out }, "2026-10-17");
      assert.equal(result.resumedDays, 1);
      assert.equal(second.calls.filter((c) => c.includes("day=2026-10-15")).length, 0);
      assert.equal(result.fills, 2);
      assert.deepEqual(result.notFinal, {});
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("waits out a rate limit using Retry-After and fails fast on 401", async () => {
    const out = mkdtempSync(join(tmpdir(), "hl-export-"));
    try {
      const sleeps: number[] = [];
      const fake = fakeApi({ "2026-10-16": { status: "applied", fills: [] } }, { rateLimitOnce: true });
      await exporter(fake.api, sleeps).exportWallet(ADDRESS, { from: "2026-10-16", to: "2026-10-16", out }, "2026-10-17");
      assert.ok(sleeps.includes(1000));
      await assert.rejects(
        exporter(async () => response(401, { error: "unauthorized", message: "Authentication required." })).exportWallet(
          ADDRESS,
          { from: "2026-10-16", to: "2026-10-16", out },
          "2026-10-17"
        ),
        (err: unknown) => err instanceof CliError && err.status === 401
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("hl_wallet export round trips", () => {
  it("replays same-millisecond fills in archive order and labels carried-in trips", () => {
    const at = "2026-10-15T08:00:00.123Z";
    const builder = new RoundTripBuilder();
    for (const row of [
      { coin: "ETH", asset_class: "perp", side: "sell", size: "1", start_position: "3", event_time: "2026-10-15T07:00:00Z", order_id: "a" },
      { coin: "ETH", asset_class: "perp", side: "sell", size: "2", start_position: "2", event_time: "2026-10-15T07:01:00Z", order_id: "b" },
      { coin: "BTC", asset_class: "perp", side: "buy", size: "2", start_position: "0", event_time: at, trade_id: "30", order_id: "1" },
      { coin: "BTC", asset_class: "perp", side: "buy", size: "3", start_position: "2", event_time: at, trade_id: "20", order_id: "2" },
      { coin: "BTC", asset_class: "perp", side: "sell", size: "5", start_position: "5", event_time: at, trade_id: "10", order_id: "3" },
      { coin: "@107", asset_class: "spot", side: "buy", size: "1", start_position: "9", event_time: at },
    ]) {
      builder.add(row);
    }
    const trips = builder.finish();
    assert.equal(builder.discontinuities, 0);
    const btc = trips.find((t) => t.coin === "BTC")!;
    assert.equal(btc.status, "closed");
    assert.equal(btc.maxPosition, "5");
    const eth = trips.find((t) => t.coin === "ETH")!;
    assert.equal(eth.status, "carried_in");
    assert.equal(eth.closeTime, "2026-10-15T07:01:00Z");
    assert.equal(trips.length, 2);
  });

  it("treats float noise in start_position as continuous", () => {
    const builder = new RoundTripBuilder();
    builder.add({ coin: "WLD", asset_class: "perp", side: "sell", size: "964.7", start_position: "4349554.0000000002", event_time: "2026-06-01T14:48:13.402Z" });
    builder.add({ coin: "WLD", asset_class: "perp", side: "sell", size: "1", start_position: "4348589.2999999998", event_time: "2026-06-01T14:48:13.402Z" });
    assert.equal(builder.discontinuities, 0);
  });

  it("counts a fill that does not continue the previous end", () => {
    const builder = new RoundTripBuilder();
    builder.add({ coin: "SOL", asset_class: "perp", side: "buy", size: "1", start_position: "0", event_time: "2026-10-15T01:00:00Z" });
    builder.add({ coin: "SOL", asset_class: "perp", side: "buy", size: "1", start_position: "4", event_time: "2026-10-15T02:00:00Z" });
    assert.equal(builder.discontinuities, 1);
    assert.equal(builder.finish()[0]!.discontinuities, 1);
  });
});

describe("hl_wallet export arguments and csv", () => {
  it("accepts an address file, lowercases, dedupes and defaults --to to today", () => {
    const dir = mkdtempSync(join(tmpdir(), "hl-args-"));
    try {
      const file = join(dir, "wallets.txt");
      writeFileSync(file, `# list\n${ADDRESS.toUpperCase().replace("0X", "0x")} L01\n${ADDRESS}\n`);
      const parsed = parseHlWalletExportArgs(["--addresses", `@${file}`, "--from", "2026-10-01", "--out", dir], { today: "2026-10-17" });
      assert.deepEqual(parsed.addresses, [ADDRESS]);
      assert.equal(parsed.to, "2026-10-17");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects shortened addresses, future days and over-long spans", () => {
    for (const args of [
      ["--address", "0x0a50…956a", "--from", "2026-10-01", "--out", "x"],
      ["--address", ADDRESS, "--from", "2026-10-01", "--to", "2026-10-18", "--out", "x"],
      ["--address", ADDRESS, "--from", "2025-01-01", "--out", "x"],
      ["--address", ADDRESS, "--from", "2026-02-30", "--out", "x"],
      ["--address", ADDRESS, "--from", "2026-10-01"],
    ]) {
      assert.throws(
        () => parseHlWalletExportArgs(args, { today: "2026-10-17" }),
        (err: unknown) => err instanceof HlWalletExportError && err.type === "usage",
        args.join(" ")
      );
    }
  });

  it("round-trips cells with commas, quotes and newlines", () => {
    const line = csvLine(["a,b", 'say "hi"', "x\ny", ""]);
    assert.deepEqual(parseCsv(line), [["a,b", 'say "hi"', "x\ny", ""]]);
  });
});
