import {
  analyzeSweepIsland,
  rankingStretch,
  scoreSweepPoint,
  type SweepPoint,
  type SweepPointMetrics,
} from "./sweep-kernel";

/**
 * The order of the combinations and what it is worth. Same rules as
 * `engine-backtest-sweep.ts` of alphafox-web, so that a search shows the same
 * places here and there.
 */

/** How many of the first places the check looks at. */
const CHECKED_PLACES = 10;
/** With fewer places a count of survivors says nothing. */
const MIN_CHECKED_PLACES = 3;

export interface SweepAxis {
  readonly path: readonly string[];
  readonly current: number;
  readonly values: readonly number[];
}

type Ranked = SweepPoint & {
  /**
   * Place by return against drawdown; equal outcomes share one. Null when it
   * failed or was wiped out.
   */
  readonly rank: number | null;
};

export interface SweepRanking {
  /** In the order of their places. */
  readonly points: readonly Ranked[];
  /** The first place that survived the whole range. */
  readonly best: (Ranked & { readonly metrics: SweepPointMetrics }) | null;
  /** How many of the first places also made money in the part they were not chosen on. */
  readonly check: { readonly places: number; readonly profitable: number } | null;
  /** The next value of this parameter does far worse, or is liquidated. */
  readonly fragileAxis: string | null;
  /** Parameters that changed nothing, whatever their value. */
  readonly inertAxes: readonly string[];
}

export function rankSweep(
  points: readonly SweepPoint[],
  axes: readonly SweepAxis[]
): SweepRanking {
  const ordered = points
    .map((point) => ({
      point,
      score: point.metrics ? scoreSweepPoint(point.metrics) : null,
      outcome: outcomeKey(point),
      unchanged: axes.filter(
        (axis, index) => point.coordinate.values[index] === axis.current
      ).length,
    }))
    .sort(
      (left, right) =>
        compareScores(left.score, right.score) ||
        Number(Boolean(right.point.metrics)) - Number(Boolean(left.point.metrics)) ||
        // Keeps equals together, first the one that changes the current setup
        // least. Without a place, they stay in the order of their values.
        (left.score === null
          ? 0
          : left.outcome.localeCompare(right.outcome) ||
            right.unchanged - left.unchanged) ||
        compareValues(left.point.coordinate.values, right.point.coordinate.values)
    );
  let place = 0;
  const ranked = ordered.map(({ point, score, outcome }, index): Ranked => {
    if (index === 0 || outcome !== ordered[index - 1]!.outcome) place += 1;
    return { ...point, rank: score === null ? null : place };
  });
  const best =
    ranked.find(
      (point): point is Ranked & { readonly metrics: SweepPointMetrics } =>
        point.rank !== null && point.metrics?.liquidationCount === 0
    ) ?? null;
  return {
    points: ranked,
    best,
    check: checkFirstPlaces(ranked),
    fragileAxis: best ? findFragileAxis(ranked, axes, best.coordinate.values) : null,
    inertAxes: findInertAxes(ranked, axes),
  };
}

/** Two combinations with the same key did exactly the same. */
function outcomeKey(point: SweepPoint): string {
  return point.metrics ? JSON.stringify(point.metrics) : "";
}

function compareScores(left: number | null, right: number | null): number {
  if (left === null || right === null) {
    return Number(left === null) - Number(right === null);
  }
  return right - left;
}

function compareValues(left: readonly number[], right: readonly number[]): number {
  for (const [index, value] of left.entries()) {
    const difference = value - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

function checkFirstPlaces(points: readonly Ranked[]): SweepRanking["check"] {
  if (!points.some((point) => point.metrics?.selection)) return null;
  const places = points
    .filter(
      (point, index) =>
        point.rank !== null &&
        point.rank <= CHECKED_PLACES &&
        point.rank !== points[index - 1]?.rank
    )
    .map((point) => point.metrics?.validation);
  const idle = places.every(
    (stretch) => stretch && stretch.returnPct === 0 && stretch.maxDrawdownPct === 0
  );
  if (places.length < MIN_CHECKED_PLACES || idle) return null;
  return {
    places: places.length,
    profitable: places.filter(
      (stretch) => stretch && !stretch.liquidated && stretch.returnPct > 0
    ).length,
  };
}

/** The parameter whose neighbouring values differ most from the best one. */
function findFragileAxis(
  points: readonly Ranked[],
  axes: readonly SweepAxis[],
  best: readonly number[]
): string | null {
  let worst: { axis: string; score: number } | null = null;
  for (const [axisIndex, axis] of axes.entries()) {
    const line = points.filter(
      (point) =>
        point.metrics &&
        point.coordinate.values.every(
          (value, index) => index === axisIndex || value === best[index]
        )
    );
    const { warning } = analyzeSweepIsland(
      line.map((point) => {
        const stretch = rankingStretch(point.metrics!);
        return {
          value: point.coordinate.values[axisIndex]!,
          returnPct: stretch.returnPct,
          maxDrawdownPct: stretch.maxDrawdownPct,
          liquidationCount: point.metrics!.liquidationCount,
        };
      }),
      best[axisIndex]!
    );
    if (warning && (!worst || warning.islandScore > worst.score)) {
      worst = { axis: axis.path.join("."), score: warning.islandScore };
    }
  }
  return worst?.axis ?? null;
}

function findInertAxes(
  points: readonly Ranked[],
  axes: readonly SweepAxis[]
): string[] {
  return axes
    .filter((_axis, axisIndex) => {
      const outcomes = new Map<string, string>();
      let compared = false;
      for (const point of points) {
        if (!point.metrics) continue;
        const others = point.coordinate.values
          .filter((_value, index) => index !== axisIndex)
          .join();
        const known = outcomes.get(others);
        if (known === undefined) outcomes.set(others, outcomeKey(point));
        else if (known !== outcomeKey(point)) return false;
        else compared = true;
      }
      return compared;
    })
    .map((axis) => axis.path.join("."));
}
