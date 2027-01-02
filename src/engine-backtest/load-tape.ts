import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { resolveTapeCacheDir } from "../cache/paths";
import { envProxyConfigured, fetchUsesEnvProxy } from "../http/env-proxy";
import { requireTapeCoverageIssues } from "./coverage-notice";
import { EngineBacktestError, isEngineBacktestError } from "./errors";
import { ExchangeData, type ExchangeModule } from "./exchange-data";
import { importNativeModule } from "./native-import";
import { ENGINE_BACKTEST_TAPE_SERIES_CONCURRENCY } from "./prepared-tape";
import type { ProgressEmitter } from "./progress";
import { mergeReplayTimeframeWithPlan } from "./replay-timeframe";
import { findCliRoot } from "./resolve-packages";
import type {
  BacktestRunnerModule,
  EngineBacktestRunArgs,
  EngineSupportedBacktestPlan,
  InclusiveUtcDateRange,
  TapeExchangeDefinition,
  TapeLoadResult,
} from "./types";

interface LoadBacktestTapeInput {
  readonly runner: BacktestRunnerModule;
  readonly exchange: TapeExchangeDefinition;
  /** What the strategy reads; a search passes the union of its combinations. */
  readonly plan: Pick<
    EngineSupportedBacktestPlan,
    | "symbols"
    | "timeframes"
    | "seriesRequirements"
    | "needsFunding"
    | "auxiliaryDataRequirements"
  >;
  readonly args: Pick<
    EngineBacktestRunArgs,
    "replayTimeframe" | "dataQualityMode"
  >;
  readonly range: InclusiveUtcDateRange;
  readonly env: NodeJS.ProcessEnv;
  readonly emitProgress: ProgressEmitter;
}

/** Candles, markets and funding of a backtest, from the cache where possible. */
export async function loadBacktestTape(input: LoadBacktestTapeInput): Promise<{
  readonly tapeResult: TapeLoadResult;
  /** What the reader should know about where the data came from. */
  readonly note?: string;
}> {
  const { args, exchange, plan, range, runner } = input;
  const cacheDir = resolveTapeCacheDir(input.env);
  const data = new ExchangeData(cacheDir, range, loadExchanges);
  const replay = mergeReplayTimeframeWithPlan({
    replayTimeframe: args.replayTimeframe,
    planTimeframes: plan.timeframes,
    seriesRequirements: plan.seriesRequirements,
    symbols: plan.symbols,
  });
  try {
    const tapeResult = await runner.loadTape(
      {
        exchangeId: exchange.id,
        exchange,
        symbols: plan.symbols,
        baseTimeframe: replay.baseTimeframe,
        timeframes: replay.timeframes,
        seriesRequirements: replay.seriesRequirements,
        needsFunding: plan.needsFunding,
        auxiliaryDataRequirements: plan.auxiliaryDataRequirements,
        fromMs: range.fromMs,
        toMs: range.toMs,
        dataQualityMode: args.dataQualityMode,
        cacheDir,
        seriesConcurrency: ENGINE_BACKTEST_TAPE_SERIES_CONCURRENCY,
        onProgress: (progress) =>
          input.emitProgress(
            progress.stage || "tape",
            progress.fraction,
            progress.detail
          ),
      },
      { createExchange: data.open, archiveFetcher: archiveFetcher(input.env) }
    );
    await data.keepFunding(exchange.id, tapeResult.tape);
    return {
      tapeResult: {
        ...tapeResult,
        coverageIssues: requireTapeCoverageIssues(tapeResult.coverageIssues),
      },
      note: data.offlineSince
        ? `${exchange.label} could not be reached; the run used the candles, funding and market rules saved on this computer (market rules of ${data.offlineSince}).`
        : undefined,
    };
  } catch (err) {
    if (isEngineBacktestError(err)) throw err;
    const issues =
      err && typeof err === "object" && "issues" in err
        ? (err as { issues: unknown }).issues
        : undefined;
    throw new EngineBacktestError({
      type: "runtime",
      subtype: issues ? "tape_unavailable" : "tape_load_failed",
      message: err instanceof Error ? err.message : String(err),
      hint: data.offlineSince
        ? `${exchange.label} could not be reached. Without a connection only ranges that were loaded before can run.`
        : undefined,
      details: issues ? { issues } : undefined,
    });
  }
}

/**
 * Candle archive files come over fetch. When a proxy is configured and this
 * Node version cannot use it there, the candles come from the exchange instead.
 */
function archiveFetcher(
  env: NodeJS.ProcessEnv
): ((url: string, signal?: AbortSignal) => Promise<Response>) | null {
  if (envProxyConfigured(env) && !fetchUsesEnvProxy()) return null;
  return (url, signal) => fetch(url, { signal });
}

function loadExchanges(): Promise<ExchangeModule> {
  const root = findCliRoot(dirname(__filename));
  if (!root) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "package_unresolved",
      message: "Cannot find the files of the CLI. Install it again.",
    });
  }
  return importNativeModule(
    pathToFileURL(join(root, "dist", "exchanges.mjs")).href
  ) as Promise<ExchangeModule>;
}
