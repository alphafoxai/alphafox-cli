import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import type { ProfileConfig } from "../config/profiles";
import type { ApiRequestOptions, ApiResponse } from "../http/client";
import { FILL_COLUMNS, csvLine, fillToCsvLine, parseFillCsv } from "./csv";
import { HlWalletExportError } from "./errors";
import type { HlWalletExportArgs } from "./parse-args";
import {
  ROUND_TRIP_COLUMNS,
  RoundTripBuilder,
  roundTripValues,
} from "./round-trips";

export const FILLS_PATH = "/api/v1/hl-wallet/fills";
export const SUMMARY_PATH = "/api/v1/hl-wallet/summary";
const PAGE_LIMIT = 1000;
/** Stays under the per-user fills budget (180 pages a minute). */
const MIN_PAGE_INTERVAL_MS = 350;
const MAX_DAY_RESTARTS = 5;
const MAX_RETRIES = 6;
const DAY_MS = 86_400_000;
const SUMMARY_RANGES = [7, 30, 90, 180, 365] as const;
const COVERAGE_STATES = [
  "applied",
  "partial",
  "provisional",
  "missing",
  "error",
  "review",
  "waiting",
] as const;
export type DayStatus = (typeof COVERAGE_STATES)[number] | "unlisted";

export interface HlWalletExportDeps {
  readonly apiRequest: (
    options: ApiRequestOptions,
    env?: NodeJS.ProcessEnv
  ) => Promise<ApiResponse>;
  readonly profile: ProfileConfig;
  readonly env?: NodeJS.ProcessEnv;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly progress?: (event: Record<string, unknown>) => void;
}

interface DayRecord {
  status: DayStatus;
  rows: number;
  /** Archive fills count from summary for the same day; null when not checked. */
  expected: number | null;
}

interface Manifest {
  readonly address: string;
  from: string;
  to: string;
  days: Record<string, DayRecord>;
}

export interface WalletExportResult {
  readonly address: string;
  readonly directory: string;
  readonly days: number;
  readonly fills: number;
  readonly applied: number;
  readonly notFinal: Record<string, string[]>;
  readonly verified: "all_applied_days" | "partial" | "skipped";
  readonly verificationNote?: string;
  readonly mismatches: { day: string; exported: number; expected: number }[];
  readonly roundTrips: number;
  readonly discontinuities: number;
  readonly resumedDays: number;
}

function dayList(from: string, to: string): string[] {
  const days: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += DAY_MS
  ) {
    days.push(new Date(t).toISOString().slice(0, 10));
  }
  return days;
}

function message(json: unknown, fallback: string): string {
  if (json && typeof json === "object") {
    const o = json as Record<string, unknown>;
    for (const key of ["message", "detail", "error"]) {
      if (typeof o[key] === "string") return o[key] as string;
    }
  }
  return fallback || "Request failed";
}

class Republished extends Error {}

function writeAtomic(path: string, data: Buffer | string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export class HlWalletExporter {
  private lastRequestAt = 0;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly deps: HlWalletExportDeps) {
    this.sleep =
      deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? Date.now;
  }

  /** GET with pacing and bounded retries on rate limits and transient 5xx. */
  private async get(path: string, paced: boolean): Promise<unknown> {
    for (let attempt = 0; ; attempt += 1) {
      if (paced) {
        const wait = this.lastRequestAt + MIN_PAGE_INTERVAL_MS - this.now();
        if (wait > 0) await this.sleep(wait);
        this.lastRequestAt = this.now();
      }
      const res = await this.deps.apiRequest(
        { method: "GET", path, profile: this.deps.profile },
        this.deps.env
      );
      if (res.status < 400) return res.json;
      if (res.status === 409) throw new Republished();
      const retryable = [429, 502, 503, 504].includes(res.status);
      if (retryable && attempt < MAX_RETRIES) {
        const after = Number(res.headers.get("retry-after"));
        const backoff = Number.isFinite(after) && after > 0
          ? after * 1000
          : Math.min(60_000, 2_000 * 2 ** attempt);
        this.deps.progress?.({ event: "retry", status: res.status, waitMs: backoff, path });
        await this.sleep(backoff);
        continue;
      }
      throw new HlWalletExportError({
        type: "http",
        status: res.status,
        message: message(res.json, res.bodyText),
        hint:
          res.status === 401 || res.status === 403
            ? "Run alphafox auth login. Tokens live in the OS keychain."
            : res.status === 422
              ? "The archive rejected the window as too broad."
              : undefined,
        details: res.json,
      });
    }
  }

  /** All fills of one UTC day in archive order, restarting on a republish. */
  private async fetchDay(
    address: string,
    day: string
  ): Promise<{ status: DayStatus; fills: Record<string, unknown>[] }> {
    for (let restart = 0; ; restart += 1) {
      const fills: Record<string, unknown>[] = [];
      let status: DayStatus = "unlisted";
      let cursor: string | undefined;
      try {
        for (let first = true; ; first = false) {
          const query = new URLSearchParams({ address, day, limit: String(PAGE_LIMIT) });
          if (cursor) query.set("cursor", cursor);
          const page = (await this.get(`${FILLS_PATH}?${query}`, true)) as {
            coverage?: Record<string, unknown>;
            data?: Record<string, unknown>[];
            page?: { has_more?: boolean; next_cursor?: string | null };
          };
          if (first) {
            const coverage = page.coverage ?? {};
            status =
              COVERAGE_STATES.find(
                (state) => Array.isArray(coverage[state]) && (coverage[state] as unknown[]).includes(day)
              ) ?? "unlisted";
          }
          fills.push(...(page.data ?? []));
          if (!page.page?.has_more || !page.page.next_cursor) break;
          cursor = page.page.next_cursor;
        }
        return { status, fills };
      } catch (err) {
        if (!(err instanceof Republished)) throw err;
        if (restart >= MAX_DAY_RESTARTS) {
          throw new HlWalletExportError({
            type: "runtime",
            subtype: "archive_republishing",
            status: 409,
            message: `The archive was republished ${restart + 1} times while reading ${day}; retry later.`,
          });
        }
        this.deps.progress?.({ event: "restart_day", address, day });
      }
    }
  }

  /** The smallest summary range that reaches back to `from`, ending today. */
  private summaryRange(from: string, today: string): number | null {
    const span =
      (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS + 1;
    return SUMMARY_RANGES.find((range) => range >= span) ?? null;
  }

  private async expectedCounts(
    address: string,
    from: string,
    today: string
  ): Promise<{ counts: Map<string, number> | null; note?: string }> {
    const range = this.summaryRange(from, today);
    if (range === null) {
      return { counts: null, note: "summary reaches back 365 days; older days are not checked" };
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const summary = (await this.get(
          `${SUMMARY_PATH}?${new URLSearchParams({ address, range: `${range}d` })}`,
          false
        )) as { days?: { day: string; fills: number }[] };
        return {
          counts: new Map((summary.days ?? []).map((d) => [d.day, d.fills])),
        };
      } catch (err) {
        if (err instanceof Republished) continue;
        if (err instanceof HlWalletExportError && err.status === 422) {
          return { counts: null, note: "summary rejected the range as too broad for this wallet" };
        }
        throw err;
      }
    }
    return { counts: null, note: "the archive was republished while reading summary" };
  }

  async exportWallet(
    address: string,
    args: Pick<HlWalletExportArgs, "from" | "to" | "out">,
    today: string
  ): Promise<WalletExportResult> {
    const directory = join(args.out, address);
    const fillsDir = join(directory, "fills");
    mkdirSync(fillsDir, { recursive: true });
    const manifestPath = join(directory, "manifest.json");
    const previous: Manifest | null = existsSync(manifestPath)
      ? (JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest)
      : null;
    const manifest: Manifest = { address, from: args.from, to: args.to, days: {} };
    const days = dayList(args.from, args.to);
    let resumedDays = 0;
    for (const day of days) {
      const file = join(fillsDir, `${day}.csv.gz`);
      const known = previous?.days[day];
      // Only a fully applied day is final; anything else is fetched again.
      if (known?.status === "applied" && existsSync(file)) {
        manifest.days[day] = { ...known, expected: null };
        resumedDays += 1;
        continue;
      }
      const { status, fills } = await this.fetchDay(address, day);
      const body = csvLine(FILL_COLUMNS) + fills.map((f) => fillToCsvLine(f)).join("");
      writeAtomic(file, gzipSync(body));
      manifest.days[day] = { status, rows: fills.length, expected: null };
      writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      this.deps.progress?.({ event: "day", address, day, status, fills: fills.length });
    }

    const { counts, note } = await this.expectedCounts(address, args.from, today);
    const mismatches: WalletExportResult["mismatches"] = [];
    let checked = 0;
    let applied = 0;
    const notFinal: Record<string, string[]> = {};
    for (const day of days) {
      const record = manifest.days[day]!;
      if (record.status !== "applied") {
        (notFinal[record.status] ??= []).push(day);
        continue;
      }
      applied += 1;
      // A day summary does not list had no fills only when it is applied.
      if (counts && Date.parse(`${day}T00:00:00Z`) >= Date.parse(`${today}T00:00:00Z`) - (this.summaryRange(args.from, today)! - 1) * DAY_MS) {
        record.expected = counts.get(day) ?? 0;
        checked += 1;
        if (record.expected !== record.rows) {
          mismatches.push({ day, exported: record.rows, expected: record.expected });
        }
      }
    }
    writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const builder = new RoundTripBuilder();
    let total = 0;
    for (const day of days) {
      const rows = parseFillCsv(
        gunzipSync(readFileSync(join(fillsDir, `${day}.csv.gz`))).toString("utf8")
      );
      total += rows.length;
      for (const row of rows) builder.add(row);
    }
    const trips = builder.finish();
    writeAtomic(
      join(directory, "round_trips.csv"),
      csvLine(ROUND_TRIP_COLUMNS) + trips.map((t) => csvLine(roundTripValues(t))).join("")
    );
    return {
      address,
      directory,
      days: days.length,
      fills: total,
      applied,
      notFinal,
      verified:
        counts === null ? "skipped" : checked === applied ? "all_applied_days" : "partial",
      ...(note ? { verificationNote: note } : {}),
      mismatches,
      roundTrips: trips.length,
      discontinuities: builder.discontinuities,
      resumedDays,
    };
  }
}
