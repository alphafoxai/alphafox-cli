import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { pruneVersions } from "../src/cache/prune";
import { download } from "../src/engine-backtest/download";
import { ExchangeData, type ExchangeModule } from "../src/engine-backtest/exchange-data";
import { BLOB_RUNTIME_FILES, ensureBlobRuntime, fetchRuntimeManifest } from "../src/engine-backtest/fetch-runtime";
import type { EngineBacktestTapeInput, TapeExchangeDefinition } from "../src/engine-backtest/types";

const temporary = () => mkdtempSync(join(tmpdir(), "alphafox-cache-"));
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

describe("release of the backtest runtime", () => {
  const release = (origin = "https://assets.alphafox.app", change: Record<string, unknown> = {}) => {
    const files = Object.entries(BLOB_RUNTIME_FILES);
    return {
      version: "1",
      protocol: 1,
      hash: "0123456789abcdef",
      ...Object.fromEntries(files.map(([key, name]) => [key, `${origin}/r/${name}`])),
      sha256: Object.fromEntries(files.map(([key, name]) => [key, sha256(`content of ${name}`)])),
      ...change,
    };
  };
  /** Serves a manifest and files; `online` can be switched off. */
  const service = (manifest: unknown) => {
    const state = { online: true, requests: 0 };
    const fetchFile = (async (url: string | URL) => {
      state.requests += 1;
      if (!state.online) throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND") });
      const name = String(url).split("/").at(-1)!;
      return name === "runtime-manifest" ? Response.json(manifest) : new Response(`content of ${name}`);
    }) as typeof fetch;
    return { state, hooks: { fetch: fetchFile }, env: { ALPHAFOX_BACKTEST_RUNTIME_CACHE_DIR: temporary() } };
  };

  it("checks every file against its own SHA-256", async () => {
    const good = service(release());
    const { directory } = await ensureBlobRuntime(good.env, good.hooks);
    assert.equal(readFileSync(join(directory, "node.mjs"), "utf8"), "content of node.mjs");

    const digests = release().sha256;
    const bad = service(release(undefined, { sha256: { ...digests, wasm: sha256("something else") } }));
    await assert.rejects(ensureBlobRuntime(bad.env, bad.hooks), { subtype: "runtime_integrity_failed" });
    assert.equal(existsSync(join(bad.env.ALPHAFOX_BACKTEST_RUNTIME_CACHE_DIR, "0123456789abcdef")), false);

    const { wasm: _wasm, ...missing } = digests;
    const incomplete = service(release(undefined, { sha256: missing }));
    await assert.rejects(ensureBlobRuntime(incomplete.env, incomplete.hooks), { subtype: "runtime_manifest_invalid" });
  });

  it("takes programs only from our own hosts", async () => {
    for (const origin of ["https://assets.example.test", "https://alphafox.app.example.test", "https://notalphafox.app"]) {
      const { env, hooks } = service(release(origin));
      await assert.rejects(fetchRuntimeManifest(env, hooks), { subtype: "runtime_host_refused" }, origin);
    }
    const program = { url: "https://example.test/p", downloadBytes: 1, bytes: 1, sha256: "0".repeat(64) };
    const native = service(release(undefined, { native: { protocol: 1, programs: { "linux-x64": program } } }));
    await assert.rejects(fetchRuntimeManifest(native.env, native.hooks), { subtype: "runtime_host_refused" });

    const own = service(release("https://assets.example.test"));
    const env = { ...own.env, ALPHAFOX_BACKTEST_WASM_MANIFEST_URL: "https://example.test/runtime-manifest" };
    assert.equal((await fetchRuntimeManifest(env, own.hooks)).version, "1", "a service that the user names");
  });

  it("runs the saved release without a connection, and says so", async () => {
    const { state, env, hooks } = service(release());
    assert.equal((await ensureBlobRuntime(env, hooks)).manifest.savedAt, undefined);
    state.online = false;
    state.requests = 0;
    const offline = await ensureBlobRuntime(env, hooks);
    assert.match(offline.manifest.savedAt ?? "", /^\d{4}-/);
    assert.equal(state.requests, 1, "only the manifest was asked for");

    const first = service(release());
    first.state.online = false;
    await assert.rejects(fetchRuntimeManifest(first.env, first.hooks), /unavailable \(getaddrinfo ENOTFOUND\)/);
  });

  it("gives up on a download that stops or is too long", async () => {
    const silent = (async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(3));
            init.signal!.addEventListener("abort", () => controller.error(init.signal!.reason));
          },
        })
      )) as unknown as typeof fetch;
    await assert.rejects(download("https://x.test/a", { fetch: silent, stallMs: 30 }), /no data for 0\.03 s/);
    await assert.rejects(download("https://x.test/a", { fetch: silent, maxBytes: 2 }), /larger than the release says/);
  });
});

describe("old versions in the cache", () => {
  it("keeps the newest ones and removes abandoned downloads", async () => {
    const root = temporary();
    const add = (name: string, ageDays: number) => {
      mkdirSync(join(root, name));
      const time = Date.now() / 1000 - ageDays * 86_400;
      utimesSync(join(root, name), time, time);
    };
    add("aaaa", 3);
    add("bbbb", 1);
    add("cccc", 2);
    add("aaaa.1.tmp", 2);
    add("dddd.1.tmp", 0);
    add("native", 9);
    await pruneVersions(root, /^[a-f]{4}$/, 2);
    assert.deepEqual(readdirSync(root).sort(), ["bbbb", "cccc", "dddd.1.tmp", "native"]);
    await pruneVersions(join(root, "missing"), /./, 1);
  });
});

describe("data kept from an exchange", () => {
  const DAY = 86_400_000;
  const LEAD = DAY / 3;
  const START = Date.parse("2026-11-01T00:00:00Z");
  const exchange = { id: "binance_perp_usdt", label: "Binance", ccxtId: "fake" } as TapeExchangeDefinition;
  const SYMBOL = "BTC/USDT:USDT";

  function venue() {
    const state = { online: true, funding: 0 };
    class NetworkError extends Error {}
    class Fake {
      markets: Record<string, Record<string, unknown>> = {};
      async loadMarkets() {
        if (!state.online) throw new NetworkError("offline");
        this.markets = { [SYMBOL]: { id: "BTCUSDT", swap: true, info: { raw: "large" } } };
        return this.markets;
      }
      async fetchTime() {
        if (!state.online) throw new NetworkError("offline");
        return 42;
      }
      async fetchFundingRateHistory(_symbol: string, since = 0) {
        state.funding += 1;
        if (!state.online) throw new NetworkError("offline");
        return [{ timestamp: since, fundingRate: 0.5 }];
      }
    }
    const cacheDir = temporary();
    const open = async (firstDay: number, lastDay: number) => {
      const range = { fromMs: START + firstDay * DAY, toMs: START + (lastDay + 1) * DAY, rangeStart: "", rangeEnd: "" };
      const data = new ExchangeData(cacheDir, range, async () => ({ fake: Fake, NetworkError }) as unknown as ExchangeModule);
      const client = await data.open(exchange, {});
      await client.loadMarkets();
      return { data, client, range };
    };
    /** What the runner does with a range: read, then keep. */
    const load = async (firstDay: number, lastDay: number) => {
      const { data, client, range } = await open(firstDay, lastDay);
      const entries = await client.fetchFundingRateHistory(SYMBOL, range.fromMs - LEAD);
      const samples = entries.map(({ timestamp, fundingRate }) => ({ timestamp, rate: fundingRate }));
      await data.keepFunding(exchange.id, { fundingRates: { [SYMBOL]: samples } } as unknown as EngineBacktestTapeInput);
      return entries;
    };
    return { state, open, load };
  }

  it("reads past funding once, also for a part of the range or two that touch", async () => {
    const { state, load, open } = venue();
    const first = await load(0, 4);
    assert.deepEqual(await load(0, 4), first);
    assert.equal(state.funding, 1);
    await load(5, 9);
    assert.equal(state.funding, 2);
    assert.deepEqual(
      (await load(0, 9)).map((entry) => entry.timestamp),
      [START - LEAD, START + 5 * DAY - LEAD]
    );
    assert.equal(state.funding, 2, "both parts are there");

    const { client } = await open(0, 9);
    assert.equal((await client.fetchFundingRateHistory(SYMBOL, undefined, 100, { pageNo: 1 })).length, 2);
    assert.deepEqual(await client.fetchFundingRateHistory(SYMBOL, undefined, 100, { pageNo: 2 }), []);

    await load(20, 21);
    assert.equal(state.funding, 3, "a gap is not filled with nothing");
    await load(0, 21);
    assert.equal(state.funding, 4);
  });

  it("does not keep a range whose last settlements may be missing", async () => {
    const { state, load } = venue();
    const today = Math.floor((Date.now() - START) / DAY);
    await load(today - 1, today);
    await load(today - 1, today);
    assert.equal(state.funding, 2);
  });

  it("uses the saved markets only when the exchange cannot be reached", async () => {
    const { state, open } = venue();
    state.online = false;
    await assert.rejects(open(0, 1), /offline/, "nothing is saved yet");
    state.online = true;
    const online = await open(0, 1);
    assert.equal(online.data.offlineSince, undefined);
    assert.equal(await online.client.fetchTime(), 42);

    state.online = false;
    const offline = await open(0, 1);
    assert.match(offline.data.offlineSince ?? "", /^\d{4}-/);
    assert.deepEqual(offline.client.markets, { [SYMBOL]: { id: "BTCUSDT", swap: true } });
    assert.ok((await offline.client.fetchTime()) > START);
    await assert.rejects(offline.client.fetchFundingRateHistory(SYMBOL, 0), /offline/);
  });
});

describe("packed exchanges", () => {
  const dist = join(__dirname, "..", "..", "dist");

  it("has the class of every exchange that the runner offers, and the licenses", () => {
    const source = readFileSync(join(dist, "exchanges.mjs"), "utf8");
    const runner = readFileSync(join(dist, "..", "vendor", "backtest-runner", "lib", "exchanges.mjs"), "utf8");
    const ids = [...runner.matchAll(/ccxtId: "([a-z]+)"/g)].map((match) => match[1]!);
    assert.equal(ids.length, 5);
    const exported = source.slice(source.lastIndexOf("export{"));
    for (const id of [...ids, "NetworkError"]) assert.match(exported, new RegExp(`\\b${id}\\b`));
    const licenses = readFileSync(join(dist, "exchanges.LICENSES.txt"), "utf8");
    for (const name of ["ccxt", "ws", "undici", "@noble/curves"]) assert.ok(licenses.includes(`${name} `), name);
  });

  it("keeps ccxt out of what users install", () => {
    const { dependencies } = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8"));
    assert.deepEqual(Object.keys(dependencies), ["ajv"]);
  });
});
