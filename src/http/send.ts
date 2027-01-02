import { CliError } from "../errors";

/** The site gives up after 100 s, so its own answer arrives before this. */
const TIMEOUT_MS = 120_000;
const RETRY_WAITS_MS = [500, 2_000];
/** The gateway answers these when the service behind it did not. */
const TRY_AGAIN = new Set([429, 502, 503, 504]);
/** The request did not leave this computer. */
const NOT_SENT = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export interface SendOptions {
  readonly url: string;
  /** A write can take effect although its answer never arrives. */
  readonly read: boolean;
  /** Repeat after a short failure. Never for a write. */
  readonly repeat: boolean;
  readonly timeoutMs?: number;
  readonly wait?: (ms: number) => Promise<unknown>;
}

/** Runs one request with a time limit and turns a broken connection into words. */
export async function sendRequest<T extends { readonly status: number; readonly headers: Headers }>(
  send: (signal: AbortSignal) => Promise<T>,
  options: SendOptions
): Promise<T> {
  const wait =
    options.wait ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    const pause = options.repeat ? RETRY_WAITS_MS[attempt] : undefined;
    try {
      const answer = await send(AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS));
      if (pause === undefined || !TRY_AGAIN.has(answer.status)) return answer;
      const asked = Number(answer.headers.get("retry-after") ?? 0) * 1000;
      if (asked > 10_000) return answer;
      await wait(Math.max(pause, asked || 0));
    } catch (error) {
      const failure = connectionError(error, options);
      if (!failure) throw error;
      if (pause === undefined || failure.subtype === "timeout") throw failure;
      await wait(pause);
    }
  }
}

function connectionError(error: unknown, options: SendOptions): CliError | null {
  if (!(error instanceof Error) || error instanceof CliError) return null;
  const host = new URL(options.url).host;
  const timedOut = error.name === "TimeoutError";
  const code = codeOf(error);
  // fetch reports every broken connection as a TypeError with the reason inside.
  if (!timedOut && !code && !(error instanceof TypeError)) return null;
  return new CliError({
    type: "network",
    subtype: timedOut ? "timeout" : "unreachable",
    code,
    message: timedOut
      ? `${host} did not answer in time.`
      : `Cannot reach ${host}${code ? ` (${code})` : ""}.`,
    hint:
      options.read || (code && NOT_SENT.has(code))
        ? "Check the network connection or proxy and try again."
        : "The request may have been carried out. Check the current state before you send it again.",
  });
}

function codeOf(error: unknown): string | undefined {
  for (let item = error; item instanceof Error; item = item.cause) {
    const { code, errors } = item as Error & { code?: unknown; errors?: unknown[] };
    if (typeof code === "string") return code;
    if (Array.isArray(errors) && errors[0]) return codeOf(errors[0]);
  }
  return undefined;
}
