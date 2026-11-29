import { eq } from 'drizzle-orm';
import { testRuns } from '../database/schema';
import type { DbClient } from '../database';
import { runEventBus } from './run-events';
import { runFinalizeSideEffects } from './run-finalize-side-effects';
import { updateRunMetadata } from './run-metadata';

/**
 * The metadata key where a `finalizing` run keeps the status its reporter sent
 * to `/finish`, or with its results (`/upload/results`), until its report upload
 * lands or the stale-run sweep settles it.
 */
const PENDING_STATUS_KEY = 'pendingStatus';

/** The status a finalizing run settles to when it holds no pending status. */
const UNKNOWN_FINAL_STATUS = 'interrupted';

function metadataCopy(metadata: unknown): Record<string, unknown> {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>) }
    : {};
}

/** The run's metadata plus the status it finishes with once its report upload lands. */
export function withPendingStatus(metadata: unknown, status: string): Record<string, unknown> {
  return { ...metadataCopy(metadata), [PENDING_STATUS_KEY]: status };
}

/** The status a finalizing run's reporter sent to `/finish`, when one is stored. */
export function readPendingStatus(metadata: unknown): string | undefined {
  const status = metadataCopy(metadata)[PENDING_STATUS_KEY];
  return typeof status === 'string' && status ? status : undefined;
}

/**
 * Give a `finalizing` run the status its reporter sent to `/finish`, or with its
 * results (`/upload/results`), announce its end and fire the finish-time side
 * effects, as `/finish` does for a run with no uploads pending. A settled run
 * holds no stream token, so it takes no more files. The status and metadata
 * come from the run as stored when it settles, with only the pending status
 * taken out, so what another request wrote to its metadata meanwhile stays
 * (`updateRunMetadata`). The update applies only while the run is still
 * finalizing, so when the report upload and the stale-run sweep reach the same
 * run, only one of them settles it. Returns the status set, or null when the
 * run had already left `finalizing`.
 */
export async function settleFinalizingRun(
  db: DbClient,
  run: { id: number; projectId: number },
): Promise<string | null> {
  let status = UNKNOWN_FINAL_STATUS;
  const metadata = await updateRunMetadata(
    db,
    run.id,
    (stored) => {
      status = readPendingStatus(stored) ?? UNKNOWN_FINAL_STATUS;
      const next = metadataCopy(stored);
      delete next[PENDING_STATUS_KEY];
      return next;
    },
    () => ({ status, streamToken: null, updatedAt: new Date() }),
    eq(testRuns.status, 'finalizing'),
  );
  if (!metadata) return null;

  const [settled] = await db.select({ isFullRun: testRuns.isFullRun }).from(testRuns).where(eq(testRuns.id, run.id));

  runEventBus.publish(run.id, { type: 'run-finished', data: { status } });
  runEventBus.publishGlobal({ type: 'run-finished', runId: run.id, projectId: run.projectId, status });
  await runFinalizeSideEffects(db, run.id, {
    projectId: run.projectId,
    metadata,
    isFullRun: settled?.isFullRun ?? null,
    status,
  });
  runEventBus.cleanup(run.id);
  return status;
}
