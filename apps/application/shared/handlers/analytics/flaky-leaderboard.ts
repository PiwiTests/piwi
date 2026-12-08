import { and, eq, inArray, sql } from 'drizzle-orm';
import { testCases, testRuns, testRunsCases } from '../../../server/database/schema';
import type { DrizzleDB } from '../db';
import type { AnalyticsScope } from '../../analytics/scope';
import type { AnalyticsFlakyRow } from '../../analytics/types';
import { failedStatusSql } from '../../utils/pass-rate-sql';
import {
  analyticsFlakySql,
  fetchContextProjects,
  flakyRunConditions,
  getAnalyticsContext,
  type AnalyticsContext,
  type ProjectAccess,
} from './common';

const TOP_TESTS = 20;
/** Test ids per query of the second pass, under every driver's limit on bound parameters. */
const ID_CHUNK = 500;

/**
 * The flaky tests of the period across every project the caller can see,
 * those the flaky-tests metric counts (`analyticsFlakySql`), ranked by impact:
 * the CI minutes they wasted (wait steps and failed attempts, as the wasted
 * CI minutes metric adds them) and the runs they flaked in. Each test's flake
 * rate is its retry-pass runs over the runs where it passed or failed. Every
 * count is aggregated in SQL over the scope's runs, its test filter applied.
 */
export async function getAnalyticsFlakyLeaderboard(
  db: DrizzleDB,
  scope: AnalyticsScope,
  access: ProjectAccess = 'all',
): Promise<AnalyticsFlakyRow[]> {
  const ctx = await getAnalyticsContext(db, scope, access);
  if (ctx.allowed !== 'all' && ctx.allowed.length === 0) return [];
  const from = ctx.period.from.getTime();
  const to = ctx.period.to.getTime();
  const runs = flakyRunConditions(ctx, from, to);
  const browsers = ctx.testFilter?.browsers;
  const browserCondition = browsers ? inArray(testRunsCases.browserName, browsers) : undefined;

  const flaked: Array<{ projectId: number; testCaseId: number; retryPassRuns: number; lastFlakeAt: Date | null }> =
    await db
      .select({
        projectId: testRuns.projectId,
        testCaseId: testRunsCases.testCaseId,
        retryPassRuns: sql<number>`COUNT(DISTINCT ${testRunsCases.testRunId})`.mapWith(Number),
        lastFlakeAt: sql<Date | null>`MAX(${testRuns.startTime})`.mapWith(testRuns.startTime),
      })
      .from(testRunsCases)
      .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
      .where(and(...runs, analyticsFlakySql(), browserCondition))
      .groupBy(testRuns.projectId, testRunsCases.testCaseId);
  const kept = flaked.filter((t) => inTestFilter(ctx, t.projectId, t.testCaseId));
  if (kept.length === 0) return [];

  const totals = new Map<number, { runs: number; wastedMs: number; latestRunsCaseId: number }>();
  const ids = kept.map((t) => t.testCaseId);
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const rows: Array<{ testCaseId: number; runs: number; wastedMs: number; latestRunsCaseId: number }> = await db
      .select({
        testCaseId: testRunsCases.testCaseId,
        runs: sql<number>`COUNT(DISTINCT CASE WHEN ${testRunsCases.status} = 'passed' OR ${failedStatusSql(testRunsCases.status)} THEN ${testRunsCases.testRunId} END)`.mapWith(
          Number,
        ),
        wastedMs:
          sql<number>`COALESCE(SUM(COALESCE(${testRunsCases.wastedTimeMs}, 0) + CASE WHEN ${failedStatusSql(testRunsCases.status)} THEN COALESCE(${testRunsCases.duration}, 0) ELSE 0 END), 0)`.mapWith(
            Number,
          ),
        latestRunsCaseId: sql<number>`MAX(${testRunsCases.id})`.mapWith(Number),
      })
      .from(testRunsCases)
      .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
      .where(and(...runs, inArray(testRunsCases.testCaseId, ids.slice(i, i + ID_CHUNK)), browserCondition))
      .groupBy(testRunsCases.testCaseId);
    for (const row of rows) totals.set(row.testCaseId, row);
  }

  const ranked = kept
    .map((t) => {
      const total = totals.get(t.testCaseId);
      const runCount = Math.max(total?.runs ?? 0, t.retryPassRuns);
      const wastedCiMinutes = Math.round(((total?.wastedMs ?? 0) / 60_000) * 100) / 100;
      return {
        ...t,
        runCount,
        wastedCiMinutes,
        latestRunsCaseId: total?.latestRunsCaseId ?? 0,
        impact: Math.round(wastedCiMinutes * 0.7 + t.retryPassRuns * 30 * 0.3),
      };
    })
    .sort((a, b) => b.impact - a.impact || b.retryPassRuns - a.retryPassRuns || a.testCaseId - b.testCaseId)
    .slice(0, TOP_TESTS);

  const [cases, projects] = await Promise.all([
    db
      .select({
        id: testCases.id,
        title: testCases.title,
        filePath: testCases.filePath,
        rootCause: testCases.flakyRootCause,
      })
      .from(testCases)
      .where(
        inArray(
          testCases.id,
          ranked.map((t) => t.testCaseId),
        ),
      ) as Promise<Array<{ id: number; title: string; filePath: string; rootCause: string | null }>>,
    fetchContextProjects(db, ctx),
  ]);
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const projectById = new Map(projects.map((p) => [p.id, p]));

  return ranked.map((t): AnalyticsFlakyRow => {
    const testCase = caseById.get(t.testCaseId);
    const project = projectById.get(t.projectId);
    return {
      projectId: t.projectId,
      projectName: project?.name ?? `Project ${t.projectId}`,
      projectLabel: project?.label ?? null,
      testCaseId: t.testCaseId,
      latestRunsCaseId: t.latestRunsCaseId,
      title: testCase?.title ?? '',
      filePath: testCase?.filePath ?? '',
      totalRuns: t.runCount,
      retryPassRuns: t.retryPassRuns,
      flakeRate: t.runCount > 0 ? Math.round((100 * t.retryPassRuns) / t.runCount) : 0,
      rootCause: testCase?.rootCause ?? null,
      impact: t.impact,
      wastedCiMinutes: t.wastedCiMinutes,
      lastFlakeAt: t.lastFlakeAt,
    };
  });
}

function inTestFilter(ctx: AnalyticsContext, projectId: number, testCaseId: number): boolean {
  const ids = ctx.testFilter?.testCaseIds;
  return !ids || (ids.get(projectId)?.has(testCaseId) ?? false);
}
