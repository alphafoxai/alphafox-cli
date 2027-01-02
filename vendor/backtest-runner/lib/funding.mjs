import { abortable } from "./abortable.mjs";
import { mapWithConcurrency } from "./tape-loader-concurrency.mjs";
import { TIMEFRAME_MS } from "./timeframes.mjs";

// Funding history of a tape. The engine settles every sample, so the history
// has to reach from the start of the range to its end. Same rules as
// alphafox-web `tape-loader-funding.ts`.

const FUNDING_INTERVAL_TOLERANCE_MS = 5 * 60_000;
const FUNDING_INTERVALS = [
  { interval: "1h", spacingMs: 3_600_000 },
  { interval: "2h", spacingMs: 7_200_000 },
  { interval: "4h", spacingMs: 14_400_000 },
  { interval: "8h", spacingMs: 28_800_000 },
];

/**
 * Hyperliquid settles hourly and answers few funding requests per minute, so a
 * long range of many markets would take longer than the run itself. A strategy
 * that does not read funding gives up after this time.
 */
const OPTIONAL_FUNDING_TIMEOUT_MS = 60_000;

/** Stops a venue that keeps answering with the same page. */
const MAX_FUNDING_PAGES = 200;

/**
 * Loads the history of every symbol. When the strategy reads funding, a symbol
 * without history fails the run. Otherwise it is left out, and the engine
 * warns that its funding is not settled.
 */
export async function loadTapeFunding(request) {
  request.signal?.throwIfAborted();
  const controller = new AbortController();
  const stop = () => controller.abort();
  request.signal?.addEventListener("abort", stop, { once: true });
  const timer = request.required
    ? undefined
    : setTimeout(
        stop,
        request.optionalTimeoutMs ?? OPTIONAL_FUNDING_TIMEOUT_MS
      );
  try {
    return await loadSymbols({ ...request, signal: controller.signal }, () =>
      request.signal?.throwIfAborted()
    );
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener("abort", stop);
  }
}

async function loadSymbols(request, throwIfCancelled) {
  let loaded = 0;
  const entries = await mapWithConcurrency(
    request.symbols,
    request.concurrency,
    async (symbol) => {
      throwIfCancelled();
      try {
        return [symbol, await loadFundingHistory(request, symbol)];
      } catch (error) {
        throwIfCancelled();
        if (request.required) throw error;
        return [symbol, []];
      } finally {
        loaded += 1;
        request.onSymbol?.(symbol, loaded);
      }
    }
  );
  return Object.fromEntries(
    entries.filter(([, samples]) => samples.length > 0)
  );
}

async function loadFundingHistory(request, symbol) {
  // One funding interval of prefix so a sample exists at range start.
  const sinceMs = request.fromMs - TIMEFRAME_MS["8h"];
  const samples = request.runtimeConfig.fundingPagesFromNewest
    ? await loadPagesFromNewest(request, symbol, sinceMs)
    : await loadPagesFromOldest(request, symbol, sinceMs);
  if (samples.length === 0) {
    throw new Error(
      `${request.exchangeLabel} 区间内没有 ${symbol} funding 历史数据（DCA funding filter 需要该数据）`
    );
  }
  return inferFundingIntervals(samples);
}

/** Each page starts after the last sample of the page before. */
async function loadPagesFromOldest(request, symbol, sinceMs) {
  const samples = [];
  let cursor = sinceMs;
  for (
    let page = 0;
    page < MAX_FUNDING_PAGES && cursor < request.toMs;
    page += 1
  ) {
    const entries = await fetchPage(request, symbol, cursor);
    const before = samples.length;
    for (const sample of toSamples(entries, sinceMs, request.toMs)) {
      const last = samples[samples.length - 1];
      if (!last || sample.timestamp > last.timestamp) samples.push(sample);
    }
    const lastTimestamp = entries[entries.length - 1]?.timestamp;
    if (
      typeof lastTimestamp !== "number" ||
      lastTimestamp + 1 <= cursor ||
      samples.length === before
    ) {
      break;
    }
    cursor = lastTimestamp + 1;
  }
  return samples;
}

/**
 * The venue ignores the start time and serves numbered pages, newest first.
 * Asking by start time alone returns only the most recent page.
 */
async function loadPagesFromNewest(request, symbol, sinceMs) {
  const byTimestamp = new Map();
  for (let page = 1; page <= MAX_FUNDING_PAGES; page += 1) {
    // No start time: CCXT filters the page by it, and an empty page would look
    // like the end of the history.
    const entries = await fetchPage(request, symbol, undefined, {
      pageNo: page,
    });
    for (const sample of toSamples(entries, sinceMs, request.toMs)) {
      byTimestamp.set(sample.timestamp, sample);
    }
    const oldest = Math.min(
      ...entries.map((entry) => entry.timestamp ?? Number.POSITIVE_INFINITY)
    );
    if (
      entries.length < request.runtimeConfig.fundingPageLimit ||
      oldest <= sinceMs
    ) {
      break;
    }
  }
  return [...byTimestamp.values()].sort(
    (left, right) => left.timestamp - right.timestamp
  );
}

async function fetchPage(request, symbol, sinceMs, params = {}) {
  request.signal?.throwIfAborted();
  return abortable(
    request.exchange.fetchFundingRateHistory(
      symbol,
      sinceMs,
      request.runtimeConfig.fundingPageLimit,
      { ...request.runtimeConfig.requestParams, ...params }
    ),
    request.signal
  );
}

function toSamples(entries, sinceMs, toMs) {
  return entries.flatMap(({ timestamp, fundingRate }) =>
    typeof timestamp === "number" &&
    typeof fundingRate === "number" &&
    timestamp >= sinceMs &&
    timestamp < toMs
      ? [{ timestamp, rate: fundingRate }]
      : []
  );
}

export function inferFundingIntervals(samples) {
  if (samples.length < 2) {
    return samples.map((sample) => ({ ...sample, interval: "8h" }));
  }
  return samples.map((sample, index) => {
    const nextSample = samples[index + 1];
    const previousSample = samples[index - 1];
    const spacingMs = nextSample
      ? nextSample.timestamp - sample.timestamp
      : previousSample
        ? sample.timestamp - previousSample.timestamp
        : Number.NaN;
    return { ...sample, interval: fundingIntervalFromSpacing(spacingMs) };
  });
}

function fundingIntervalFromSpacing(spacingMs) {
  const match = FUNDING_INTERVALS.find(
    (candidate) =>
      Math.abs(candidate.spacingMs - spacingMs) <= FUNDING_INTERVAL_TOLERANCE_MS
  );
  return match?.interval ?? "8h";
}
