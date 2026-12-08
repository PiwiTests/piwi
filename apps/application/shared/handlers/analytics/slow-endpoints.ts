import { and, desc, eq, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import { networkRequests, testRuns, testRunsCases } from '../../../server/database/schema';
import type { DrizzleDB } from '../db';
import type { AnalyticsScope } from '../../analytics/scope';
import type { AnalyticsSlowEndpoints, AnalyticsSlowEndpointRow } from '../../analytics/types';
import { percentile } from '../../utils/stats';
import { isErrorRequestStatus } from '../../utils/route';
import { contextRunConditions, getAnalyticsContext, type ProjectAccess } from './common';

const TOP_ENDPOINTS = 20;
const MIN_REQUESTS = 3;

/**
 * Backend endpoints aggregated across every project's network captures —
 * p50/p90 latency, error rate, and how many projects hit each route. A shared
 * endpoint regressing shows up here before it's obvious in any single suite.
 * Without a test filter the database groups the requests and ranks their
 * durations (`aggregateInSql`); a test filter, held in memory, reads them.
 */
export async function getAnalyticsSlowEndpoints(
  db: DrizzleDB,
  scope: AnalyticsScope,
  access: ProjectAccess = 'all',
): Promise<AnalyticsSlowEndpoints> {
  const ctx = await getAnalyticsContext(db, scope, access);
  if (ctx.allowed !== 'all' && ctx.allowed.length === 0) return { endpoints: [], totalRequests: 0 };

  const conditions = [
    ...contextRunConditions(ctx, ctx.period.from.getTime(), ctx.period.to.getTime()),
    isNotNull(networkRequests.duration),
  ];
  const filter = ctx.testFilter;
  if (!filter) return aggregateInSql(db, conditions);
  const fields = {
    projectId: testRuns.projectId,
    method: networkRequests.method,
    url: networkRequests.url,
    normalizedUrl: networkRequests.normalizedUrl,
    status: networkRequests.status,
    duration: networkRequests.duration,
  };

  // A test filter reaches requests through the execution that made them.
  if (filter.browsers) conditions.push(inArray(testRunsCases.browserName, filter.browsers));
  const joined: any[] = await db
    .select({ ...fields, testCaseId: testRunsCases.testCaseId })
    .from(networkRequests)
    .innerJoin(testRuns, eq(networkRequests.testRunId, testRuns.id))
    .innerJoin(testRunsCases, eq(networkRequests.testRunsCaseId, testRunsCases.id))
    .where(and(...conditions));
  const rows = filter.testCaseIds
    ? joined.filter((row) => filter.testCaseIds!.get(row.projectId)?.has(row.testCaseId))
    : joined;

  interface Group {
    durations: number[];
    errors: number;
    projects: Set<number>;
  }
  const groups = new Map<string, Group>();
  for (const row of rows) {
    // As in the database: a request stored without a normalized URL groups under its raw URL.
    const key = `${row.method} ${row.normalizedUrl ?? row.url ?? row.method}`;
    let group = groups.get(key);
    if (!group) {
      group = { durations: [], errors: 0, projects: new Set() };
      groups.set(key, group);
    }
    group.durations.push(row.duration as number);
    if (isErrorRequestStatus(row.status)) group.errors++;
    group.projects.add(row.projectId);
  }

  const endpoints: AnalyticsSlowEndpointRow[] = [];
  for (const [key, group] of groups) {
    if (group.durations.length < MIN_REQUESTS) continue;
    const spaceIndex = key.indexOf(' ');
    const sorted = group.durations.slice().sort((a, b) => a - b);
    endpoints.push({
      method: key.slice(0, spaceIndex),
      route: key.slice(spaceIndex + 1),
      requests: group.durations.length,
      p50Ms: percentile(sorted, 50),
      p90Ms: percentile(sorted, 90),
      maxMs: sorted[sorted.length - 1] ?? 0,
      errorRate: Math.round((group.errors / group.durations.length) * 1000) / 10,
      projectCount: group.projects.size,
    });
  }

  endpoints.sort((a, b) => b.p90Ms - a.p90Ms || b.requests - a.requests);

  return {
    endpoints: endpoints.slice(0, TOP_ENDPOINTS),
    totalRequests: rows.length,
  };
}

/**
 * The same aggregation in the database: each route's requests ranked by
 * duration, the nearest-rank p50 and p90 (`percentile`) read at rank
 * ceil(p·n/100). A request stored without a normalized URL groups under its
 * raw URL.
 */
async function aggregateInSql(db: DrizzleDB, conditions: SQL[]): Promise<AnalyticsSlowEndpoints> {
  const route = sql`COALESCE(${networkRequests.normalizedUrl}, ${networkRequests.url}, ${networkRequests.method})`;
  const ranked = db.$with('ranked').as(
    db
      .select({
        method: sql<string>`${networkRequests.method}`.as('method'),
        route: sql<string>`${route}`.as('route'),
        duration: sql<number>`${networkRequests.duration}`.as('duration'),
        status: sql<number | null>`${networkRequests.status}`.as('status'),
        projectId: sql<number>`${testRuns.projectId}`.as('project_id'),
        rn: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${networkRequests.method}, ${route} ORDER BY ${networkRequests.duration})`.as(
          'rn',
        ),
        n: sql<number>`COUNT(*) OVER (PARTITION BY ${networkRequests.method}, ${route})`.as('n'),
      })
      .from(networkRequests)
      .innerJoin(testRuns, eq(networkRequests.testRunId, testRuns.id))
      .where(and(...conditions)),
  );
  const atRank = (p: number) =>
    sql<number>`MAX(CASE WHEN ${ranked.rn} = (${sql.raw(String(p))} * ${ranked.n} + 99) / 100 THEN ${ranked.duration} END)`.mapWith(
      Number,
    );
  const p90 = atRank(90);
  const [rows, [total]] = await Promise.all([
    db
      .with(ranked)
      .select({
        method: ranked.method,
        route: ranked.route,
        requests: sql<number>`COUNT(*)`.mapWith(Number),
        p50Ms: atRank(50),
        p90Ms: p90,
        maxMs: sql<number>`MAX(${ranked.duration})`.mapWith(Number),
        errors:
          sql<number>`SUM(CASE WHEN COALESCE(${ranked.status}, 0) >= 400 OR COALESCE(${ranked.status}, 0) <= 0 THEN 1 ELSE 0 END)`.mapWith(
            Number,
          ),
        projectCount: sql<number>`COUNT(DISTINCT ${ranked.projectId})`.mapWith(Number),
      })
      .from(ranked)
      .groupBy(sql`${ranked.method}`, sql`${ranked.route}`)
      .having(sql`COUNT(*) >= ${MIN_REQUESTS}`)
      .orderBy(desc(p90), desc(sql`COUNT(*)`))
      .limit(TOP_ENDPOINTS),
    db
      .select({ count: sql<number>`COUNT(*)`.mapWith(Number) })
      .from(networkRequests)
      .innerJoin(testRuns, eq(networkRequests.testRunId, testRuns.id))
      .where(and(...conditions)),
  ]);
  return {
    endpoints: rows.map((row): AnalyticsSlowEndpointRow => ({
      method: row.method,
      route: row.route,
      requests: row.requests,
      p50Ms: row.p50Ms,
      p90Ms: row.p90Ms,
      maxMs: row.maxMs,
      errorRate: Math.round((row.errors / row.requests) * 1000) / 10,
      projectCount: row.projectCount,
    })),
    totalRequests: total?.count ?? 0,
  };
}
