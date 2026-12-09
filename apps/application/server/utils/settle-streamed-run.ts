import { and, eq, inArray } from 'drizzle-orm';
import { testRuns } from '../database/schema';
import type { DrizzleDB } from '#shared/handlers/db';
import { carryIngestHealth } from '#shared/ingest-health';
import { carryExternalIdDuplicates } from '#shared/external-id-duplicates';
import { carryTagsTruncated } from '#shared/tags-truncated';
import { carryCiRerunOrigin, carryRequestOrigin } from '#shared/run-eligibility';
import { keepIncidentMetadata } from '#shared/run-incident';
import { sanitizeMetadata } from './sanitize';
import { updateRunMetadata, type MetadataObject, type RunUpdate } from './run-metadata';

/**
 * The metadata of a streamed run once its reporter sent its final metadata (`sent`, the `/finish` body's): that
 * metadata, with the incident flag, the ingest health, the truncated tags, the duplicate external ids and the request
 * or CI re-run origin the server recorded kept from `stored`. `stored` itself when the reporter sent none.
 */
export function finishedRunMetadata(sent: unknown, stored: MetadataObject): MetadataObject {
  if (!sent) return stored;
  return (
    keepIncidentMetadata(
      stored,
      carryCiRerunOrigin(
        carryRequestOrigin(
          carryTagsTruncated(
            carryExternalIdDuplicates(
              carryIngestHealth(sanitizeMetadata(sent as Record<string, unknown>), stored),
              stored,
            ),
            stored,
          ),
          stored,
        ),
        stored,
      ),
    ) ?? {}
  );
}

/** The columns a settle writes besides the metadata, which goes through its own argument with its origin and commit. */
export type SettleColumns = Omit<RunUpdate, 'metadata' | 'origin' | 'commit'> & {
  metadata?: never;
  origin?: never;
  commit?: never;
};

/**
 * Settle a streamed run that is running or interrupted with `set`, in one write. With `metadata`, the run's metadata
 * becomes what it returns from the metadata as stored at the write (`updateRunMetadata`), so what another request of
 * the run records meanwhile stays; without it the metadata, its origin and its commit stay as they are.
 *
 * Returns the run's metadata once settled, or null when the run is neither running nor interrupted (another request
 * settled it).
 */
export async function settleStreamedRun(
  db: DrizzleDB,
  runId: number,
  set: SettleColumns,
  metadata: ((stored: MetadataObject) => MetadataObject) | null,
): Promise<{ metadata: unknown } | null> {
  const settling = inArray(testRuns.status, ['running', 'interrupted']);
  if (metadata) {
    const written = await updateRunMetadata(db, runId, metadata, set, settling);
    return written && { metadata: written };
  }
  const [settled] = await db
    .update(testRuns)
    .set(set)
    .where(and(eq(testRuns.id, runId), settling))
    .returning({ stored: testRuns.metadata });
  return settled ? { metadata: settled.stored } : null;
}
