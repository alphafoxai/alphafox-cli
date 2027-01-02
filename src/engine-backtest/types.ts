import type { EngineBacktestActivity } from "./activity";
import type { EngineBacktestHoldBenchmark } from "./hold-benchmark";
import type { SweepPointMetrics, SweepStretchMetrics } from "./sweep-kernel";
import type { SweepRanking } from "./sweep-ranking";
import type { SweepSplit } from "./sweep-split";

export type SubscriptionTier = "free" | "lite" | "pro" | "pro_max";
export type DataQualityMode = "strict" | "basic";

/** New runs default to basic; `--data-quality strict` remains an explicit override. */
export const DEFAULT_DATA_QUALITY_MODE: DataQualityMode = "basic";

export interface TapeCoverageIssue {
  readonly code: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly expected?: number;
  readonly actual?: number;
  readonly timestamp?: number;
  readonly message?: string;
}

export interface TapeCoverageNotice {
  readonly severity: "none" | "notice" | "warning";
  readonly prefix: readonly TapeCoverageIssue[];
  readonly internal: readonly TapeCoverageIssue[];
  readonly other: readonly TapeCoverageIssue[];
  readonly messages: readonly string[];
}

export type PricePath = "ohlc_path_4" | "close_only";

export interface ExecutionModel {
  readonly pricePath: PricePath;
  readonly makerFeeRate: number;
  readonly takerFeeRate: number;
  readonly slippageRate: number;
}

export interface InclusiveUtcDateRange {
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly fromMs: number;
  readonly toMs: number;
}

export interface EngineBacktestRunArgs {
  readonly help: boolean;
  readonly experimentId?: string;
  readonly createExperiment: boolean;
  readonly name?: string;
  readonly definitionId?: string;
  readonly definitionLabelZh?: string;
  readonly definitionLabelEn?: string;
  readonly configRaw?: string;
  readonly exchange?: string;
  readonly range?: InclusiveUtcDateRange;
  readonly initialEquity?: number;
  /** Explicit --tier value. Persisted runs otherwise use the account tier. */
  readonly tier?: SubscriptionTier;
  readonly dataQualityMode: DataQualityMode;
  readonly configSchemaVersion?: number;
  readonly executionModelOverride?: Partial<ExecutionModel>;
  readonly persist: boolean;
  /** Forward the raw Engine logs. Disabled by default. */
  readonly verbose: boolean;
  /** Replay/download bar. Defaults to 1m; never finer. */
  readonly replayTimeframe: string;
}

export type SweepMode = "neighborhood" | "range";
export type SweepSearchMode = "standard" | "fast";

export interface EngineBacktestSweepArgs extends EngineBacktestRunArgs {
  readonly axesRaw?: string;
  readonly mode: SweepMode;
  readonly searchMode: SweepSearchMode;
  /** Backtests at the same time; by default what this computer can take. */
  readonly concurrency?: number;
}

export interface EngineBacktestSeriesRequirement {
  readonly symbol: string;
  readonly timeframe: string;
  readonly minWarmupCandles: number;
}

export interface EngineBacktestTapeSeriesRef {
  readonly symbol: string;
  readonly timeframe: string;
  readonly buffer: string;
  readonly rows: number;
}

export interface EngineBacktestTapeInput {
  readonly from: string;
  readonly to: string;
  readonly baseTimeframe: string;
  readonly markets: Readonly<Record<string, unknown>>;
  readonly series: readonly EngineBacktestTapeSeriesRef[];
  readonly fundingRates?: Readonly<Record<string, readonly unknown[]>>;
  readonly lowLiquiditySymbols?: readonly string[];
}

export interface EngineBacktestScenario {
  readonly version: 1;
  readonly runId: string;
  readonly trader: {
    readonly id?: string;
    readonly name?: string;
    readonly strategyDefinitionId: string;
    readonly configSchemaVersion: number;
    readonly subscriptionTier: SubscriptionTier;
    readonly config: unknown;
  };
  readonly exchange: {
    readonly positionSideDual: boolean;
    readonly initialEquity: number;
  };
  readonly executionModel: ExecutionModel;
  readonly tape: EngineBacktestTapeInput;
}

export interface EngineBacktestMetrics {
  /** Formulas behind these numbers; absent on older runtimes. */
  readonly metricsRevision?: number;
  readonly initialEquity: number;
  readonly finalEquity: number;
  readonly netPnl: number;
  readonly returnPct: number;
  readonly maxDrawdownPct: number;
  readonly sharpeRatio: number;
  readonly orderCount: number;
  readonly filledOrderCount: number;
  readonly canceledOrderCount: number;
  readonly tradeCount: number;
  readonly winningTrades: number;
  readonly losingTrades: number;
  readonly winRatePct: number;
  readonly feesPaid: number;
  readonly slippagePaid: number;
  /** Settled funding, negative when paid. Absent when none was settled. */
  readonly fundingPnl?: number;
  readonly maxLeverage?: number;
  readonly liquidated: boolean;
}

export interface EngineBacktestResult {
  readonly runId: string;
  readonly status: "completed" | "failed";
  readonly engineVersion?: string;
  readonly metrics: EngineBacktestMetrics;
  readonly equityCurve?: unknown[];
  readonly orders?: unknown[];
  readonly openPositions?: unknown[];
  readonly accountAdjustments?: unknown[];
  readonly errors?: Array<{ code: string; message: string; path?: string }>;
  readonly warnings?: string[];
}

export interface EngineBacktestBatchVariant {
  readonly runId: string;
  readonly config: unknown;
}

export interface EngineBacktestBatchRequest {
  readonly version: 1;
  readonly batchId: string;
  readonly baseScenario: Omit<EngineBacktestScenario, "tape">;
  readonly variants: readonly EngineBacktestBatchVariant[];
  /** Asks for the figures before and after this moment as well. */
  readonly validationFromMs?: number;
  readonly tape: EngineBacktestTapeInput;
}

export interface EngineBacktestBatchPointResult {
  readonly runId: string;
  readonly status: "completed" | "failed";
  readonly metrics: EngineBacktestMetrics;
  /** Absent without validationFromMs, and on older runtimes. */
  readonly selection?: SweepStretchMetrics;
  /** Also absent when nothing was left to trade with. */
  readonly validation?: SweepStretchMetrics;
  readonly errors?: Array<{ code: string; message: string; path?: string }>;
}

export interface EngineBacktestBatchResult {
  readonly batchId: string;
  readonly status: "completed" | "failed";
  readonly results: readonly EngineBacktestBatchPointResult[];
  readonly errors?: Array<{ code: string; message: string; path?: string }>;
}

export interface EngineBacktestSupportReason {
  readonly code: string;
  readonly message: string;
}

export interface EngineSupportedBacktestPlan {
  readonly definitionId: string;
  readonly configSchemaVersion: number;
  readonly support: { readonly status: "supported" };
  readonly effectiveConfig: Record<string, unknown>;
  readonly universe: { readonly kind: "fixed"; readonly symbols: string[] };
  readonly symbols: string[];
  readonly timeframes: string[];
  readonly seriesRequirements: EngineBacktestSeriesRequirement[];
  readonly needsFunding: boolean;
  readonly auxiliaryDataRequirements: Array<{
    readonly kind: string;
    readonly parameters?: Record<string, unknown>;
  }>;
  readonly configFingerprint: string;
}

export interface EngineUnsupportedBacktestPlan {
  readonly definitionId: string;
  readonly configSchemaVersion: number;
  readonly support: {
    readonly status: "unsupported";
    readonly reason: EngineBacktestSupportReason;
  };
  readonly needsFunding: false;
}

export interface EngineBacktestFailure {
  readonly status: "failed";
  readonly errors: Array<{ readonly code: string; readonly message: string }>;
}

export type EngineBacktestPlan =
  | EngineSupportedBacktestPlan
  | EngineUnsupportedBacktestPlan;

export interface TapeLoadProgress {
  readonly stage: "markets" | "ohlcv" | "validation" | string;
  readonly detail: string;
  readonly fraction: number;
}

export interface TapeExchangeDefinition {
  readonly id: string;
  readonly label: string;
  readonly ccxtId: string;
  readonly marketType: string;
  readonly quoteAsset: string;
}

export interface TapeLoadResult {
  readonly tape: EngineBacktestTapeInput;
  readonly buffers: Record<string, ArrayBuffer>;
  readonly coverageWarnings: readonly string[];
  readonly coverageIssues: readonly TapeCoverageIssue[];
}

export interface EnginePreparedTape {
  readonly handle: string;
  readonly fingerprint: string;
}

export interface BacktestClientLike {
  /**
   * Serves several runs at once on one prepared tape, and leaves the caller's
   * candle buffers alone.
   */
  readonly concurrent?: boolean;
  init(): Promise<string>;
  version(): Promise<string>;
  strategyDefinitions(): Promise<{
    readonly engineVersion: string;
    readonly definitions: Array<
      Record<string, unknown> & {
        readonly id: string;
        readonly configSchemaVersion?: number;
      }
    >;
  }>;
  planBacktest(request: {
    readonly definitionId: string;
    readonly configSchemaVersion: number;
    readonly config: unknown;
  }): Promise<EngineBacktestPlan | EngineBacktestFailure>;
  prepareTape(
    tape: EngineBacktestTapeInput,
    buffers: Record<string, ArrayBuffer>
  ): Promise<EnginePreparedTape>;
  runPreparedBacktest(
    handle: string,
    scenario: EngineBacktestScenario,
    onProgress?: (fraction: number) => void
  ): Promise<EngineBacktestResult>;
  runPreparedBacktestBatch(
    handle: string,
    batch: EngineBacktestBatchRequest,
    onProgress?: (fraction: number) => void
  ): Promise<EngineBacktestBatchResult>;
  releaseTape(handle: string): Promise<{ readonly released: true }>;
  /** Legacy one-shot WASM API. CLI host must not call these. */
  runBacktest?(
    scenario: EngineBacktestScenario,
    buffers: Record<string, ArrayBuffer>,
    onProgress?: (fraction: number) => void
  ): Promise<EngineBacktestResult>;
  runBacktestBatch?(
    batch: EngineBacktestBatchRequest,
    buffers: Record<string, ArrayBuffer>,
    onProgress?: (fraction: number) => void
  ): Promise<EngineBacktestBatchResult>;
  terminate(): void;
}

export interface BacktestWasmModule {
  createNodeBacktestClient(options?: {
    readonly verbose?: boolean;
  }): BacktestClientLike;
}

export interface BacktestRunnerModule {
  loadTape(
    request: {
      readonly exchangeId?: string;
      readonly exchange?: TapeExchangeDefinition;
      readonly symbols: readonly string[];
      readonly baseTimeframe?: string;
      readonly timeframes: readonly string[];
      readonly seriesRequirements?: readonly EngineBacktestSeriesRequirement[];
      readonly needsFunding?: boolean;
      readonly auxiliaryDataRequirements?: readonly unknown[];
      readonly fromMs: number;
      readonly toMs: number;
      readonly dataQualityMode?: DataQualityMode;
      readonly cacheDir?: string;
      readonly seriesConcurrency?: number;
      readonly onProgress?: (progress: TapeLoadProgress) => void;
    },
    options?: unknown
  ): Promise<TapeLoadResult>;
  assembleScenario(input: {
    readonly runId: string;
    readonly definitionId: string;
    readonly configSchemaVersion: number;
    readonly config: unknown;
    readonly subscriptionTier: SubscriptionTier;
    readonly initialEquity: number;
    readonly tape?: EngineBacktestTapeInput;
    readonly executionModel?: Partial<ExecutionModel>;
  }): EngineBacktestScenario;
  resolveTapeExchange(
    exchangeId: string | TapeExchangeDefinition
  ): TapeExchangeDefinition;
  DEFAULT_EXECUTION_MODEL: ExecutionModel;
}

export interface PersistedSnapshot {
  readonly snapshotSchemaVersion: 1;
  readonly strategyDefinitionId: string;
  readonly configSchemaVersion: number;
  readonly config: unknown;
  readonly exchangeId: string;
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly initialEquity: number;
  readonly subscriptionTier: SubscriptionTier;
  readonly dataQualityMode: DataQualityMode;
  readonly coverageIssues?: readonly TapeCoverageIssue[];
  readonly symbols: string[];
  readonly timeframes: string[];
  readonly baseTimeframe: string;
  readonly executionModel: ExecutionModel;
  readonly positionSideDual: boolean;
  readonly engineVersion: string;
  readonly metricsRevision?: number;
  readonly fundingPnl?: number;
  readonly fundingIncomplete?: true;
  readonly hold?: EngineBacktestHoldBenchmark;
}

export interface CreateRunRequestBody {
  readonly clientRunId: string;
  readonly snapshot: PersistedSnapshot;
  readonly metrics: EngineBacktestMetrics;
  readonly engineVersion: string;
  readonly configSchemaVersion: number;
  /** Compact [[unix_ms, cumulative_return]]; omitted when the local run has no series. */
  readonly returnCurve?: ReadonlyArray<readonly [number, number]>;
  /** Ledger snapshot + filled-order tail. Omitted only when persist is skipped. */
  readonly activity?: EngineBacktestActivity;
}

export interface EngineBacktestRunSuccess {
  readonly metrics: EngineBacktestMetrics;
  /** What the Engine says about this run, for example unsettled funding. */
  readonly warnings: readonly string[];
  /** Part of the funding is not in the result. */
  readonly fundingIncomplete: boolean;
  readonly hold: HoldFigures | null;
  readonly engineVersion: string;
  /** Both return the same numbers; native is several times faster. */
  readonly runtime: "native" | "wasm";
  /** What was special about this run: a slower runtime, no connection. */
  readonly notes: readonly string[];
  readonly definitionId: string;
  readonly exchange: string;
  readonly symbols: readonly string[];
  /** First and last UTC day, both included. */
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly replayTimeframe: string;
  readonly experimentId?: string;
  readonly runId?: string;
  readonly experimentUrl?: string;
  readonly persisted: boolean;
  readonly coverageWarnings: readonly string[];
  readonly coverageIssues: readonly TapeCoverageIssue[];
  readonly coverageNotice: TapeCoverageNotice;
}

/**
 * The same capital split evenly over the markets, bought on the first day and
 * kept to the last: no leverage, fees or funding.
 */
export type HoldFigures = Pick<
  EngineBacktestHoldBenchmark,
  "returnPct" | "maxDrawdownPct"
>;

export interface EngineBacktestSweepPointRow {
  readonly coordinate: { readonly values: readonly number[] };
  readonly status: "ok" | "failed";
  readonly metrics?: SweepPointMetrics;
  readonly error?: string;
}

export interface CreateSweepPointSummary {
  readonly coordinate: { readonly values: readonly number[] };
  readonly status: "ok" | "failed";
  readonly error?: string;
  readonly metrics?: EngineBacktestSweepPointRow["metrics"];
}

export interface CreateSweepRequestBody {
  readonly clientSweepId: string;
  readonly baseInputSnapshot: PersistedSnapshot;
  readonly axes: ReadonlyArray<{
    readonly path: readonly string[];
    readonly current: number;
    readonly values: readonly number[];
  }>;
  readonly searchMetadata: {
    readonly mode: SweepMode;
    readonly searchMode: SweepSearchMode;
    readonly concurrency: number;
    readonly requestedCombinationCount: number;
    readonly sampled: boolean;
    readonly validationFromMs?: number;
  };
  readonly aggregateSummary: {
    readonly successfulCount: number;
    readonly failedCount: number;
    readonly liquidatedCount: number;
    readonly elapsedMs: number;
    readonly best: {
      readonly coordinate: { readonly values: readonly number[] };
      readonly returnPct: number;
    } | null;
  };
  readonly pointSummaries: readonly CreateSweepPointSummary[];
  readonly engineVersion: string;
  readonly configSchemaVersion: number;
}

export interface EngineBacktestSweepSuccess {
  readonly persisted: boolean;
  readonly sweepId?: string;
  readonly clientSweepId?: string;
  readonly mode: SweepMode;
  readonly searchMode: SweepSearchMode;
  readonly requestedCombinationCount: number;
  readonly sampled: boolean;
  readonly combinationCount: number;
  readonly successfulCount: number;
  readonly failedCount: number;
  readonly liquidatedCount: number;
  readonly elapsedMs: number;
  /** Backtests that ran at the same time. */
  readonly concurrency: number;
  /** The first place that was not liquidated in the whole range. */
  readonly best: {
    readonly rank: number;
    readonly coordinate: { readonly values: readonly number[] };
    readonly returnPct: number;
    readonly config: unknown;
  } | null;
  /** The days that set the ranking and the days that only check it. */
  readonly split: SweepSplit | null;
  readonly check: SweepRanking["check"];
  readonly fragileAxis: SweepRanking["fragileAxis"];
  readonly inertAxes: SweepRanking["inertAxes"];
  /** In the order of their places. */
  readonly points: SweepRanking["points"];
  readonly hold: HoldFigures | null;
  /** Part of the funding is not in the results. */
  readonly fundingIncomplete: boolean;
  readonly engineVersion: string;
  /** Both return the same numbers; native is several times faster. */
  readonly runtime: "native" | "wasm";
  /** What was special about this run: a slower runtime, no connection. */
  readonly notes: readonly string[];
  readonly definitionId: string;
  readonly exchange: string;
  readonly symbols: readonly string[];
  /** First and last UTC day, both included. */
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly replayTimeframe: string;
  readonly experimentId?: string;
  readonly experimentUrl?: string;
  readonly coverageWarnings: readonly string[];
  readonly coverageIssues: readonly TapeCoverageIssue[];
  readonly coverageNotice: TapeCoverageNotice;
  readonly axes: ReadonlyArray<{
    readonly path: readonly string[];
    readonly current: number;
    readonly values: readonly number[];
  }>;
}
