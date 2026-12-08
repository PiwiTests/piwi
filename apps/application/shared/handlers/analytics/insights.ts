import type { DrizzleDB } from '../db';
import type { AnalyticsScope } from '../../analytics/scope';
import type { AnalyticsInsight } from '../../analytics/types';
import { evaluateInsightRules } from '../../analytics/insight-rules';
import { ENGINEERING_INSIGHT_RULES, insightsOptionsSchema } from '../../analytics/registry';
import { getAnalyticsPortfolio } from './portfolio';
import { getAnalyticsCiTimeTrend } from './ci-time-trend';
import { getAnalyticsWastedTime } from './wasted-time';
import { getAnalyticsClusterLandscape } from './cluster-landscape';
import { getAnalyticsFlakyLeaderboard } from './flaky-leaderboard';
import { getAnalyticsRegressionVelocity } from './regression-velocity';
import { getAnalyticsSlowEndpoints } from './slow-endpoints';
import { getAnalyticsTimeoutHygiene } from './timeout-hygiene';
import { getAnalyticsContext, type ProjectAccess } from './common';
import { getAnalyticsTimeToFix } from './time-to-fix';
import { getAnalyticsSuiteGrowth } from './suite-growth';
import { getQuarantineCounts } from './flaky-debt';
import { getOpenClustersByOwner } from './ownership';
import { computeMetricValues } from './metric-values';
import { resolveCiCost } from '../ci-cost';
import { getMetric, type MetricId } from '../../analytics/metrics';
import type { InsightContext } from '../../analytics/insight-rules';
import type { AnalyticsContext } from './common';
import type { CiCost } from '../../ci-cost';

/** The metrics the insights watch for moving the wrong way against the comparison period. */
const WATCHED: MetricId[] = ['run-success-rate', 'flaky-tests'];

async function watchedMetrics(
  db: DrizzleDB,
  ctx: AnalyticsContext,
  cost: CiCost | null,
): Promise<NonNullable<InsightContext['watched']>> {
  if (!ctx.comparison) return [];
  const [current, previous] = await Promise.all([
    computeMetricValues(db, ctx, WATCHED, ctx.period.from.getTime(), ctx.period.to.getTime(), { cost }),
    computeMetricValues(db, ctx, WATCHED, ctx.comparison.from.getTime(), ctx.comparison.to.getTime(), { cost }),
  ]);
  const round = (metric: MetricId, value: number | null | undefined) => {
    if (value === null || value === undefined) return null;
    const scale = 10 ** getMetric(metric).precision;
    return Math.round(value * scale) / scale;
  };
  return WATCHED.map((metric) => ({
    metric,
    value: round(metric, current.get(metric)),
    previous: round(metric, previous.get(metric)),
  }));
}

/**
 * Ranked, human-readable findings over the scoped data — computed by the pure
 * rule registry in `shared/analytics/insight-rules.ts` from the other widgets'
 * aggregates, so every insight is consistent with what the page displays. A
 * rule that reads a few numbers of a widget gets them alone (the quarantine
 * counts, the open clusters per owner, the watched metrics), not the widget.
 */
export async function getAnalyticsInsights(
  db: DrizzleDB,
  scope: AnalyticsScope,
  access: ProjectAccess = 'all',
  rawOptions: unknown = {},
): Promise<AnalyticsInsight[]> {
  const { audience } = insightsOptionsSchema.parse(rawOptions ?? {});
  const ctx = await getAnalyticsContext(db, scope, access);
  const [
    portfolio,
    ciTime,
    wastedTime,
    clusters,
    flakyTests,
    regressionVelocity,
    slowEndpoints,
    timeoutHygiene,
    timeToFix,
    suiteGrowth,
    flakyDebt,
    ownership,
    watched,
  ] = await Promise.all([
    getAnalyticsPortfolio(db, scope, access),
    getAnalyticsCiTimeTrend(db, scope, access),
    getAnalyticsWastedTime(db, scope, access),
    getAnalyticsClusterLandscape(db, scope, access),
    getAnalyticsFlakyLeaderboard(db, scope, access),
    getAnalyticsRegressionVelocity(db, scope, access),
    getAnalyticsSlowEndpoints(db, scope, access),
    getAnalyticsTimeoutHygiene(db, scope, access),
    getAnalyticsTimeToFix(db, scope, access),
    getAnalyticsSuiteGrowth(db, scope, access),
    getQuarantineCounts(db, ctx),
    getOpenClustersByOwner(db, ctx),
    resolveCiCost(db).then(({ cost }) => watchedMetrics(db, ctx, cost)),
  ]);

  const insights = evaluateInsightRules({
    scope,
    portfolio,
    ciTime,
    wastedTime,
    clusters,
    flakyTests,
    regressionVelocity,
    slowEndpoints,
    timeoutHygiene,
    // The portfolio evaluates the targets of its projects.
    targets: portfolio.flatMap((row) => row.targets),
    timeToFix,
    suiteGrowth,
    flakyDebt,
    ownership,
    watched,
  });
  if (audience === 'team') return insights;
  const engineering = new Set<string>(ENGINEERING_INSIGHT_RULES);
  return insights.filter((insight) => !engineering.has(insight.ruleId));
}
