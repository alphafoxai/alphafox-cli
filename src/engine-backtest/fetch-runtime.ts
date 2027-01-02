import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { keepJsonFile, readJsonFile } from "../cache/json-file";
import { resolveRuntimeCacheRoot } from "../cache/paths";
import { pruneVersions } from "../cache/prune";
import { download, errorText } from "./download";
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

export type BlobRuntimeFileKey = keyof typeof BLOB_RUNTIME_FILES;

/** The order in which the release hash covers the files. */
const HASHED_RUNTIME_FILES: readonly BlobRuntimeFileKey[] = [
  "wasm",
  "passivbotKernel",
  "wasmExec",
  "worker",
  "passivbotKernelModule",
  "client",
  "node",
  "nodeWorker",
  "nodeWorkerPath",
];

/** Name of the folder of one release in the cache. */
export const RUNTIME_VERSION = /^[0-9a-f]{16}$/;

/** The release service answers within a second or not at all. */
const MANIFEST_TIMEOUT_MS = 10_000;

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
  /** SHA-256 of each file. Missing on older releases, which only have `hash`. */
  readonly sha256?: Readonly<Record<BlobRuntimeFileKey, string>>;
  /**
   * Set when the release service could not be reached: the time at which this
   * copy of its answer was saved.
   */
  readonly savedAt?: string;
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
  if (!RUNTIME_VERSION.test(hash)) {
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
    ...(record.sha256 === undefined ? {} : { sha256: readDigests(record.sha256) }),
  };
}

function readDigests(value: unknown): Record<BlobRuntimeFileKey, string> {
  const digests = (value ?? {}) as Record<string, unknown>;
  const keys = Object.keys(BLOB_RUNTIME_FILES) as BlobRuntimeFileKey[];
  return Object.fromEntries(
    keys.map((key) => {
      const digest = readRequiredString(digests[key], `sha256.${key}`);
      if (!/^[0-9a-f]{64}$/.test(digest)) {
        throw new EngineBacktestError({
          type: "runtime",
          subtype: "runtime_manifest_invalid",
          message: `Backtest runtime manifest sha256.${key} is not a SHA-256.`,
        });
      }
      return [key, digest];
    })
  ) as Record<BlobRuntimeFileKey, string>;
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

/**
 * The current release. When the service cannot be reached, the last answer it
 * gave is used, so that backtests keep working without a connection.
 */
export async function fetchRuntimeManifest(
  env: NodeJS.ProcessEnv = process.env,
  hooks?: FetchRuntimeHooks
): Promise<EngineBacktestBlobManifest> {
  const manifestUrl = resolveBacktestWasmManifestUrl(env);
  const savedCopy = join(
    resolveRuntimeCacheRoot(env),
    `manifest-${sha256(Buffer.from(manifestUrl)).slice(0, 16)}.json`
  );
  let body: unknown;
  try {
    body = await requestManifest(manifestUrl, hooks?.fetch ?? fetch);
  } catch (error) {
    const saved = await readJsonFile<{ savedAt: string; body: unknown }>(savedCopy);
    if (!saved) throw error;
    return { ...readManifest(saved.body, env), savedAt: saved.savedAt };
  }
  const manifest = readManifest(body, env);
  await keepJsonFile(savedCopy, { savedAt: new Date().toISOString(), body });
  return manifest;
}

async function requestManifest(
  manifestUrl: string,
  fetchImpl: typeof fetch
): Promise<unknown> {
  let reason: string;
  try {
    const response = await fetchImpl(manifestUrl, {
      cache: "no-cache",
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    });
    if (response.ok) return await response.json();
    reason = `HTTP ${response.status}`;
  } catch (error) {
    reason = errorText(error);
  }
  throw new EngineBacktestError({
    type: "runtime",
    subtype: "runtime_manifest_unavailable",
    message: `Backtest runtime manifest unavailable (${reason}).`,
    hint: "The first backtest needs access to the Engine runtime discovery API; later ones also run without it. For a local Engine build set ALPHAFOX_USE_LOCAL_BACKTEST=1.",
    details: { manifestUrl },
  });
}

/**
 * The files of a release are programs that run on this computer, so they may
 * only come from our own hosts, whatever the release service answers. Someone
 * who names another service with the environment variable also chooses its hosts.
 */
function readManifest(
  body: unknown,
  env: NodeJS.ProcessEnv
): EngineBacktestBlobManifest {
  const manifest = parseEngineBacktestBlobManifest(body);
  if (env.ALPHAFOX_BACKTEST_WASM_MANIFEST_URL?.trim()) return manifest;
  const urls = [
    ...(Object.keys(BLOB_RUNTIME_FILES) as BlobRuntimeFileKey[]).map(
      (key) => manifest[key]
    ),
    ...Object.values(manifest.nativePrograms).map((program) => program.url),
  ];
  const foreign = urls.find(
    (url) => !new URL(url).hostname.endsWith(".alphafox.app")
  );
  if (foreign) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_host_refused",
      message: `Backtest runtime manifest points to another host: ${foreign}`,
    });
  }
  return manifest;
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
  const manifest = knownManifest ?? (await fetchRuntimeManifest(env, hooks));
  const root = resolveRuntimeCacheRoot(env);
  const directory = hooks?.cacheDir ?? join(root, manifest.hash);
  const ready = {
    manifest,
    directory,
    nodeEntry: join(directory, BLOB_RUNTIME_FILES.node),
  };
  if (matchesRelease(await readRuntimeFiles(directory), manifest)) return ready;

  const keys = Object.keys(BLOB_RUNTIME_FILES) as BlobRuntimeFileKey[];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const files = Object.fromEntries(
      await Promise.all(
        keys.map(async (key) => [
          key,
          await download(manifest[key], { fetch: hooks?.fetch }),
        ])
      )
    ) as RuntimeFiles;
    if (!matchesRelease(files, manifest)) continue;

    const staging = `${directory}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(staging, { recursive: true });
      await mkdir(directory, { recursive: true });
      for (const key of keys) {
        const name = BLOB_RUNTIME_FILES[key];
        await writeFile(join(staging, name), files[key]);
        await rename(join(staging, name), join(directory, name));
      }
    } finally {
      await rm(staging, { force: true, recursive: true });
    }
    if (!hooks?.cacheDir) await pruneVersions(root, RUNTIME_VERSION, 2);
    return ready;
  }
  throw new EngineBacktestError({
    type: "runtime",
    subtype: "runtime_integrity_failed",
    message: `The downloaded backtest runtime differs from release ${manifest.hash}.`,
    hint: "Retry the download; no unverified runtime was cached.",
    details: { expectedHash: manifest.hash, directory },
  });
}

type RuntimeFiles = Record<BlobRuntimeFileKey, Buffer>;

async function readRuntimeFiles(
  directory: string
): Promise<RuntimeFiles | undefined> {
  try {
    return Object.fromEntries(
      await Promise.all(
        Object.entries(BLOB_RUNTIME_FILES).map(async ([key, name]) => [
          key,
          await readFile(join(directory, name)),
        ])
      )
    ) as RuntimeFiles;
  } catch {
    return undefined;
  }
}

/** Also true for older releases, whose manifest has one short hash of all files. */
function matchesRelease(
  files: RuntimeFiles | undefined,
  manifest: EngineBacktestBlobManifest
): boolean {
  if (!files) return false;
  const digests = manifest.sha256;
  if (digests) {
    return (Object.keys(digests) as BlobRuntimeFileKey[]).every(
      (key) => sha256(files[key]) === digests[key]
    );
  }
  const all = createHash("sha256");
  for (const key of HASHED_RUNTIME_FILES) all.update(files[key]);
  return all.digest("hex").slice(0, 16) === manifest.hash;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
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
