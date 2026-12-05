/**
 * Quality report bundles kept for five minutes, so a preview and the
 * downloads and snapshot made from it compute the report once. The key is
 * every option the bundle depends on but the time it was asked; each caller
 * gets its own copy. A finished run drops the bundles that read its project.
 */
import { createHash } from 'node:crypto';
import { TtlCache } from '../ttl-cache';
import { analyticsScopeToQuery } from '#shared/analytics/scope';
import { resolveAllowedProjects } from '#shared/handlers/analytics/common';
import { collectReportBundle, type CollectReportOptions } from '#shared/reports/collect';
import type { DrizzleDB } from '#shared/handlers/db';
import type { ReportBundle } from '#shared/reports/types';

export const REPORT_BUNDLE_TTL_MS = 5 * 60_000;

interface CachedBundle {
  bundle: Promise<ReportBundle>;
  /** The projects the bundle read, or every project: a finished run in one of them drops it. */
  projects: 'all' | number[];
}

const cache = new TtlCache<CachedBundle>(REPORT_BUNDLE_TTL_MS, 200);

function bundleKey(opts: CollectReportOptions): string {
  const access = opts.access ?? 'all';
  const key = JSON.stringify([
    opts.dashboard,
    opts.scope ? Object.entries(analyticsScopeToQuery(opts.scope)).sort() : null,
    access === 'all' ? 'all' : [...access].sort((a, b) => a - b),
    opts.language ?? null,
    opts.locale ?? null,
    opts.timeZone ?? null,
    opts.baseUrl ?? null,
    opts.piwiVersion ?? null,
  ]);
  return createHash('sha256').update(key).digest('hex');
}

/** A report bundle, computed once for the same options within five minutes. */
export async function cachedReportBundle(db: DrizzleDB, opts: CollectReportOptions): Promise<ReportBundle> {
  const key = bundleKey(opts);
  let entry = cache.get(key);
  if (!entry) {
    const scope = opts.scope;
    entry = {
      bundle: collectReportBundle(db, opts),
      projects: !scope || scope.projectTags?.length ? 'all' : resolveAllowedProjects(scope, opts.access ?? 'all'),
    };
    cache.set(key, entry);
    entry.bundle.catch(() => cache.delete(key));
  }
  return structuredClone(await entry.bundle);
}

/** Drop the bundles that read a project, when one of its runs finishes. */
export function dropProjectReportBundles(projectId: number): number {
  return cache.deleteWhere((entry) => entry.projects === 'all' || entry.projects.includes(projectId));
}
