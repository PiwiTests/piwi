import { asc, desc, inArray } from 'drizzle-orm';
import { failureClusters } from '../../../server/database/schema';
import type { DrizzleDB } from '../db';
import type { AnalyticsScope } from '../../analytics/scope';
import type { AnalyticsClusterLandscape, AnalyticsClusterRow } from '../../analytics/types';
import { DAY_MS, fetchContextProjects, getAnalyticsContext, type ProjectAccess } from './common';
import { clusterNames } from './cluster-names';
import { clusterValue, loadClusters, openAt } from './metric-values';

const TOP_CLUSTERS = 15;

/**
 * Failure clusters open at the period's end across every project the caller
 * can see, snoozed ones aside: the biggest root causes, the error-type mix,
 * and the clusters whose fix landed in the period. Clusters survive run
 * retention, so this view works on long horizons too.
 */
export async function getAnalyticsClusterLandscape(
  db: DrizzleDB,
  scope: AnalyticsScope,
  access: ProjectAccess = 'all',
): Promise<AnalyticsClusterLandscape> {
  const empty: AnalyticsClusterLandscape = { totalOpen: 0, fixedInPeriod: 0, byErrorType: [], clusters: [] };

  const ctx = await getAnalyticsContext(db, scope, access);
  const allowed = ctx.allowed;
  if (allowed !== 'all' && allowed.length === 0) return empty;

  // The counts are the catalog's metrics, so the widget and the headline agree.
  const from = ctx.period.from.getTime();
  const to = ctx.period.to.getTime();
  const loaded = await loadClusters(db, ctx, from);
  const open = loaded.filter((c) => openAt(c, to, ctx.now));
  const fixedInPeriod = clusterValue('failure-causes-fixed', loaded, from, to, ctx.now) as number;

  const byErrorType = new Map<string, number>();
  for (const cluster of open) {
    const type = cluster.errorType ?? 'unknown';
    byErrorType.set(type, (byErrorType.get(type) ?? 0) + 1);
  }

  const topIds = [...open]
    .sort((a, b) => (b.occurrences ?? 0) - (a.occurrences ?? 0) || a.id - b.id)
    .slice(0, TOP_CLUSTERS)
    .map((c) => c.id);
  const rows: any[] =
    topIds.length === 0
      ? []
      : await db
          .select({
            id: failureClusters.id,
            projectId: failureClusters.projectId,
            title: failureClusters.title,
            signature: failureClusters.signature,
            errorType: failureClusters.errorType,
            selector: failureClusters.selector,
            occurrences: failureClusters.occurrences,
            createdAt: failureClusters.createdAt,
          })
          .from(failureClusters)
          .where(inArray(failureClusters.id, topIds))
          .orderBy(desc(failureClusters.occurrences), asc(failureClusters.id));

  const scopedProjects = await fetchContextProjects(db, ctx);
  const projectById = new Map(scopedProjects.map((p) => [p.id, p]));
  const end = Math.min(to, ctx.now);

  const names = await clusterNames(db, rows);
  const clusters = rows.map((cluster): AnalyticsClusterRow => ({
    id: cluster.id,
    projectId: cluster.projectId,
    projectName: projectById.get(cluster.projectId)?.name ?? `Project ${cluster.projectId}`,
    projectLabel: projectById.get(cluster.projectId)?.label ?? null,
    title: cluster.title,
    name: names.get(cluster.id) ?? cluster.signature,
    signature: cluster.signature,
    errorType: cluster.errorType,
    selector: cluster.selector ?? null,
    occurrences: cluster.occurrences ?? 0,
    ageDays: Math.max(0, Math.floor((end - new Date(cluster.createdAt).getTime()) / DAY_MS)),
    firstSeenAt: cluster.createdAt,
  }));

  return {
    totalOpen: open.length,
    fixedInPeriod,
    byErrorType: [...byErrorType.entries()]
      .map(([errorType, count]) => ({ errorType, count }))
      .sort((a, b) => b.count - a.count),
    clusters,
  };
}
