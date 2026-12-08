import { and, inArray, sql } from 'drizzle-orm';
import { testRuns } from '../../../server/database/schema';
import type { DrizzleDB } from '../db';
import type { AnalyticsScope } from '../../analytics/scope';
import type { AnalyticsTimeoutHygiene, AnalyticsTimeoutRow } from '../../analytics/types';
import { eligibleRunSql } from '../../run-eligibility';
import type { TimeoutOpportunity } from '../../analytics/timeout-hygiene';
import { getProjectTimeoutOpportunities, TERMINAL_STATUSES } from '../projects';
import { fetchContextProjects, getAnalyticsContext, type ProjectAccess } from './common';

const RUNS_PER_PROJECT = 50;
const TOP_ROWS = 20;
const MAX_PROJECTS = 50;

/**
 * Each project's opportunities, per database, with the version of the runs they read: they hold until a run the
 * detection reads finishes, goes or stops counting.
 */
const opportunityCache = new WeakMap<
  DrizzleDB,
  Map<number, { version: string; opportunities: TimeoutOpportunity[] }>
>();

/**
 * The version of each project's finished runs that the detection reads (`flakiness` eligibility): their count and
 * newest id, so a run that finishes after a newer one changes it too.
 */
async function runVersions(
  db: DrizzleDB,
  projectIds: number[],
): Promise<Map<number, { newest: number; version: string }>> {
  if (projectIds.length === 0) return new Map();
  const rows: Array<{ projectId: number; newest: number; count: number }> = await db
    .select({
      projectId: testRuns.projectId,
      newest: sql<number>`MAX(${testRuns.id})`.mapWith(Number),
      count: sql<number>`COUNT(*)`.mapWith(Number),
    })
    .from(testRuns)
    .where(
      and(
        inArray(testRuns.projectId, projectIds),
        inArray(testRuns.status, TERMINAL_STATUSES),
        eligibleRunSql('flakiness'),
      ),
    )
    .groupBy(testRuns.projectId);
  return new Map(rows.map((row) => [row.projectId, { newest: row.newest, version: `${row.count}:${row.newest}` }]));
}

async function projectOpportunities(db: DrizzleDB, projectId: number, version: string) {
  let cache = opportunityCache.get(db);
  if (!cache) {
    cache = new Map();
    opportunityCache.set(db, cache);
  }
  const hit = cache.get(projectId);
  if (hit && hit.version === version) return hit.opportunities;
  const opportunities = await getProjectTimeoutOpportunities(db, projectId, RUNS_PER_PROJECT);
  cache.set(projectId, { version, opportunities });
  return opportunities;
}

/**
 * Timeout-reduction opportunities across every project the caller can see —
 * reuses the per-project detection so the cross-project feed matches the
 * project pages exactly. Uses default thresholds (the per-project endpoint
 * applies operator-tuned thresholds where the exact recommended value matters).
 * Reads each project's last 50 finished runs whatever the period, for the 50
 * projects that ran most recently, and computes a project again only once it
 * has finished another run.
 */
export async function getAnalyticsTimeoutHygiene(
  db: DrizzleDB,
  scope: AnalyticsScope,
  access: ProjectAccess = 'all',
): Promise<AnalyticsTimeoutHygiene> {
  const ctx = await getAnalyticsContext(db, scope, access);
  const allProjects = await fetchContextProjects(db, ctx);
  const newest = await runVersions(
    db,
    allProjects.map((p) => p.id),
  );
  const scopedProjects = allProjects
    .filter((p) => newest.has(p.id))
    .sort((a, b) => newest.get(b.id)!.newest - newest.get(a.id)!.newest)
    .slice(0, MAX_PROJECTS);
  const inFilter = (projectId: number, testCaseId: number) =>
    !ctx.testFilter?.testCaseIds || !!ctx.testFilter.testCaseIds.get(projectId)?.has(testCaseId);

  const perProject = await Promise.all(
    scopedProjects.map(async (project) => {
      const opps = await projectOpportunities(db, project.id, newest.get(project.id)!.version);
      return opps
        .filter((o) => inFilter(project.id, o.testCaseId))
        .map((o): AnalyticsTimeoutRow => ({
          projectId: project.id,
          projectName: project.name,
          projectLabel: project.label,
          testCaseId: o.testCaseId,
          title: o.title,
          filePath: o.filePath,
          kind: o.kind,
          timeout: o.timeout,
          p95: o.p95,
          recommendedTimeout: o.recommendedTimeout,
          estimatedSavingMs: o.estimatedSavingMs,
          impact: o.impact,
          hasSlowAnnotation: o.hasSlowAnnotation,
        }));
    }),
  );

  const rows = perProject.flat().sort((a, b) => b.impact - a.impact);
  return {
    rows: rows.slice(0, TOP_ROWS),
    oversizedCount: rows.filter((r) => r.kind === 'oversized-timeout').length,
    staleSlowCount: rows.filter((r) => r.kind === 'stale-slow').length,
    totalEstimatedSavingMs: rows.reduce((sum, r) => sum + r.estimatedSavingMs, 0),
    topProjectId: rows[0]?.projectId ?? null,
  };
}
