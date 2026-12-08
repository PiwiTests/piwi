/**
 * The answers of saved dashboards' widgets, kept for 60 seconds per dashboard
 * version, widget, resolved scope and viewer project access, so a dashboard
 * open on several screens, or reloaded, reads the database once a minute.
 * Requests for an answer being computed wait for it rather than computing it
 * again. A rolling or all-time period reads whole UTC days, so the viewer's
 * time zone and locale are not part of its key. A finished run drops the
 * entries of its project.
 */
import { TtlCache } from './ttl-cache';
import { analyticsScopeToQuery } from '#shared/analytics/scope';
import { resolveAllowedProjects, type ProjectAccess } from '#shared/handlers/analytics/common';
import type { DashboardWidgetRequest } from '#shared/handlers/dashboards';

export const DASHBOARD_WIDGET_TTL_MS = 60_000;

interface CachedWidget {
  data: unknown;
  /** The projects the answer read, or every project: a finished run in one of them drops it. */
  projects: 'all' | number[];
}

const cache = new TtlCache<CachedWidget>(DASHBOARD_WIDGET_TTL_MS, 2000);
/** The answers being computed, by key; a finished run's drop leaves them, so they are not cached. */
const inFlight = new Map<string, { promise: Promise<unknown>; dropped: boolean; projects: 'all' | number[] }>();

function accessKey(access: ProjectAccess): string {
  return access === 'all' ? 'all' : [...access].sort((a, b) => a - b).join(',');
}

function scopeKey(request: DashboardWidgetRequest): string {
  const { scope } = request;
  const zoned = (scope.period.kind !== 'rolling' && scope.period.kind !== 'all') || scope.comparison.kind === 'range';
  const query = analyticsScopeToQuery(zoned ? scope : { ...scope, timeZone: undefined, locale: undefined });
  return Object.keys(query)
    .sort()
    .map((k) => `${k}=${query[k]}`)
    .join('&');
}

/** One widget's answer, from the cache when a fresh one exists. */
export async function cachedDashboardWidget(request: DashboardWidgetRequest, access: ProjectAccess): Promise<unknown> {
  const key = [request.version, request.widgetKey, scopeKey(request), accessKey(access)].join('|');
  const hit = cache.get(key);
  if (hit) return hit.data;
  const pending = inFlight.get(key);
  if (pending) return pending.promise;
  // A project-tag filter resolves at run time, so such an answer is dropped by any project's run.
  const projects = request.scope.projectTags?.length ? 'all' : resolveAllowedProjects(request.scope, access);
  const entry = { promise: request.run(), dropped: false, projects };
  inFlight.set(key, entry);
  try {
    const data = await entry.promise;
    if (!entry.dropped) cache.set(key, { data, projects });
    return data;
  } finally {
    if (inFlight.get(key) === entry) inFlight.delete(key);
  }
}

/** Drop the cached answers that read a project, when one of its runs finishes. */
export function dropProjectWidgets(projectId: number): number {
  for (const [key, entry] of inFlight) {
    if (entry.projects === 'all' || entry.projects.includes(projectId)) {
      entry.dropped = true;
      inFlight.delete(key);
    }
  }
  return cache.deleteWhere((entry) => entry.projects === 'all' || entry.projects.includes(projectId));
}
