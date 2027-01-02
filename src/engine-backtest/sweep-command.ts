import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";

import { resolveProfile, type ProfileName } from "../config/profiles";
import { apiRequest as defaultApiRequest } from "../http/client";
import { resolveTapeCacheDir } from "../cache/paths";
import { loadTokens } from "../keychain/store";
import { BacktestAccount, missingExperiment } from "./api";
import {
  requireTapeCoverageIssues,
  summarizeTapeCoverageNotice,
} from "./coverage-notice";
import { EngineBacktestError, isEngineBacktestError } from "./errors";
import { hasFundingGap } from "./funding-gap";
import { computeHoldBenchmark, holdFigures } from "./hold-benchmark";
import { loadConfigValue, loadEngineBacktestConfig } from "./load-config";
import { prepareEngineBacktestConfig } from "./web-ui-config-defaults";
import { parseSweepAxesDocument } from "./parse-axes";
import {
  DEFAULT_EXECUTION_MODEL,
  buildCreateSweepRequest,
  buildSweepBaseSnapshot,
  exclusiveTapeEndToRangeEnd,
  experimentSweepPageUrl,
  mintClientSweepId,
  shouldPersistSweepCompletion,
  uniqueSeriesField,
} from "./persist";
import {
  ENGINE_BACKTEST_TAPE_SERIES_CONCURRENCY,
  mapPreparedTapeError,
  prepareWorkerTape,
  releaseWorkerTape,
  throwIfPreparedTapeErrors,
} from "./prepared-tape";
import { createProgressEmitter } from "./progress";
import {
  resolveStrategyDefinition,
  type RuntimeStrategyDefinition,
} from "./strategy-definition";
import { mergeReplayTimeframeWithPlan } from "./replay-timeframe";
import { openBacktest, resolveExchange, tapeLoadOptions } from "./runtime";
import type {
  EngineBacktestCliFlags,
  EngineBacktestRunDeps,
} from "./run-command";
import {
  DEFAULT_SWEEP_CONCURRENCY,
  MAX_SWEEP_CONCURRENCY,
  applySweepCoordinate,
  extractSweepMetrics,
  planSweep,
  planSweepFastRefinement,
  resolveSweepConcurrency,
  selectBestNonLiquidatedPoint,
  type SweepCoordinate,
  type SweepPlan,
  type SweepPoint,
} from "./sweep-kernel";
import { rankSweep } from "./sweep-ranking";
import { resolveSweepSplit } from "./sweep-split";
import type {
  BacktestClientLike,
  BacktestRunnerModule,
  EngineBacktestBatchPointResult,
  EngineBacktestBatchRequest,
  EngineBacktestPlan,
  EngineBacktestScenario,
  EngineBacktestSeriesRequirement,
  EngineBacktestSweepArgs,
  EngineBacktestSweepSuccess,
  EnginePreparedTape,
  EngineSupportedBacktestPlan,
  SubscriptionTier,
  TapeLoadProgress,
  TapeLoadResult,
} from "./types";

/** Variants the Engine accepts in one batch. Keep in sync with Engine. */
export const MAX_ENGINE_BACKTEST_BATCH_VARIANTS = 256;
/** Sweep chunk size: below the 256 cap so JSONL can refresh mid-search. */
export const SWEEP_BATCH_VARIANTS = 32;

export interface EngineBacktestSweepDeps extends EngineBacktestRunDeps {
  readonly maxVariantsPerBatch?: number;
  readonly now?: () => number;
}

type SweepConfigRecord = {
  readonly [key: string]: unknown;
};

interface PlannedSweepCoordinate {
  readonly coordinate: SweepCoordinate;
  readonly config: SweepConfigRecord;
  readonly plan: EngineSupportedBacktestPlan;
}

export { cloneTapeBuffers } from "./prepared-tape";

export function splitBatchChunk<T>(
  chunk: readonly T[],
  maxVariants: number = MAX_ENGINE_BACKTEST_BATCH_VARIANTS
): T[][] {
  const limit = Math.max(1, Math.floor(maxVariants));
  if (chunk.length <= limit) return [chunk.slice()];
  const parts: T[][] = [];
  for (let offset = 0; offset < chunk.length; offset += limit) {
    parts.push(chunk.slice(offset, offset + limit));
  }
  return parts;
}

export async function executeEngineBacktestSweep(
  args: EngineBacktestSweepArgs,
  flags: EngineBacktestCliFlags,
  env: NodeJS.ProcessEnv = process.env,
  deps: EngineBacktestSweepDeps = {}
): Promise<EngineBacktestSweepSuccess> {
  if (args.help) {
    throw new EngineBacktestError({
      type: "usage",
      message: "internal: help should be handled by the command wrapper",
    });
  }
  if (!args.definitionId || !args.configRaw || !args.exchange || !args.range || !args.axesRaw) {
    throw new EngineBacktestError({
      type: "usage",
      subtype: "invalid_args",
      message: "Missing required sweep arguments",
      status: 400,
    });
  }

  const startedAt = (deps.now ?? Date.now)();
  const profile = resolveProfile(flags.profile, env, {
    unsafeCustomEndpoint: flags.unsafeCustomEndpoint,
  });
  const api = deps.apiRequest ?? defaultApiRequest;
  const tokensFn = deps.loadTokens ?? loadTokens;
  const persist = args.persist && !flags.dryRun;
  const createExperiment = args.createExperiment && !flags.dryRun;
  const mintId = deps.randomUUID ?? randomUUID;
  const writeLine =
    deps.writeLine ??
    ((value: unknown) => {
      process.stdout.write(`${JSON.stringify(value)}\n`);
    });
  const emitProgress = createProgressEmitter(flags.format, writeLine);
  const account = new BacktestAccount(api, profile, env, mintId);
  if (persist) {
    account.requireSignIn(tokensFn);
    if (!args.experimentId && !createExperiment) throw missingExperiment();
  }

  const sourceConfig = loadEngineBacktestConfig(args.configRaw, {
    cwd: deps.cwd,
    readFile: deps.readFile,
  });
  const axesDocument = loadConfigValue(args.axesRaw, {
    cwd: deps.cwd,
    readFile: deps.readFile,
  });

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
    const config = asConfigRecord(
      prepareEngineBacktestConfig(sourceConfig, definition)
    );
    const axisInputs = parseSweepAxesDocument(axesDocument, config, args.mode);
    const subscriptionTier: SubscriptionTier = persist
      ? await account.tier(args.tier)
      : (args.tier ?? "pro");
    const concurrency = resolveSweepConcurrency({
      subscriptionTier,
      requested: args.concurrency ?? defaultConcurrency(runtime.kind),
    });
    const plannedSplit = resolveSweepSplit(args.range);
    const coarsePlan = planSweep({
      axes: axisInputs,
      searchMode: args.searchMode,
      subscriptionTier,
    });
    const standardPlan =
      args.searchMode === "fast"
        ? planSweep({
            axes: axisInputs,
            searchMode: "standard",
            subscriptionTier,
          })
        : coarsePlan;
    if (coarsePlan.coordinates.length === 0) {
      throw new EngineBacktestError({
        type: "usage",
        subtype: "empty_sweep",
        message: "Sweep plan produced no coordinates",
        status: 400,
      });
    }

    emitProgress("planning", 0);
    const plannedByKey = new Map<string, PlannedSweepCoordinate | SweepPoint>();
    const tapePlans: EngineSupportedBacktestPlan[] = [];
    for (const [index, coordinate] of standardPlan.coordinates.entries()) {
      const planned = await planCoordinate({
        client,
        definition,
        config,
        axes: coarsePlan.axes,
        coordinate,
      });
      plannedByKey.set(coordinateKey(coordinate), planned);
      if ("plan" in planned) {
        tapePlans.push(planned.plan);
      }
      emitProgress("planning", (index + 1) / standardPlan.coordinates.length);
    }

    const exchange = resolveExchange(runner, args.exchange);

    const coverage = unionTapePlans(tapePlans);
    const replayPlan = mergeReplayTimeframeWithPlan({
      replayTimeframe: args.replayTimeframe,
      planTimeframes: coverage.timeframes,
      seriesRequirements: coverage.seriesRequirements,
      symbols: coverage.symbols,
    });

    emitProgress("tape", 0);
    let tapeResult: TapeLoadResult = {
      tape: {
        from: "",
        to: "",
        baseTimeframe: replayPlan.baseTimeframe,
        markets: {},
        series: [],
      },
      buffers: {},
      coverageWarnings: [],
      coverageIssues: [],
    };
    if (tapePlans.length > 0) {
      try {
        tapeResult = await runner.loadTape(
          {
            exchangeId: exchange.id,
            exchange,
            symbols: coverage.symbols,
            baseTimeframe: replayPlan.baseTimeframe,
            timeframes: replayPlan.timeframes,
            seriesRequirements: replayPlan.seriesRequirements,
            needsFunding: coverage.needsFunding,
            auxiliaryDataRequirements: coverage.auxiliaryDataRequirements,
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
    }
    emitProgress("tape", 1);

    const hold = computeHoldBenchmark(tapeResult, args.range);
    const clients = await runtime.clients(concurrency);

    const executionModel = {
      ...(runner.DEFAULT_EXECUTION_MODEL ?? DEFAULT_EXECUTION_MODEL),
      ...args.executionModelOverride,
    };
    const maxVariantsPerBatch = Math.min(
      MAX_ENGINE_BACKTEST_BATCH_VARIANTS,
      Math.max(1, deps.maxVariantsPerBatch ?? SWEEP_BATCH_VARIANTS)
    );

    const runPrepared = async (
      coordinates: readonly SweepCoordinate[],
      onSweepProgress: (done: number, points: readonly SweepPoint[]) => void
    ): Promise<SweepPoint[]> => {
      const failed: SweepPoint[] = [];
      const ready: PlannedSweepCoordinate[] = [];
      for (const coordinate of coordinates) {
        const planned =
          plannedByKey.get(coordinateKey(coordinate)) ??
          (await planCoordinate({
            client,
            definition,
            config,
            axes: coarsePlan.axes,
            coordinate,
          }));
        if ("status" in planned) {
          failed.push(planned);
        } else {
          ready.push(planned);
        }
      }
      onSweepProgress(failed.length, failed);
      const executed = await executeSweepBatches({
        clients,
        runner,
        ready,
        tape: tapeResult.tape,
        buffers: tapeResult.buffers,
        definitionId: args.definitionId!,
        configSchemaVersion,
        subscriptionTier,
        initialEquity: args.initialEquity!,
        executionModel,
        validationFromMs: plannedSplit?.validationFromMs,
        mintId,
        maxVariantsPerBatch,
        onProgress: (done, points) => {
          onSweepProgress(failed.length + done, [...failed, ...points]);
        },
      });
      return [...failed, ...executed];
    };

    const exactTotalEstimate =
      args.searchMode === "fast"
        ? standardPlan.coordinates.length
        : coarsePlan.coordinates.length;
    let sweepPoints: readonly SweepPoint[] = [];
    emitProgress("sweep", 0);
    const coarsePoints = await runPrepared(
      coarsePlan.coordinates,
      (done, points) => {
        sweepPoints = points;
        emitProgress("sweep", done / Math.max(exactTotalEstimate, 1));
      }
    );
    sweepPoints = coarsePoints;

    let refinement: SweepCoordinate[] = [];
    if (args.searchMode === "fast") {
      const center = selectBestNonLiquidatedPoint(coarsePoints);
      refinement = center
        ? planSweepFastRefinement({
            coarsePlan,
            standardPlan,
            center: center.coordinate,
          })
        : [];
    }
    if (refinement.length > 0) {
      const refinementPoints = await runPrepared(
        refinement,
        (done, points) => {
          sweepPoints = [...coarsePoints, ...points];
          emitProgress(
            "sweep",
            (coarsePlan.coordinates.length + done) /
              (coarsePlan.coordinates.length + refinement.length)
          );
        }
      );
      sweepPoints = [...coarsePoints, ...refinementPoints];
    }
    emitProgress("sweep", 1);

    const engineVersion =
      (typeof client.version === "function"
        ? (await client.version()).trim()
        : "") || "node-wasm";
    // An older runtime ignores the split; its figures cover the whole range.
    const split = sweepPoints.some((point) => point.metrics?.selection)
      ? plannedSplit
      : null;
    const ranking = rankSweep(sweepPoints, coarsePlan.axes);
    const best = ranking.best
      ? {
          coordinate: ranking.best.coordinate,
          returnPct: ranking.best.metrics.returnPct,
        }
      : null;
    const successful = sweepPoints.filter((point) => point.status === "ok");
    const elapsedMs = Math.max(0, (deps.now ?? Date.now)() - startedAt);
    const sampled =
      standardPlan.requestedCombinationCount >
      coarsePlan.coordinates.length + refinement.length;
    const completed = shouldPersistSweepCompletion({
      completed: true,
      cancelled: false,
    });
    let experimentId = args.experimentId;
    let sweepId: string | undefined;
    let clientSweepId: string | undefined;
    let persisted = false;

    if (persist && completed) {
      emitProgress("persist", 0);
      if (createExperiment) experimentId = await account.createExperiment(args);
      if (!experimentId) throw missingExperiment();
      const tapeSymbols = uniqueSeriesField(tapeResult.tape.series, "symbol");
      const snapshot = buildSweepBaseSnapshot({
        definitionId: args.definitionId,
        configSchemaVersion,
        config,
        exchangeId: exchange.id,
        rangeStart: tapeResult.tape.from
          ? tapeResult.tape.from.slice(0, 10)
          : args.range.rangeStart,
        rangeEnd: tapeResult.tape.to
          ? exclusiveTapeEndToRangeEnd(tapeResult.tape.to)
          : args.range.rangeEnd,
        initialEquity: args.initialEquity!,
        subscriptionTier,
        dataQualityMode: args.dataQualityMode,
        coverageIssues: tapeResult.coverageIssues,
        symbols: tapeSymbols.length > 0 ? tapeSymbols : coverage.symbols,
        timeframes: uniqueSeriesField(tapeResult.tape.series, "timeframe"),
        baseTimeframe: tapeResult.tape.baseTimeframe || args.replayTimeframe,
        executionModel,
        positionSideDual: true,
        engineVersion,
      });
      clientSweepId = mintClientSweepId(mintId);
      const body = buildCreateSweepRequest({
        clientSweepId,
        snapshot,
        axes: coarsePlan.axes,
        mode: args.mode,
        searchMode: args.searchMode,
        concurrency,
        requestedCombinationCount: standardPlan.requestedCombinationCount,
        sampled,
        validationFromMs: split?.validationFromMs,
        points: ranking.points,
        successfulCount: successful.length,
        failedCount: sweepPoints.length - successful.length,
        liquidatedCount: successful.filter(
          (point) => (point.metrics?.liquidationCount ?? 0) > 0
        ).length,
        elapsedMs,
        best,
        engineVersion,
      });
      sweepId = await account.saveSweep(experimentId, body);
      persisted = true;
      emitProgress("persist", 1);
    }

    return {
      persisted,
      sweepId,
      clientSweepId,
      mode: args.mode,
      searchMode: args.searchMode,
      requestedCombinationCount: standardPlan.requestedCombinationCount,
      sampled,
      combinationCount: sweepPoints.length,
      successfulCount: successful.length,
      failedCount: sweepPoints.length - successful.length,
      liquidatedCount: successful.filter(
        (point) => (point.metrics?.liquidationCount ?? 0) > 0
      ).length,
      elapsedMs,
      concurrency,
      best: best
        ? {
            rank: ranking.best!.rank!,
            ...best,
            config: applySweepCoordinate(config, coarsePlan.axes, best.coordinate),
          }
        : null,
      split,
      check: split ? ranking.check : null,
      fragileAxis: ranking.fragileAxis,
      inertAxes: ranking.inertAxes,
      points: ranking.points,
      hold: holdFigures(hold),
      fundingIncomplete: hasFundingGap(tapeResult.tape),
      engineVersion,
      runtime: runtime.kind,
      runtimeNote: runtime.note,
      definitionId: args.definitionId,
      exchange: exchange.id,
      symbols: coverage.symbols,
      rangeStart: args.range.rangeStart,
      rangeEnd: args.range.rangeEnd,
      replayTimeframe: args.replayTimeframe,
      experimentId,
      experimentUrl: experimentId
        ? experimentSweepPageUrl(profile.name as ProfileName, experimentId)
        : undefined,
      coverageWarnings: tapeResult.coverageWarnings,
      coverageIssues: tapeResult.coverageIssues,
      coverageNotice: summarizeTapeCoverageNotice(tapeResult.coverageIssues),
      axes: coarsePlan.axes,
    };
  } finally {
    emitProgress.end();
    runtime.close();
  }
}

/**
 * The native program runs all combinations on one copy of the candles, so the
 * processor sets the limit. Each WASM worker has its own copy.
 */
function defaultConcurrency(runtime: "native" | "wasm"): number {
  return runtime === "native"
    ? Math.min(MAX_SWEEP_CONCURRENCY, Math.max(1, availableParallelism() - 1))
    : DEFAULT_SWEEP_CONCURRENCY;
}

async function planCoordinate(input: {
  readonly client: BacktestClientLike;
  readonly definition: RuntimeStrategyDefinition;
  readonly config: SweepConfigRecord;
  readonly axes: SweepPlan["axes"];
  readonly coordinate: SweepCoordinate;
}): Promise<PlannedSweepCoordinate | SweepPoint> {
  const nextConfig = asConfigRecord(
    prepareEngineBacktestConfig(
      applySweepCoordinate(input.config, input.axes, input.coordinate),
      input.definition
    )
  );
  try {
    const plan = await input.client.planBacktest({
      definitionId: input.definition.id,
      configSchemaVersion: input.definition.configSchemaVersion,
      config: nextConfig,
    });
    if (!isSupportedPlan(plan)) {
      const reason =
        plan && typeof plan === "object" && "support" in plan
          ? (plan as { support?: { reason?: { code?: string; message?: string } } })
              .support?.reason
          : undefined;
      if (reason?.code === "dynamic_selection_not_supported") {
        throw new EngineBacktestError({
          type: "runtime",
          subtype: "plan_unsupported",
          message:
            reason.message ??
            `planBacktest does not support definition "${input.definition.id}"`,
          code: reason.code,
          details: { reason, plan, coordinate: input.coordinate },
        });
      }
      return {
        coordinate: input.coordinate,
        status: "failed",
        error:
          reason?.message ??
          `planBacktest does not support definition "${input.definition.id}"`,
      };
    }
    return {
      coordinate: input.coordinate,
      config: nextConfig,
      plan,
    };
  } catch (err) {
    if (isEngineBacktestError(err)) throw err;
    return {
      coordinate: input.coordinate,
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

type IndexedCoordinate = {
  readonly index: number;
  readonly item: PlannedSweepCoordinate;
};

async function runPreparedBatch(
  client: BacktestClientLike,
  handle: string,
  variants: readonly IndexedCoordinate[],
  input: SweepBatchInput
): Promise<SweepPoint[]> {
  const scenarios = variants.map(({ item }) =>
    input.runner.assembleScenario({
      runId: input.mintId(),
      definitionId: input.definitionId,
      configSchemaVersion: input.configSchemaVersion,
      config: item.config,
      subscriptionTier: input.subscriptionTier,
      initialEquity: input.initialEquity,
      tape: input.tape,
      executionModel: input.executionModel,
    })
  );
  const { tape: _tape, ...baseScenario } = scenarios[0]!;
  const batch: EngineBacktestBatchRequest = {
    version: 1,
    batchId: input.mintId(),
    baseScenario,
    variants: scenarios.map((scenario) => ({
      runId: scenario.runId,
      config: scenario.trader.config,
    })),
    ...(input.validationFromMs === undefined
      ? {}
      : { validationFromMs: input.validationFromMs }),
    tape: input.tape,
  };
  const result = await client.runPreparedBacktestBatch(handle, batch);
  throwIfPreparedTapeErrors(result.errors, result);
  if (result.results.length !== variants.length) {
    throw new EngineBacktestError({
      type: "runtime",
      subtype: "batch_result_count",
      message: "runPreparedBacktestBatch returned an unexpected result count",
      details: { expected: variants.length, actual: result.results.length },
    });
  }
  return variants.map(({ item }, index) =>
    readBatchPoint(item.coordinate, result.results[index]!)
  );
}

interface SweepBatchInput {
  readonly clients: readonly BacktestClientLike[];
  readonly runner: BacktestRunnerModule;
  readonly ready: readonly PlannedSweepCoordinate[];
  readonly tape: EngineBacktestScenario["tape"];
  readonly buffers: Record<string, ArrayBuffer>;
  readonly definitionId: string;
  readonly configSchemaVersion: number;
  readonly subscriptionTier: SubscriptionTier;
  readonly initialEquity: number;
  readonly executionModel: EngineBacktestScenario["executionModel"];
  readonly validationFromMs: number | undefined;
  readonly mintId: () => string;
  readonly maxVariantsPerBatch: number;
  readonly onProgress: (done: number, points: readonly SweepPoint[]) => void;
}

/** Batches per worker: small enough that no worker ends long after the rest. */
const BATCHES_PER_WORKER = 4;

async function executeSweepBatches(
  input: SweepBatchInput
): Promise<SweepPoint[]> {
  if (input.ready.length === 0) {
    return [];
  }
  const workers = input.clients.slice(0, input.ready.length);
  const queue = splitBatchChunk(
    input.ready.map((item, index) => ({ index, item })),
    Math.min(
      input.maxVariantsPerBatch,
      Math.ceil(input.ready.length / (workers.length * BATCHES_PER_WORKER))
    )
  );
  const completed: Array<SweepPoint | undefined> = Array.from({
    length: input.ready.length,
  });

  // A client that runs several batches at once needs the candles only once.
  const tapes = new Map<BacktestClientLike, Promise<EnginePreparedTape>>();
  for (const client of workers) {
    if (!tapes.has(client)) {
      tapes.set(client, prepareWorkerTape(client, input.tape, input.buffers));
    }
  }
  try {
    await Promise.all(
      workers.map(async (client) => {
        const { handle } = await tapes.get(client)!;
        for (let next = queue.shift(); next; next = queue.shift()) {
          const batch = next;
          const points = await runPreparedBatch(client, handle, batch, input);
          points.forEach((point, index) => {
            completed[batch[index]!.index] = point;
          });
          const finished = completed.filter(
            (point): point is SweepPoint => point !== undefined
          );
          input.onProgress(finished.length, finished);
        }
      })
    );
  } catch (error) {
    // The other workers stop after the batch they are on.
    queue.length = 0;
    mapPreparedTapeError(error);
  } finally {
    for (const [client, prepared] of tapes) {
      const tape = await prepared.catch(() => undefined);
      await releaseWorkerTape(client, tape?.handle);
    }
  }

  return completed.filter((point): point is SweepPoint => point !== undefined);
}

function readBatchPoint(
  coordinate: SweepCoordinate,
  point: EngineBacktestBatchPointResult
): SweepPoint {
  if (point.status === "completed") {
    return {
      coordinate,
      status: "ok",
      metrics: extractSweepMetrics({
        ...point.metrics,
        selection: point.selection,
        validation: point.validation,
      }),
    };
  }
  return {
    coordinate,
    status: "failed",
    error:
      point.errors?.[0]?.message ?? "runPreparedBacktestBatch variant failed",
  };
}

function unionTapePlans(plans: readonly EngineSupportedBacktestPlan[]): {
  readonly symbols: string[];
  readonly timeframes: string[];
  readonly seriesRequirements: EngineBacktestSeriesRequirement[];
  readonly needsFunding: boolean;
  readonly auxiliaryDataRequirements: EngineSupportedBacktestPlan["auxiliaryDataRequirements"];
} {
  const symbols = [...new Set(plans.flatMap((plan) => plan.symbols))];
  const timeframes = [...new Set(plans.flatMap((plan) => plan.timeframes))];
  const warmup = new Map<string, EngineBacktestSeriesRequirement>();
  for (const plan of plans) {
    for (const requirement of plan.seriesRequirements) {
      const key = `${requirement.symbol}\u0000${requirement.timeframe}`;
      const previous = warmup.get(key);
      if (
        !previous ||
        requirement.minWarmupCandles > previous.minWarmupCandles
      ) {
        warmup.set(key, requirement);
      }
    }
  }
  const auxiliary = new Map<
    string,
    EngineSupportedBacktestPlan["auxiliaryDataRequirements"][number]
  >();
  for (const plan of plans) {
    for (const item of plan.auxiliaryDataRequirements) {
      auxiliary.set(JSON.stringify(item), item);
    }
  }
  return {
    symbols,
    timeframes,
    seriesRequirements: [...warmup.values()],
    needsFunding: plans.some((plan) => plan.needsFunding),
    auxiliaryDataRequirements: [...auxiliary.values()],
  };
}

function isSupportedPlan(
  plan: EngineBacktestPlan | { status: "failed"; errors: unknown[] }
): plan is EngineSupportedBacktestPlan {
  return (
    !!plan &&
    typeof plan === "object" &&
    !("status" in plan && (plan as { status?: string }).status === "failed") &&
    "support" in plan &&
    (plan as { support?: { status?: string } }).support?.status === "supported"
  );
}

function asConfigRecord(value: unknown): SweepConfigRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new EngineBacktestError({
      type: "usage",
      subtype: "invalid_config",
      message: "--config must be a JSON object",
      status: 400,
    });
  }
  return value as SweepConfigRecord;
}

function coordinateKey(coordinate: SweepCoordinate): string {
  return coordinate.values.join("\u0000");
}
