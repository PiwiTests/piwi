import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { projects } from '../../database/schema';
import { emitNotification } from './emit';
import { parseAnalyticsScope } from '#shared/analytics/scope';
import { TARGET_WATCH_PERIOD, targetCrossings, type TargetState, type TargetStates } from '#shared/analytics/targets';
import { dayKey, getAnalyticsContext } from '#shared/handlers/analytics/common';
import { evaluateTargets } from '#shared/handlers/analytics/targets';
import { resolveCiCost } from '#shared/handlers/ci-cost';
import type { DrizzleDB } from '#shared/handlers/db';
import type { TargetCrossedPayload } from '#shared/notification-events';

/**
 * Read the targets of the projects given (every project with `'all'`) over the last 7 days, with each project's
 * default scope, and send `target.crossed` for each verdict that differs from the one stored on the project. The
 * stored verdicts are updated in the same pass, so a crossing is sent once. Returns the number of crossings.
 */
export async function emitTargetCrossings(
  db: DrizzleDB,
  projectIds: 'all' | number[],
  now = Date.now(),
): Promise<number> {
  if (projectIds !== 'all' && projectIds.length === 0) return 0;
  const rows: { id: number; targets: unknown; targetStates: unknown }[] = await db
    .select({ id: projects.id, targets: projects.targets, targetStates: projects.targetStates })
    .from(projects)
    .where(and(isNotNull(projects.targets), projectIds === 'all' ? undefined : inArray(projects.id, projectIds)));
  if (rows.length === 0) return 0;
  const { cost } = await resolveCiCost(db);
  let sent = 0;
  for (const row of rows) {
    const scope = parseAnalyticsScope({ period: TARGET_WATCH_PERIOD, projects: String(row.id) });
    const ctx = await getAnalyticsContext(db, scope, 'all', now);
    const verdicts = await evaluateTargets(db, ctx, cost);
    const { crossings, states } = targetCrossings(row.targetStates, verdicts);
    if (!sameStates(states, row.targetStates)) {
      await db
        .update(projects)
        .set({ targetStates: states as TargetStates })
        .where(eq(projects.id, row.id));
    }
    for (const verdict of crossings) {
      const payload: TargetCrossedPayload = {
        projectId: verdict.projectId,
        projectName: verdict.projectName,
        target: verdict.key,
        metric: verdict.metric,
        direction: verdict.direction,
        goal: verdict.target,
        actual: verdict.actual!,
        met: verdict.met!,
        day: dayKey(now),
      };
      await emitNotification(db as never, 'target.crossed', payload);
      sent += 1;
    }
  }
  return sent;
}

/** Whether two stored verdict sets agree, whatever the order of their keys (PostgreSQL's `jsonb` reorders them). */
function sameStates(next: TargetStates, stored: unknown): boolean {
  const previous = (stored && typeof stored === 'object' ? stored : {}) as Record<string, Partial<TargetState>>;
  const keys = Object.keys(next) as (keyof TargetStates)[];
  if (keys.length !== Object.keys(previous).length) return false;
  return keys.every((key) => previous[key]?.stored === next[key]!.stored && previous[key]?.met === next[key]!.met);
}
