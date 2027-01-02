// Loads closed Binance candles from the venue's public archive. One file holds
// a day or a month, costs no REST request weight, and has the same candles as
// the REST API. Whatever it cannot supply is left to the REST loader.
//
// The plan and the checks match alphafox-web
// `features/engine-backtest/{domain,lib}/candle-archive.ts`.
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";

import { mapWithConcurrency } from "./tape-loader-concurrency.mjs";
import { TIMEFRAME_MS } from "./timeframes.mjs";

const inflateRawAsync = promisify(inflateRaw);

const ARCHIVE_ORIGIN = "https://data.binance.vision";
const DAY_MS = 86_400_000;
/** Files that replace enough REST pages to be worth it. */
const ARCHIVE_INTERVALS = new Set(["1m", "3m", "5m"]);
/** Fewer candles than this are at most four REST pages: not worth a file. */
const MIN_ARCHIVE_CANDLES = 4000;
/**
 * A month file can take until the first Monday of the next month. Asking for
 * it too early would leave the whole month to REST; the days are always there.
 */
const MONTH_PUBLISHED_AFTER_DAYS = 8;
/** Downloads at a time, shared by all series of one tape. */
const ARCHIVE_CONCURRENCY = 12;
/** After this many broken answers the rest of the tape goes to REST. */
const MAX_BROKEN_FILES = 2;
/** A host that does not answer must not hold up the run. */
const ANSWER_TIMEOUT_MS = 8_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** A month of 1m candles is 5 MB of text. */
const MAX_FILE_BYTES = 64 * 1024 * 1024;

const SYMBOL_PATTERN = /^[A-Z0-9]{2,30}$/;
const ZIP_END_SIGNATURE = 0x06054b50;
const ZIP_END_SIZE = 22;
const ZIP_DEFLATED = 8;

/**
 * One archive reader for one tape: the download slots and the count of broken
 * answers are shared, so an unreachable archive costs a single timeout.
 *
 * @param {{
 *   fetchFile: (url: string, signal?: AbortSignal) => Promise<Response>,
 *   nowMs: number,
 *   answerTimeoutMs?: number,
 * }} options
 */
export function createCandleArchive(options) {
  const schedule = createGate(ARCHIVE_CONCURRENCY);
  let broken = 0;

  const loadFile = async (marketId, timeframe, file, signal) => {
    signal?.throwIfAborted();
    if (broken >= MAX_BROKEN_FILES) return null;
    try {
      const bytes = await download(
        options.fetchFile,
        archiveFileUrl(marketId, timeframe, file.period),
        options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS,
        signal
      );
      if (bytes === null) return null;
      return parseArchiveCandles(
        await unzipSingleFile(bytes),
        file,
        TIMEFRAME_MS[timeframe]
      );
    } catch {
      signal?.throwIfAborted();
      broken += 1;
      return null;
    }
  };

  return {
    /**
     * The longest unbroken part of the range that the archive holds, or null
     * when it is not worth asking or has nothing. Only an abort is thrown: a
     * missing file is normal for the newest day.
     */
    async load({ marketId, timeframe, sinceMs, untilMs, onFraction, signal }) {
      const stepMs = TIMEFRAME_MS[timeframe];
      if (
        typeof marketId !== "string" ||
        !SYMBOL_PATTERN.test(marketId) ||
        !ARCHIVE_INTERVALS.has(timeframe) ||
        (untilMs - sinceMs) / stepMs < MIN_ARCHIVE_CANDLES
      ) {
        return null;
      }
      const files = planCandleArchiveFiles(sinceMs, untilMs, options.nowMs);
      let finished = 0;
      const loaded = await mapWithConcurrency(
        files,
        ARCHIVE_CONCURRENCY,
        async (file) => {
          const rows = await schedule(() =>
            loadFile(marketId, timeframe, file, signal)
          );
          finished += 1;
          onFraction?.(finished / files.length);
          return rows;
        }
      );
      return longestUnbrokenRange(files, loaded, sinceMs, untilMs, stepMs);
    },
  };
}

function createGate(limit) {
  const waiting = [];
  let active = 0;
  return async (operation) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await operation();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

function archiveFileUrl(marketId, timeframe, period) {
  const folder = period.length === 7 ? "monthly" : "daily";
  return `${ARCHIVE_ORIGIN}/data/futures/um/${folder}/klines/${marketId}/${timeframe}/${marketId}-${timeframe}-${period}.zip`;
}

/** The bytes of one file, or null when it is not published. */
async function download(fetchFile, url, answerTimeoutMs, signal) {
  const controller = new AbortController();
  const stop = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", stop, { once: true });
  const giveUp = () => controller.abort(new Error("archive timed out"));
  let timer = setTimeout(giveUp, answerTimeoutMs);
  try {
    const response = await fetchFile(url, controller.signal);
    clearTimeout(timer);
    timer = setTimeout(giveUp, DOWNLOAD_TIMEOUT_MS);
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) throw new Error(`archive ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

function startOfMonth(ms, offset = 0) {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1);
}

/**
 * Files that cover `[sinceMs, untilMs)`, oldest first. Whole published months
 * come as one file, the rest as days. The current UTC day is never included.
 */
export function planCandleArchiveFiles(sinceMs, untilMs, nowMs) {
  const files = [];
  const todayMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const endMs = Math.min(untilMs, todayMs);
  let cursor = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  while (cursor < endMs) {
    const nextMonthMs = startOfMonth(cursor, 1);
    const wholeMonth =
      cursor === startOfMonth(cursor) &&
      nextMonthMs <= endMs &&
      nextMonthMs + MONTH_PUBLISHED_AFTER_DAYS * DAY_MS <= nowMs;
    const next = wholeMonth ? nextMonthMs : cursor + DAY_MS;
    files.push({
      period: new Date(cursor).toISOString().slice(0, wholeMonth ? 7 : 10),
      sinceMs: cursor,
      untilMs: next,
    });
    cursor = next;
  }
  return files;
}

function longestUnbrokenRange(files, loaded, sinceMs, untilMs, stepMs) {
  const span = (run) => files[run.to - 1].untilMs - files[run.from].sinceMs;
  let best = null;
  let from = 0;
  for (let index = 0; index <= files.length; index += 1) {
    if (index < files.length && loaded[index]) continue;
    if (index > from) {
      const run = { from, to: index };
      if (!best || span(run) > span(best)) best = run;
    }
    from = index + 1;
  }
  if (!best) return null;
  const range = {
    sinceMs: Math.max(sinceMs, files[best.from].sinceMs),
    untilMs: Math.min(untilMs, files[best.to - 1].untilMs),
  };
  const rows = loaded
    .slice(best.from, best.to)
    .flat()
    .filter(
      (row) => row[0] >= range.sinceMs && row[0] + stepMs <= range.untilMs
    );
  return rows.length > 0 ? { ...range, rows } : null;
}

/**
 * Rows are open time, open, high, low, close, volume and columns we skip. A
 * file may begin late, on the day a market was listed. With a candle missing
 * after that it is not used, and the exchange is asked instead.
 */
function parseArchiveCandles(csv, file, stepMs) {
  const rows = [];
  let expected = null;
  for (const line of csv.split("\n")) {
    // Older files have no header line.
    if (line === "" || line.startsWith("open_time")) continue;
    const cells = line.split(",", 6);
    const row = cells.map(Number);
    if (
      cells.length < 6 ||
      cells.includes("") ||
      !row.every(Number.isFinite) ||
      row[0] % stepMs !== 0 ||
      (expected !== null && row[0] !== expected) ||
      row[0] < file.sinceMs ||
      row[0] >= file.untilMs
    ) {
      throw new Error(`unreadable candle in archive file ${file.period}`);
    }
    expected = row[0] + stepMs;
    rows.push(row);
  }
  if (expected !== file.untilMs) {
    throw new Error(`archive file ${file.period} ends early`);
  }
  return rows;
}

/** Reads the one deflated file of an archive zip. */
async function unzipSingleFile(bytes) {
  let end = bytes.length - ZIP_END_SIZE;
  while (end >= 0 && bytes.readUInt32LE(end) !== ZIP_END_SIGNATURE) end -= 1;
  if (end < 0) throw new Error("archive file is not a zip");
  const entry = bytes.readUInt32LE(end + 16);
  if (
    bytes.readUInt16LE(end + 10) !== 1 ||
    bytes.readUInt16LE(entry + 10) !== ZIP_DEFLATED
  ) {
    throw new Error("unexpected archive zip layout");
  }
  const size = bytes.readUInt32LE(entry + 20);
  const header = bytes.readUInt32LE(entry + 42);
  const start =
    header +
    30 +
    bytes.readUInt16LE(header + 26) +
    bytes.readUInt16LE(header + 28);
  const text = await inflateRawAsync(bytes.subarray(start, start + size), {
    maxOutputLength: MAX_FILE_BYTES,
  });
  return text.toString("latin1");
}
