import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { brotliDecompress } from "node:zlib";

import { resolveRuntimeCacheRoot } from "../cache/paths";
import { EngineBacktestError } from "./errors";
import type { FetchRuntimeHooks, NativeProgramRef } from "./fetch-runtime";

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
  const file = join(
    resolveRuntimeCacheRoot(env),
    "native",
    program.sha256,
    process.platform === "win32" ? "alphafox-backtest.exe" : "alphafox-backtest"
  );
  if ((await fileSha256(file)) === program.sha256) return file;

  const packed = await download(program, hooks);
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
  return file;
}

async function download(
  program: NativeProgramRef,
  hooks?: FetchRuntimeHooks
): Promise<Buffer> {
  const response = await (hooks?.fetch ?? fetch)(program.url);
  if (!response.ok || !response.body) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_download_failed",
      message: `Backtest program unavailable (${program.url} HTTP ${response.status}).`,
    });
  }
  const parts: Uint8Array[] = [];
  let received = 0;
  for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
    received += part.length;
    if (received > program.downloadBytes) {
      throw new EngineBacktestError({
        type: "runtime",
        subtype: "runtime_integrity_failed",
        message: `Backtest program download is larger than the release says (${program.url}).`,
      });
    }
    parts.push(part);
    hooks?.onDownload?.(received / program.downloadBytes);
  }
  return Buffer.concat(parts);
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
