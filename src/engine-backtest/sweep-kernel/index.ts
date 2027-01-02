/**
 * Pure Sweep domain kernel shared by Web and CLI.
 * alphafox-cli vendors this folder at src/engine-backtest/sweep-kernel.
 * No DOM, IndexedDB, React, or WASM host dependencies.
 */
export {
  DEFAULT_SWEEP_CONCURRENCY,
  FREE_MAX_SWEEP_COMBINATIONS,
  FREE_MAX_SWEEP_PARAMS,
  MAX_SWEEP_CONCURRENCY,
  PRO_MAX_SWEEP_COMBINATIONS,
  resolveMaxSweepCombinations,
  resolveMaxSweepParams,
  resolveSweepConcurrency,
  SWEEP_CONCURRENCY_OPTIONS,
  SWEEP_SERIAL_CONCURRENCY,
  type SweepConcurrency,
} from "./caps";
export {
  applySweepCoordinate,
  buildSweepAxisValues,
  estimateFastSweepCombinationCount,
  planSweep,
  planSweepFastRefinement,
} from "./plan";
export {
  analyzeSweepIsland,
  extractSweepMetrics,
  rankingStretch,
  resolveIslandRiskLevel,
  scoreSweepPoint,
  selectBestNonLiquidatedPoint,
} from "./results";
export {
  createSweepSessionState,
  reduceSweepSession,
} from "./session";
export type {
  SweepCloudSaveState,
  SweepExecutionState,
  SweepSessionEvent,
  SweepSessionState,
} from "./session";
export type {
  IslandAnalysis,
  IslandCounterexample,
  IslandRiskLevel,
  IslandWarning,
  ScoredSweepPoint,
  SweepMetricPoint,
  SweepMetricsSource,
  SweepPoint,
  SweepPointMetrics,
  SweepStretchMetrics,
} from "./results";
export type {
  SweepAxisInput,
  SweepAxisWindow,
  SweepConfigRecord,
  SweepCoordinate,
  SweepPlan,
  SweepPlanAxis,
  SweepSearchMode,
  SweepSubscriptionTier,
} from "./types";
