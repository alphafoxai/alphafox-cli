import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { brotliCompressSync } from "node:zlib";

import { BLOB_RUNTIME_FILES, type NativeProgramRef } from "../src/engine-backtest/fetch-runtime";
import { startNativeClient } from "../src/engine-backtest/native-client";
import { ensureNativeProgram, nativePlatform } from "../src/engine-backtest/native-program";
import type { EngineBacktestScenario, EngineBacktestTapeInput } from "../src/engine-backtest/types";

// Built files: tsc turns import() into require() in the test build.
const { openBacktest } = require(
  join(__dirname, "..", "..", "dist", "engine-backtest", "runtime.js")
) as typeof import("../src/engine-backtest/runtime");

const ORIGIN = "https://assets.example.test";
const MANIFEST_URL = `${ORIGIN}/manifest.json`;
const windows = process.platform === "win32";
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** Stands in for the Go program: same messages, no replay. */
const PROGRAM = `#!${process.execPath}
let input = Buffer.alloc(0), call, need = 0, held;
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const answer = (body) => {
  const { id, method, payload, handle } = call;
  if (method === "hello") return send({ id, result: { protocol: PROTOCOL, engineVersion: "sha-1" } });
  if (method === "prepareTape") { held = body.toString("hex"); return send({ id, result: { handle: "tape-1", fingerprint: held } }); }
  if (method === "strategyDefinitions") return send({ id, result: { env: Object.keys(process.env).filter((key) => !key.startsWith("__")), argv: process.argv.slice(2) } });
  if (method === "planBacktest") { process.stderr.write("panic: no luck\\n"); process.exit(3); }
  if (method === "runPreparedBacktest") {
    send({ id, progress: 0.5 });
    const wait = payload.runId === "slow" ? 60 : 1;
    return setTimeout(() => send({ id, result: { runId: payload.runId, handle, text: "é".repeat(300000) } }), wait);
  }
  send({ id, result: {} });
};
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    if (!call) {
      const at = input.indexOf(10);
      if (at < 0) return;
      call = JSON.parse(input.subarray(0, at));
      input = input.subarray(at + 1);
      need = call.buffers.reduce((sum, item) => sum + item.bytes, 0);
    }
    if (input.length < need) return;
    answer(input.subarray(0, need));
    input = input.subarray(need);
    call = undefined;
  }
});
`;
const program = (protocol = 1) => PROGRAM.replace("PROTOCOL", String(protocol));

function writeProgram(source: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "alphafox-native-")), "program");
  writeFileSync(path, source, { mode: 0o755 });
  return path;
}

const scenario = (runId: string) => ({ runId }) as unknown as EngineBacktestScenario;
const tape = {} as EngineBacktestTapeInput;

describe("native backtest program", { skip: windows && "starts a script" }, () => {
  it("prepares a tape once and serves several runs at the same time", async () => {
    const client = await startNativeClient(writeProgram(program()));
    try {
      assert.equal(client.concurrent, true);
      assert.equal(await client.version(), "sha-1");
      const candles = Uint8Array.from([1, 10, 255]).buffer;
      const prepared = await client.prepareTape(tape, { a: candles, b: Uint8Array.from([7]).buffer });
      assert.deepEqual(prepared, { handle: "tape-1", fingerprint: "010aff07" });
      assert.equal(candles.byteLength, 3);

      const finished: string[] = [];
      const progress: number[] = [];
      const run = async (runId: string) => {
        const result = await client.runPreparedBacktest("tape-1", scenario(runId), (value) => progress.push(value));
        finished.push(result.runId);
        return result as unknown as { text: string };
      };
      const [slow] = await Promise.all([run("slow"), run("fast")]);
      assert.deepEqual(finished, ["fast", "slow"]);
      assert.deepEqual(progress, [0.5, 0.5]);
      assert.equal(slow.text, "é".repeat(300000));
    } finally {
      client.terminate();
    }
  });

  it("gives the program no environment variables", async () => {
    process.env.ALPHAFOX_TEST_SECRET = "secret";
    const client = await startNativeClient(writeProgram(program()));
    try {
      const seen = (await client.strategyDefinitions()) as unknown as { env: string[]; argv: string[] };
      assert.deepEqual(seen, { env: [], argv: [] });
    } finally {
      delete process.env.ALPHAFOX_TEST_SECRET;
      client.terminate();
    }
  });

  it("reports a crash with the last output, also to calls made later", async () => {
    const client = await startNativeClient(writeProgram(program()));
    const plan = () => client.planBacktest({ definitionId: "grid", configSchemaVersion: 1, config: {} });
    const crashed = { subtype: "native_program_failed", details: { stderr: "panic: no luck" } };
    await assert.rejects(plan(), crashed);
    await assert.rejects(plan(), crashed);
  });

  it("refuses programs that speak another protocol, do not answer or are not there", async () => {
    await assert.rejects(startNativeClient(writeProgram(program(2))), /protocol 2, this CLI 1/);
    await assert.rejects(
      startNativeClient(writeProgram(`#!${process.execPath}\nprocess.stdin.resume();`), { startTimeoutMs: 300 }),
      /did not start in time/
    );
    await assert.rejects(startNativeClient(writeProgram(`#!${process.execPath}\nconsole.log("hi")`)), /unreadable answer/);
    await assert.rejects(startNativeClient("/nowhere/alphafox-backtest"), /Cannot start/);
  });
});

/** A release on a fake host; counts what is downloaded. */
function release(source: string, change: Partial<NativeProgramRef> = {}) {
  const packed = brotliCompressSync(source);
  const ref: NativeProgramRef = {
    url: `${ORIGIN}/program.br`,
    downloadBytes: packed.length,
    sha256: sha256(source),
    bytes: Buffer.byteLength(source),
    ...change,
  };
  const files: Record<string, string | Buffer> = { [ref.url]: packed };
  const requested: string[] = [];
  const fetchFile = (async (url: string | URL) => {
    requested.push(String(url));
    const body = files[String(url)];
    return body === undefined ? new Response("", { status: 404 }) : new Response(new Uint8Array(Buffer.from(body)));
  }) as typeof fetch;
  const cache = mkdtempSync(join(tmpdir(), "alphafox-native-cache-"));
  return { ref, files, requested, hooks: { fetch: fetchFile }, env: { ALPHAFOX_BACKTEST_RUNTIME_CACHE_DIR: cache } };
}

describe("native program download", () => {
  it("downloads once and replaces a changed file before it runs", async () => {
    const { ref, requested, hooks, env } = release("the program");
    const progress: number[] = [];
    const path = await ensureNativeProgram(ref, env, { ...hooks, onDownload: (value) => progress.push(value) });
    assert.equal(readFileSync(path, "utf8"), "the program");
    assert.equal(progress.at(-1), 1);
    assert.equal(await ensureNativeProgram(ref, env, hooks), path);
    assert.equal(requested.length, 1);

    writeFileSync(path, "something else");
    await ensureNativeProgram(ref, env, hooks);
    assert.equal(readFileSync(path, "utf8"), "the program");
    assert.equal(requested.length, 2);
  });

  it("keeps nothing that differs from the release", async () => {
    for (const change of [{ sha256: sha256("another program") }, { downloadBytes: 3 }, { bytes: 3 }]) {
      const { ref, hooks, env } = release("the program", change);
      await assert.rejects(ensureNativeProgram(ref, env, hooks));
      const root = join(env.ALPHAFOX_BACKTEST_RUNTIME_CACHE_DIR, "native", ref.sha256);
      assert.equal(existsSync(join(root, windows ? "alphafox-backtest.exe" : "alphafox-backtest")), false);
    }
  });
});

describe("choice of the backtest runtime", { skip: windows && "starts a script" }, () => {
  /** Adds the WASM files, whose client only knows its version. */
  function withWasm(given: ReturnType<typeof release>, native: unknown) {
    const contents = Object.fromEntries(
      Object.values(BLOB_RUNTIME_FILES).map((name) => [
        name,
        name === "node.mjs"
          ? "export const createNodeBacktestClient = () => ({ init: async () => {}, version: async () => 'wasm-1', terminate() {} });"
          : `content of ${name}`,
      ])
    );
    const order = [
      "tradingfox-backtest.wasm", "passivbot_kernel.wasm", "wasm_exec.js", "worker.mjs", "passivbot-kernel.mjs",
      "index.mjs", "node.mjs", "worker-node.mjs", "worker-node-path.mjs",
    ];
    for (const [name, body] of Object.entries(contents)) given.files[`${ORIGIN}/${name}`] = body;
    given.files[MANIFEST_URL] = JSON.stringify({
      version: "1", protocol: 1, native,
      hash: sha256(order.map((name) => contents[name]).join("")).slice(0, 16),
      ...Object.fromEntries(Object.entries(BLOB_RUNTIME_FILES).map(([key, name]) => [key, `${ORIGIN}/${name}`])),
    });
  }
  const open = async (given: ReturnType<typeof release>, env: NodeJS.ProcessEnv = {}) => {
    const { runtime } = await openBacktest({
      env: { ...given.env, ALPHAFOX_BACKTEST_WASM_MANIFEST_URL: MANIFEST_URL, ...env },
      verbose: false,
      deps: { resolveHooks: given.hooks },
    });
    const version = await runtime.client.version();
    const clients = await runtime.clients(3);
    runtime.close();
    return { kind: runtime.kind, note: runtime.notes.join(" ") || undefined, version, clients: new Set(clients).size };
  };

  it("runs the native program and leaves the WASM files alone", async () => {
    const given = release(program());
    withWasm(given, { protocol: 1, programs: { [nativePlatform()]: given.ref } });
    assert.deepEqual(await open(given), { kind: "native", note: undefined, version: "sha-1", clients: 1 });
    assert.deepEqual(given.requested, [MANIFEST_URL, given.ref.url]);
  });

  it("falls back to WASM and says why", async () => {
    const cases: Array<[string, (given: ReturnType<typeof release>) => unknown, RegExp]> = [
      ["an older release", () => undefined, /no native backtest program/],
      ["another machine", ({ ref }) => ({ protocol: 1, programs: { "plan9-x64": ref } }), /no native backtest program/],
      ["a newer protocol", ({ ref }) => ({ protocol: 2, programs: { [nativePlatform()]: ref } }), /no native backtest program/],
      ["a changed file", ({ ref }) => ({ protocol: 1, programs: { [nativePlatform()]: { ...ref, sha256: "0".repeat(64) } } }), /hash mismatch/],
      ["a missing file", ({ ref }) => ({ protocol: 1, programs: { [nativePlatform()]: { ...ref, url: `${ORIGIN}/gone` } } }), /HTTP 404/],
    ];
    for (const [name, native, note] of cases) {
      const given = release(program());
      withWasm(given, native(given));
      const opened = await open(given);
      assert.deepEqual([opened.kind, opened.version, opened.clients], ["wasm", "wasm-1", 3], name);
      assert.match(opened.note ?? "", note, name);
    }
    const broken = release("not a program");
    withWasm(broken, { protocol: 1, programs: { [nativePlatform()]: broken.ref } });
    assert.match((await open(broken)).note ?? "", /could not be used/);
  });

  it("uses WASM or an own program on request", async () => {
    const given = release(program());
    withWasm(given, { protocol: 1, programs: { [nativePlatform()]: given.ref } });
    const wasm = await open(given, { ALPHAFOX_BACKTEST_RUNTIME: "wasm" });
    assert.deepEqual([wasm.kind, wasm.note], ["wasm", undefined]);
    const own = await open(given, { ALPHAFOX_BACKTEST_PROGRAM: writeProgram(program()) });
    assert.equal(own.kind, "native");
    await assert.rejects(open(given, { ALPHAFOX_BACKTEST_PROGRAM: dirname(tmpdir()) }), /Cannot start/);
  });
});
