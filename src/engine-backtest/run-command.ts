import { randomUUID } from "node:crypto";

import { resolveProfile, type ProfileName } from "../config/profiles";
import { writeHelp } from "../commands/help";
import { writeSuccess } from "../envelope";
import { apiRequest as defaultApiRequest } from "../http/client";
import { loadTokens } from "../keychain/store";
import { BacktestAccount, missingExperiment, type ApiRequest } from "./api";
import {
  requireTapeCoverageIssues,
  summarizeTapeCoverageNotice,
} from "./coverage-notice";
import { EngineBacktestError, isEngineBacktestError } from "./errors";
import { computeHoldBenchmark, holdFigures } from "./hold-benchmark";
import { loadEngineBacktestConfig } from "./load-config";
import { prepareEngineBacktestConfig } from "./web-ui-config-defaults";
import {
  ENGINE_BACKTEST_RUN_USAGE,
  ENGINE_BACKTEST_SWEEP_USAGE,
  parseEngineBacktestRunArgs,
  parseEngineBacktestSweepArgs,
} from "./parse-args";
import { executeEngineBacktestSweep } from "./sweep-command";
import {
  buildCreateRunRequest,
  DEFAULT_EXECUTION_MODEL,
  experimentPageUrl,
} from "./persist";
import { resolveTapeCacheDir } from "../cache/paths";
import {
  ENGINE_BACKTEST_TAPE_SERIES_CONCURRENCY,
  mapPreparedTapeError,
  prepareWorkerTape,
  releaseWorkerTape,
  requireCompletedPreparedRun,
} from "./prepared-tape";
import { createProgressEmitter } from "./progress";
import { runReport, sweepReport } from "./report";
import { resolveStrategyDefinition } from "./strategy-definition";
import { mergeReplayTimeframeWithPlan } from "./replay-timeframe";
import type { ResolvePackageHooks } from "./resolve-packages";
import { openBacktest, resolveExchange, tapeLoadOptions } from "./runtime";
import type {
  BacktestRunnerModule,
  BacktestWasmModule,
  EngineBacktestMetrics,
  EngineBacktestPlan,
  EngineBacktestRunArgs,
  EngineBacktestRunSuccess,
  EngineBacktestScenario,
  SubscriptionTier,
  TapeLoadProgress,
  TapeLoadResult,
} from "./types";

export { loadConfigValue } from "./load-config";

export interface EngineBacktestCliFlags {
  readonly profile?: string;
  readonly format: "json" | "jsonl" | "text";
  readonly yes: boolean;
  readonly dryRun: boolean;
  readonly noInput: boolean;
  readonly unsafeCustomEndpoint?: string;
  readonly jq?: string;
}

export interface EngineBacktestRunDeps {
  readonly loadTape?: BacktestRunnerModule["loadTape"];
  readonly assembleScenario?: BacktestRunnerModule["assembleScenario"];
  readonly resolveTapeExchange?: BacktestRunnerModule["resolveTapeExchange"];
  readonly defaultExecutionModel?: BacktestRunnerModule["DEFAULT_EXECUTION_MODEL"];
  readonly createNodeBacktestClient?: BacktestWasmModule["createNodeBacktestClient"];
  readonly apiRequest?: ApiRequest;
  readonly loadTokens?: typeof loadTokens;
  readonly readFile?: (path: string) => string;
  readonly cwd?: string;
  readonly randomUUID?: () => string;
  readonly writeLine?: (value: unknown) => void;
  readonly resolveHooks?: ResolvePackageHooks;
}

function isSupportedPlan(
  plan: EngineBacktestPlan | { status: "failed"; errors: unknown[] }
): plan is Extract<EngineBacktestPlan, { support: { status: "supported" } }> {
  return (
    !!plan &&
    typeof plan === "object" &&
    !("status" in plan && (plan as { status?: string }).status === "failed") &&
    "support" in plan &&
    (plan as { support?: { status?: string } }).support?.status === "supported"
  );
}

export async function executeEngineBacktestRun(
  args: EngineBacktestRunArgs,
  flags: EngineBacktestCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  deps: EngineBacktestRunDeps = {}
): Promise<EngineBacktestRunSuccess> {
  if (args.help) {
    throw new EngineBacktestError({
      type: "usage",
      message: "internal: help should be handled by the command wrapper",
    });
  }
  if (!args.definitionId || !args.configRaw || !args.exchange || !args.range) {
    throw new EngineBacktestError({
      type: "usage",
      subtype: "invalid_args",
      message: "Missing required run arguments",
      status: 400,
    });
  }

  const profile = resolveProfile(flags.profile, env, {
    unsafeCustomEndpoint: flags.unsafeCustomEndpoint,
  });
  const api = deps.apiRequest ?? defaultApiRequest;
  const tokensFn = deps.loadTokens ?? loadTokens;
  const mintId = deps.randomUUID ?? randomUUID;
  const writeLine =
    deps.writeLine ??
    ((value: unknown) => {
      process.stdout.write(`${JSON.stringify(value)}\n`);
    });
  const emitProgress = createProgressEmitter(flags.format, writeLine);
  const persist = args.persist && !flags.dryRun;
  const createExperiment = args.createExperiment && !flags.dryRun;
  const account = new BacktestAccount(api, profile, env, mintId);
  if (persist || createExperiment) account.requireSignIn(tokensFn);

  const sourceConfig = loadEngineBacktestConfig(args.configRaw, {
    cwd: deps.cwd,
    readFile: deps.readFile,
  });

  let experimentId = args.experimentId;
  if (persist && !experimentId && !createExperiment) throw missingExperiment();

  const { runtime, runner } = await openBacktest({
    env: { ...env, ALPHAFOX_PROFILE: profile.name },
    verbose: args.verbose,
    deps,
    onDownload: (fraction) => emitProgress("runtime", fraction),
  });
  const { client } = runtime;
  try {
    const definition = await resolveStrategyDefinition(
      client,
      args.definitionId,
      args.configSchemaVersion
    );
    const { configSchemaVersion } = definition;
    const config = prepareEngineBacktestConfig(sourceConfig, definition);

    const plan = await client.planBacktest({
      definitionId: args.definitionId,
      configSchemaVersion,
      config,
    });
    if (!isSupportedPlan(plan)) {
      const reason =
        plan && typeof plan === "object" && "support" in plan
          ? (plan as { support?: { reason?: { code?: string; message?: string } } })
              .support?.reason
          : undefined;
      const errors =
        plan && typeof plan === "object" && "errors" in plan
          ? (plan as { errors?: unknown }).errors
          : undefined;
      throw new EngineBacktestError({
        type: "runtime",
        subtype: "plan_unsupported",
        message:
          reason?.message ??
          `planBacktest does not support definition "${args.definitionId}"`,
        code: reason?.code,
        details: { reason, errors, plan },
      });
    }

    const subscriptionTier: SubscriptionTier = persist
      ? await account.tier(args.tier)
      : (args.tier ?? "pro");

    const exchange = resolveExchange(runner, args.exchange);

    const replayPlan = mergeReplayTimeframeWithPlan({
      replayTimeframe: args.replayTimeframe,
      planTimeframes: plan.timeframes,
      seriesRequirements: plan.seriesRequirements,
      symbols: plan.symbols,
    });

    let tapeResult: TapeLoadResult;
    try {
      tapeResult = await runner.loadTape(
        {
          exchangeId: exchange.id,
          exchange,
          symbols: plan.symbols,
          baseTimeframe: replayPlan.baseTimeframe,
          timeframes: replayPlan.timeframes,
          seriesRequirements: replayPlan.seriesRequirements,
          needsFunding: plan.needsFunding,
          auxiliaryDataRequirements: plan.auxiliaryDataRequirements,
          fromMs: args.range.fromMs,
          toMs: args.range.toMs,
          dataQualityMode: args.dataQualityMode,
          cacheDir: resolveTapeCacheDir(env),
          seriesConcurrency: ENGINE_BACKTEST_TAPE_SERIES_CONCURRENCY,
          onProgress: (progress: TapeLoadProgress) => {
            emitProgress(
              progress.stage || "tape",
              progress.fraction,
              progress.detail
            );
          },
        },
        tapeLoadOptions()
      );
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
        details: issues ? { issues } : undefined,
      });
    }
    tapeResult = {
      ...tapeResult,
      coverageIssues: requireTapeCoverageIssues(tapeResult.coverageIssues),
    };

    const hold = computeHoldBenchmark(tapeResult, args.range);

    const runId = mintId();
    const executionModel = {
      ...(runner.DEFAULT_EXECUTION_MODEL ?? DEFAULT_EXECUTION_MODEL),
      ...args.executionModelOverride,
    };
    const scenario: EngineBacktestScenario = runner.assembleScenario({
      runId,
      definitionId: args.definitionId,
      configSchemaVersion,
      config: prepareEngineBacktestConfig(
        plan.effectiveConfig ?? config,
        definition
      ),
      subscriptionTier,
      initialEquity: args.initialEquity!,
      tape: tapeResult.tape,
      executionModel,
    });

    const prepared = await prepareWorkerTape(
      client,
      tapeResult.tape,
      tapeResult.buffers
    );
    let result;
    try {
      result = requireCompletedPreparedRun(
        await client.runPreparedBacktest(
          prepared.handle,
          scenario,
          (fraction) => {
            emitProgress("replay", fraction);
          }
        )
      );
    } catch (error) {
      throw mapPreparedTapeError(error);
    } finally {
      await releaseWorkerTape(client, prepared.handle);
    }

    const warnings = result.warnings ?? [];
    const fundingIncomplete = isFundingIncomplete(result.metrics, warnings);
    const engineVersion =
      result.engineVersion?.trim() ||
      (typeof client.version === "function" ? (await client.version()).trim() : "") ||
      "node-wasm";

    if (createExperiment) experimentId = await account.createExperiment(args);

    let persistedRunId: string | undefined;
    if (persist && experimentId) {
      const body = buildCreateRunRequest({
        clientRunId: mintId(),
        scenario,
        metrics: result.metrics,
        exchangeId: exchange.id,
        dataQualityMode: args.dataQualityMode,
        engineVersion,
        equityCurve: result.equityCurve,
        fundingIncomplete,
        hold,
        coverageIssues: tapeResult.coverageIssues,
        orders: result.orders,
        openPositions: result.openPositions,
        accountAdjustments: result.accountAdjustments,
      });
      persistedRunId = await account.saveRun(experimentId, body);
    }

    return {
      metrics: result.metrics,
      warnings,
      fundingIncomplete,
      hold: holdFigures(hold),
      engineVersion,
      runtime: runtime.kind,
      runtimeNote: runtime.note,
      definitionId: args.definitionId,
      exchange: exchange.id,
      symbols: plan.symbols,
      rangeStart: args.range.rangeStart,
      rangeEnd: args.range.rangeEnd,
      replayTimeframe: args.replayTimeframe,
      experimentId,
      runId: persistedRunId,
      experimentUrl: experimentId
        ? experimentPageUrl(profile.name as ProfileName, experimentId)
        : undefined,
      persisted: Boolean(persistedRunId),
      coverageWarnings: tapeResult.coverageWarnings,
      coverageIssues: tapeResult.coverageIssues,
      coverageNotice: summarizeTapeCoverageNotice(tapeResult.coverageIssues),
    };
  } finally {
    emitProgress.end();
    runtime.close();
  }
}

/** First revision that settles funding and warns when history is missing. */
const FUNDING_METRICS_REVISION = 3;

function isFundingIncomplete(
  metrics: EngineBacktestMetrics,
  warnings: readonly string[]
): boolean {
  return (
    (metrics.metricsRevision ?? 1) >= FUNDING_METRICS_REVISION &&
    warnings.some((warning) => warning.startsWith("funding "))
  );
}

export function engineBacktestHelpData(command?: "run" | "sweep"): {
  readonly name: string;
  readonly usage: string[];
  readonly notes: string[];
} {
  return {
    name: command ? `engine-backtest ${command}` : "engine-backtest",
    usage: [
      ...(command === "sweep" ? [] : ENGINE_BACKTEST_RUN_USAGE),
      ...(command === "run" ? [] : ENGINE_BACKTEST_SWEEP_USAGE),
      ...(command
        ? []
        : ["Catalog CRUD (underscore domain): alphafox engine_backtest experiments list|create|..."]),
    ],
    notes: [
      "Local run/sweep is hyphenated engine-backtest so it does not steal typed catalog engine_backtest.*",
      "The replay runs in a native program on this computer, or in the slower WASM runtime when there is none for it. Both return the same numbers; data.runtime says which one ran.",
      "Sweep persist POSTs engine_backtest.experiments.byId.sweeps.create once after local completion; --no-persist writes nothing",
      "sweeps.create is write (not high-risk-write); sweeps.byId.delete is high-risk-write and needs --yes",
      "runs.create is write (not high-risk-write); --yes is not required",
      "Do not pass --token; use alphafox auth login",
      "--range takes two dates or a length that ends yesterday (UTC): 30d, 8w, 6mo, 1y. --initial-equity defaults to 10000.",
      "--no-persist needs no account and no --experiment.",
      "data.hold is what the same capital made by buying the markets on the first day and keeping them, without leverage, fees or funding.",
      "sweep ranks by return divided by max drawdown. From 6 days on, the first two thirds of the days set the ranking and the last third only checks it (metrics.selection and metrics.validation, data.check).",
      "sweep runs up to 8 combinations at once on Pro and one at a time on other plans. Without --concurrency it takes what this computer can handle.",
      "--replay-timeframe defaults to 1m (min 1m). Indicator series still download their native plan timeframes.",
      "Raw Engine logs, including per-trade output, are hidden by default. Use --verbose to forward them.",
      "--data-quality defaults to basic: hard tape failures still stop, soft gaps finish the run and appear as coverageNotice (prefix_gap less severe, internal_gap more severe). Use --data-quality strict to fail on any gap.",
    ],
  };
}

export async function cmdEngineBacktest(
  args: string[],
  flags: EngineBacktestCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  deps: EngineBacktestRunDeps = {}
): Promise<number> {
  const [sub, ...rest] = args;
  if (
    !sub ||
    sub === "help" ||
    sub === "--help" ||
    sub === "-h"
  ) {
    writeHelp(engineBacktestHelpData(), flags);
    return 0;
  }
  const output = { format: flags.format, jq: flags.jq };
  if (sub === "run") {
    const parsed = parseEngineBacktestRunArgs(rest);
    if (parsed.help) {
      writeHelp(engineBacktestHelpData("run"), flags);
      return 0;
    }
    const result = await executeEngineBacktestRun(parsed, flags, env, deps);
    writeSuccess(result, { ...output, text: () => runReport(result) });
    return 0;
  }
  if (sub === "sweep") {
    const parsed = parseEngineBacktestSweepArgs(rest);
    if (parsed.help) {
      writeHelp(engineBacktestHelpData("sweep"), flags);
      return 0;
    }
    const result = await executeEngineBacktestSweep(parsed, flags, env, deps);
    writeSuccess(result, { ...output, text: () => sweepReport(result) });
    return 0;
  }
  throw new EngineBacktestError({
    type: "usage",
    subtype: "unknown_subcommand",
    message: `Unknown engine-backtest subcommand "${sub}"`,
    hint: "Local backtest: alphafox engine-backtest run|sweep. Catalog CRUD: alphafox engine_backtest experiments list",
    status: 400,
  });
}
