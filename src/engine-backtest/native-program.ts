import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";

import { resolveRuntimeCacheRoot } from "../cache/paths";
import { pruneVersions } from "../cache/prune";
import { download } from "./download";
import { EngineBacktestError } from "./errors";
import {
  RUNTIME_VERSION,
  type FetchRuntimeHooks,
  type NativeProgramRef,
} from "./fetch-runtime";

/** Name of this machine in the release manifest. */
export function nativePlatform(): string {
  return `${process.platform}-${process.arch}`;
}

/**
 * Path of the native program, downloaded if it is not there yet. The file is
 * checked against the release's SHA-256 every time, because it is about to run.
 */
export async function ensureNativeProgram(
  program: NativeProgramRef,
  env: NodeJS.ProcessEnv = process.env,
  hooks?: FetchRuntimeHooks
): Promise<string> {
  const root = resolveRuntimeCacheRoot(env);
  const file = join(
    root,
    "native",
    program.sha256,
    process.platform === "win32" ? "alphafox-backtest.exe" : "alphafox-backtest"
  );
  if ((await fileSha256(file)) === program.sha256) return file;

  const packed = await download(program.url, {
    fetch: hooks?.fetch,
    maxBytes: program.downloadBytes,
    onProgress: (received) =>
      hooks?.onDownload?.(received / program.downloadBytes),
  });
  const unpacked = await promisify(brotliDecompress)(packed, {
    maxOutputLength: program.bytes,
  });
  const actual = createHash("sha256").update(unpacked).digest("hex");
  if (actual !== program.sha256) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_integrity_failed",
      message: `Backtest program hash mismatch: expected ${program.sha256}, received ${actual}.`,
    });
  }
  await mkdir(dirname(file), { recursive: true });
  const staging = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(staging, unpacked, { mode: 0o755 });
    await rename(staging, file);
  } catch (error) {
    // Windows refuses to replace a program that another CLI just put there.
    if ((await fileSha256(file)) !== program.sha256) throw error;
  } finally {
    await rm(staging, { force: true });
  }
  // The WASM files of earlier releases are of no use next to the program.
  await pruneVersions(join(root, "native"), /^[0-9a-f]{64}$/, 2);
  await pruneVersions(root, RUNTIME_VERSION, 1);
  return file;
}

async function fileSha256(path: string): Promise<string | undefined> {
  const digest = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path)) digest.update(chunk);
  } catch {
    return undefined;
  }
  return digest.digest("hex");
}
