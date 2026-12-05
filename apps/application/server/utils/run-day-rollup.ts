import { recomputeRollupCells } from '#shared/handlers/analytics/rollups';
import { dayKey } from '#shared/handlers/analytics/common';
import type { DbClient as DB } from '../database';
import { runEventBus } from './run-events';

/** Recomputes the daily rollup of the day a run started, after its status changed outside finalize, and announces it. */
export async function recomputeRunDayRollup(db: DB, runId: number, projectId: number, startTime: Date): Promise<void> {
  try {
    await recomputeRollupCells(db, [{ projectId, day: dayKey(startTime) }]);
    runEventBus.publishGlobal({ type: 'rollup-updated', runId, projectId });
  } catch (e) {
    console.error(`[analytics] recomputing the rollup of run ${runId} failed`, e);
  }
}
