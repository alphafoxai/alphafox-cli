import { EngineBacktestError } from "./errors";

/** A download that sends nothing for this long has failed. */
const STALL_MS = 30_000;

export interface DownloadOptions {
  readonly fetch?: typeof fetch;
  readonly maxBytes?: number;
  readonly stallMs?: number;
  readonly onProgress?: (receivedBytes: number) => void;
}

/** One file of a backtest release. The caller checks its digest. */
export async function download(
  url: string,
  options: DownloadOptions = {}
): Promise<Buffer> {
  const stallMs = options.stallMs ?? STALL_MS;
  const controller = new AbortController();
  const stop = () =>
    controller.abort(new Error(`no data for ${stallMs / 1000} s`));
  let timer = setTimeout(stop, stallMs);
  const parts: Uint8Array[] = [];
  let received = 0;
  try {
    const response = await (options.fetch ?? fetch)(url, {
      signal: controller.signal,
      // Release files are served directly; a redirect would leave our host.
      redirect: "error",
    });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }
    for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(timer);
      timer = setTimeout(stop, stallMs);
      received += part.length;
      if (options.maxBytes !== undefined && received > options.maxBytes) {
        throw new Error("the file is larger than the release says");
      }
      parts.push(part);
      options.onProgress?.(received);
    }
  } catch (error) {
    const cause = controller.signal.aborted ? controller.signal.reason : error;
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "runtime_download_failed",
      message: `Cannot download ${url}: ${errorText(cause)}`,
    });
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(parts);
}

/** fetch says only "fetch failed"; the reason is in its cause. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { cause } = error;
  return cause instanceof Error && cause.message ? cause.message : error.message;
}
