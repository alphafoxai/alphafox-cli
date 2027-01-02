import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import { EngineBacktestError } from "./errors";

export const BACKTEST_RUNTIME_PROTOCOL = 1;
export const DEFAULT_BACKTEST_WASM_MANIFEST_URL =
  "https://api.alphafox.app/control-plane/v1/backtest/runtime-manifest";

export const BLOB_RUNTIME_FILES = {
  wasm: "tradingfox-backtest.wasm",
  wasmExec: "wasm_exec.js",
  worker: "worker.mjs",
  client: "index.mjs",
  node: "node.mjs",
  nodeWorker: "worker-node.mjs",
  nodeWorkerPath: "worker-node-path.mjs",
  passivbotKernel: "passivbot_kernel.wasm",
  passivbotKernelModule: "passivbot-kernel.mjs",
} as const;

const HASHED_BLOB_RUNTIME_FILES = [
  BLOB_RUNTIME_FILES.wasm,
  BLOB_RUNTIME_FILES.passivbotKernel,
  BLOB_RUNTIME_FILES.wasmExec,
  BLOB_RUNTIME_FILES.worker,
  BLOB_RUNTIME_FILES.passivbotKernelModule,
  BLOB_RUNTIME_FILES.client,
  BLOB_RUNTIME_FILES.node,
  BLOB_RUNTIME_FILES.nodeWorker,
  BLOB_RUNTIME_FILES.nodeWorkerPath,
] as const;

export type BlobRuntimeFileKey = keyof typeof BLOB_RUNTIME_FILES;

/** The native program of one platform, packed with brotli. */
export interface NativeProgramRef {
  readonly url: string;
  readonly downloadBytes: number;
  /** Of the unpacked program. */
  readonly sha256: string;
  readonly bytes: number;
}

export interface EngineBacktestBlobManifest {
  readonly version: string;
  readonly hash: string;
  readonly protocol: number;
  readonly engineSha?: string;
  readonly packageVersion?: string;
  readonly wasm: string;
  readonly wasmExec: string;
  readonly worker: string;
  readonly client: string;
  readonly node: string;
  readonly nodeWorker: string;
  readonly nodeWorkerPath: string;
  readonly passivbotKernel: string;
  readonly passivbotKernelModule: string;
  /** By `<process.platform>-<process.arch>`. Empty on older releases. */
  readonly nativePrograms: Readonly<Record<string, NativeProgramRef>>;
}

export interface FetchRuntimeHooks {
  readonly fetch?: typeof fetch;
  readonly cacheDir?: string;
  /** Download of the native program, 0 to 1. */
  readonly onDownload?: (fraction: number) => void;
}

export function resolveBacktestWasmManifestUrl(
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env.ALPHAFOX_BACKTEST_WASM_MANIFEST_URL?.trim();
  if (override) return override;
  if (env.ALPHAFOX_PROFILE === "staging") {
    return "https://staging-api.alphafox.app/control-plane/v1/backtest/runtime-manifest";
  }
  if (env.ALPHAFOX_PROFILE === "local") {
    throw new EngineBacktestError({ type: "runtime", subtype: "runtime_manifest_unconfigured", message: "Local profile requires ALPHAFOX_BACKTEST_WASM_MANIFEST_URL or an explicit local Engine build." });
  }
  return DEFAULT_BACKTEST_WASM_MANIFEST_URL;
}

export function resolveRuntimeCacheDir(
  hash: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const override = env.ALPHAFOX_BACKTEST_RUNTIME_CACHE_DIR?.trim();
  if (override) {
    return join(override, hash);
  }
  const xdg = env.XDG_CACHE_HOME?.trim();
  return join(xdg || join(homedir(), ".cache"), "alphafox", "engine-backtest", hash);
}

export function parseEngineBacktestBlobManifest(
  value: unknown
): EngineBacktestBlobManifest {
  if (!value || typeof value !== "object") {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_manifest_invalid",
      message: "Backtest runtime manifest is not an object.",
    });
  }
  const record = value as Record<string, unknown>;
  if (record.protocol !== BACKTEST_RUNTIME_PROTOCOL) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_protocol_mismatch",
      message: `Backtest runtime protocol is incompatible (got ${String(record.protocol)}, expected ${BACKTEST_RUNTIME_PROTOCOL}).`,
    });
  }
  const hash = readRequiredString(record.hash, "hash");
  if (!/^[0-9a-f]{16}$/.test(hash)) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_manifest_invalid",
      message: "Backtest runtime manifest hash must be 16 lowercase hex characters.",
    });
  }
  const passivbotKernel = readRequiredHttps(
    record.passivbotKernel,
    "passivbotKernel"
  );
  const passivbotKernelModule = readRequiredHttps(
    record.passivbotKernelModule,
    "passivbotKernelModule"
  );
  return {
    version: readRequiredString(record.version, "version"),
    hash,
    protocol: BACKTEST_RUNTIME_PROTOCOL,
    engineSha: readOptionalString(record.engineSha),
    packageVersion: readOptionalString(record.packageVersion),
    wasm: readRequiredHttps(record.wasm, "wasm"),
    wasmExec: readRequiredHttps(record.wasmExec, "wasmExec"),
    worker: readRequiredHttps(record.worker, "worker"),
    client: readRequiredHttps(record.client, "client"),
    node: readRequiredHttps(record.node, "node"),
    nodeWorker: readRequiredHttps(record.nodeWorker, "nodeWorker"),
    nodeWorkerPath: readRequiredHttps(record.nodeWorkerPath, "nodeWorkerPath"),
    passivbotKernel,
    passivbotKernelModule,
    nativePrograms: readNativePrograms(record.native),
  };
}

/** Message format this CLI speaks with the program. */
export const NATIVE_PROGRAM_PROTOCOL = 1;

/**
 * Entries this CLI cannot use are left out: the WASM files of the same release
 * do the same work, so they must not stop a backtest.
 */
function readNativePrograms(
  value: unknown
): Readonly<Record<string, NativeProgramRef>> {
  const native = value as
    | { protocol?: unknown; programs?: Record<string, Partial<NativeProgramRef>> }
    | undefined;
  if (native?.protocol !== NATIVE_PROGRAM_PROTOCOL || !native.programs) return {};
  return Object.fromEntries(
    Object.entries(native.programs).filter(
      (entry): entry is [string, NativeProgramRef] =>
        typeof entry[1]?.url === "string" &&
        entry[1].url.startsWith("https://") &&
        /^[0-9a-f]{64}$/.test(entry[1].sha256 ?? "") &&
        Number.isSafeInteger(entry[1].bytes) &&
        Number.isSafeInteger(entry[1].downloadBytes)
    )
  );
}

export async function fetchRuntimeManifest(
  env: NodeJS.ProcessEnv = process.env,
  hooks?: FetchRuntimeHooks
): Promise<EngineBacktestBlobManifest> {
  const fetchImpl = hooks?.fetch ?? fetch;
  const manifestUrl = resolveBacktestWasmManifestUrl(env);
  let response: Response;
  try {
    response = await fetchImpl(manifestUrl, { cache: "no-cache" });
  } catch (error) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_manifest_unavailable",
      message: `Cannot load backtest runtime manifest: ${error instanceof Error ? error.message : String(error)}`,
      hint: "Check network access to the Engine runtime discovery API, or set ALPHAFOX_USE_LOCAL_BACKTEST=1 with a local Engine build.",
      details: { manifestUrl },
    });
  }
  if (!response.ok) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_manifest_unavailable",
      message: `Backtest runtime manifest unavailable (HTTP ${response.status}).`,
      hint: "Check network access to the Engine runtime discovery API, or set ALPHAFOX_USE_LOCAL_BACKTEST=1 with a local Engine build.",
      details: { manifestUrl, status: response.status },
    });
  }
  return parseEngineBacktestBlobManifest(await response.json());
}

export async function ensureBlobRuntime(
  env: NodeJS.ProcessEnv = process.env,
  hooks?: FetchRuntimeHooks,
  knownManifest?: EngineBacktestBlobManifest
): Promise<{
  readonly manifest: EngineBacktestBlobManifest;
  readonly directory: string;
  readonly nodeEntry: string;
}> {
  const fetchImpl = hooks?.fetch ?? fetch;
  const manifest = knownManifest ?? (await fetchRuntimeManifest(env, hooks));
  const directory = hooks?.cacheDir ?? resolveRuntimeCacheDir(manifest.hash, env);
  if (await runtimeMatchesHash(directory, manifest.hash)) {
    return {
      manifest,
      directory,
      nodeEntry: join(directory, BLOB_RUNTIME_FILES.node),
    };
  }

  await mkdir(dirname(directory), { recursive: true });
  let actualHash = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const staging = `${directory}.${process.pid}.${randomUUID()}.tmp`;
    await mkdir(staging, { recursive: true });
    try {
      for (const key of Object.keys(BLOB_RUNTIME_FILES) as BlobRuntimeFileKey[]) {
        await downloadFile(
          fetchImpl,
          manifest[key],
          join(staging, BLOB_RUNTIME_FILES[key])
        );
      }
      if (!(await allRuntimeFilesExist(staging))) {
        continue;
      }
      actualHash = await hashBlobRuntime(staging);
      if (actualHash !== manifest.hash) {
        continue;
      }

      await mkdir(directory, { recursive: true });
      for (const fileName of Object.values(BLOB_RUNTIME_FILES)) {
        await rename(join(staging, fileName), join(directory, fileName));
      }
      if (await runtimeMatchesHash(directory, manifest.hash)) {
        return {
          manifest,
          directory,
          nodeEntry: join(directory, BLOB_RUNTIME_FILES.node),
        };
      }
    } finally {
      await rm(staging, { force: true, recursive: true });
    }
  }
  throw new EngineBacktestError({
    type: "runtime",
    subtype: "runtime_integrity_failed",
    message: `Backtest runtime hash mismatch: expected ${manifest.hash}, received ${actualHash}.`,
    hint: "Retry the download; no unverified runtime was cached.",
    details: { expectedHash: manifest.hash, actualHash, directory },
  });
}

async function runtimeMatchesHash(
  directory: string,
  expectedHash: string
): Promise<boolean> {
  if (!(await allRuntimeFilesExist(directory))) {
    return false;
  }
  try {
    return (await hashBlobRuntime(directory)) === expectedHash;
  } catch {
    return false;
  }
}

async function allRuntimeFilesExist(directory: string): Promise<boolean> {
  return (
    await Promise.all(
      Object.values(BLOB_RUNTIME_FILES).map((fileName) =>
        fileExists(join(directory, fileName))
      )
    )
  ).every(Boolean);
}

async function downloadFile(
  fetchImpl: typeof fetch,
  url: string,
  target: string
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_download_failed",
      message: `Cannot download backtest runtime ${url}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (!response.ok || !response.body) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_download_failed",
      message: `Backtest runtime file unavailable (${url} HTTP ${response.status}).`,
    });
  }
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await pipeline(
      Readable.fromWeb(response.body as NodeReadableStream),
      createWriteStream(tmp)
    );
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
}

async function hashBlobRuntime(directory: string): Promise<string> {
  const digest = createHash("sha256");
  for (const fileName of HASHED_BLOB_RUNTIME_FILES) {
    for await (const chunk of createReadStream(join(directory, fileName))) {
      digest.update(chunk);
    }
  }
  return digest.digest("hex").slice(0, 16);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function readRequiredHttps(value: unknown, field: string): string {
  const text = readRequiredString(value, field);
  if (!text.startsWith("https://")) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_manifest_invalid",
      message: `Backtest runtime manifest ${field} must be an https URL.`,
    });
  }
  return text;
}

function readRequiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_manifest_invalid",
      message: `Backtest runtime manifest is missing ${field}.`,
    });
  }
  return value.trim();
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
