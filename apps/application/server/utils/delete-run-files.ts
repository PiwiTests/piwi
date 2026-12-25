import { posix } from 'path';
import { getDatabase } from '../database';
import { files, traceBlobs, traceResources, traceBlobResources } from '../database/schema';
import { eq, and, inArray, isNull, lt, notExists, type SQL } from 'drizzle-orm';
import { idRanges } from '#shared/handlers/id-ranges';
import { poolBatches, projectPoolBatches } from '#shared/handlers/trace-pool-batches';
import { getStorage } from '../storage';
import type { File } from '../database/schema';
import { forEachLimited } from './storage-helpers';
import { traceManifestPath } from './trace-manifest';
import { reclaimTracePoolUnlessIngesting } from './trace-pool-guard';

/** True when a storage path points directly at a project root (`project-<id>`). */
function isProjectRoot(path: string): boolean {
  return /^project-\d+\/?$/.test(path) || path === '' || path === '.' || path === '/';
}

/**
 * Delete a single file's own storage.
 *
 * - Reports: delete the whole report directory when the report has its own
 *   subdirectory; delete just the file when it is stored directly under the
 *   project root (a single-file report, e.g. a blob `.zip`), because deleting
 *   the project root would wipe every other run's storage.
 * - Deduplicated trace blobs (`blobId` set): NOT touched here. A blob is shared
 *   across runs and cases, so its storage can only be freed once no surviving
 *   `files` row references it — {@link gcTraceBlobs} does that after the rows are
 *   deleted. Deleting it here, before the rows are gone, either leaks the blob
 *   (when several deleted rows share it) or removes one another run still needs.
 * - Other files: single-file deletion.
 *
 * Does NOT delete the database row — the caller manages that. Storage errors
 * are logged rather than thrown, so one unreachable object cannot abort the
 * deletion of the rest, but they are never silent.
 */
export async function deleteFileRow(file: File): Promise<void> {
  const storage = getStorage();

  try {
    if (file.type === 'report') {
      // Reports are stored either in their own directory
      //   project-1/run-…-html-report/index.html
      // or as a single file directly under the project
      //   project-1/run-…-report.zip
      // Deleting the parent directory is right for the first shape but would
      // wipe the entire project for the second, so fall back to a single-file
      // delete whenever the parent is the project root.
      const dirPath = posix.dirname(file.path);
      if (isProjectRoot(dirPath)) {
        await storage.deleteFile(file.path);
      } else {
        await storage.deleteDirectory(dirPath);
      }
    } else if (file.blobId) {
      // Deduplicated trace blob — deferred to gcTraceBlobs (see above).
      return;
    } else {
      // Non-deduped file — single file deletion.
      await storage.deleteFile(file.path);
    }
  } catch (error) {
    console.warn(`[delete-run] Failed to remove storage for file #${file.id} (${file.path}):`, error);
  }
}

type Db = Awaited<ReturnType<typeof getDatabase>>;

/** How many pool files are deleted at once. */
const DELETE_CONCURRENCY = 8;

/** Whether the project has a trace blob, among those `where` names. */
async function hasTraceBlob(db: Db, projectId: number, where?: SQL): Promise<boolean> {
  const rows = await db
    .select({ id: traceBlobs.id })
    .from(traceBlobs)
    .where(and(eq(traceBlobs.projectId, projectId), where))
    .limit(1);
  return rows.length > 0;
}

/** Whether no trace blob references the pool resource of the outer query's row. */
const unlinkedResource = (db: Db) =>
  notExists(
    db
      .select({ id: traceBlobResources.id })
      .from(traceBlobResources)
      .where(eq(traceBlobResources.resourceId, traceResources.id)),
  );

/**
 * Reference-count and free deduplicated trace blobs and their individual shared
 * resources after the referencing `files` rows have been deleted.
 *
 * Runs AFTER the rows are gone so the count reflects only survivors: a blob is
 * removed exactly when nothing else points at it, whether several rows in one
 * delete batch shared it or it was the last reference across runs.
 *
 * Resources are reclaimed per blob via the `trace_blob_resources` join table: a
 * resource goes as soon as no surviving blob references it, so deleting *some*
 * runs frees the resources unique to them. The join table is only trusted for a
 * project whose blobs are ALL indexed (`resources_indexed`); until backfill
 * catches up, such a project keeps the safe whole-project rule — resources go
 * only when its last blob does. A project with no blobs left always has its pool
 * removed wholesale.
 *
 * Storage errors are logged, never thrown, so one unreachable object cannot
 * abort the rest of a deletion.
 */
export async function gcTraceBlobs(db: Db, blobIds: Array<number | null | undefined>): Promise<void> {
  const ids = [...new Set(blobIds.filter((id): id is number => typeof id === 'number'))];
  if (ids.length === 0) return;
  const { candidatesByProject } = await deleteUnreferencedBlobs(db, ids);

  for (const [projectId, candidates] of candidatesByProject) await reclaimPoolResources(db, projectId, candidates);
}

/**
 * Delete those of `ids` that no `files` row references: the row (its resource
 * links go with it), then its storage. The row is deleted only while no `files`
 * row references it, in the same statement, so a blob an upload links meanwhile
 * stays. Returns how many went, and the resources each linked, by project: the
 * candidates for {@link reclaimPoolResources}.
 */
async function deleteUnreferencedBlobs(
  db: Db,
  ids: number[],
): Promise<{ deleted: number; candidatesByProject: Map<number, Set<number>> }> {
  const storage = getStorage();
  const candidatesByProject = new Map<number, Set<number>>();
  let deleted = 0;

  for (const blobId of ids) {
    const links = await db
      .select({ resourceId: traceBlobResources.resourceId })
      .from(traceBlobResources)
      .where(eq(traceBlobResources.blobId, blobId));
    const [blob] = await db
      .delete(traceBlobs)
      .where(
        and(
          eq(traceBlobs.id, blobId),
          notExists(db.select({ id: files.id }).from(files).where(eq(files.blobId, traceBlobs.id))),
        ),
      )
      .returning({ projectId: traceBlobs.projectId, path: traceBlobs.path });
    if (!blob) continue; // a surviving row still needs it
    deleted++;

    const candidates = candidatesByProject.get(blob.projectId) ?? new Set<number>();
    for (const l of links) candidates.add(l.resourceId);
    candidatesByProject.set(blob.projectId, candidates);

    try {
      await storage.deleteFile(blob.path);
      await storage.deleteFile(traceManifestPath(blob.path));
    } catch (error) {
      console.warn(`[delete-run] Failed to remove trace blob storage (${blob.path}):`, error);
    }
  }
  return { deleted, candidatesByProject };
}

/**
 * Free those of `candidates`, pool resources of `projectId`, that no surviving
 * blob references, or the whole pool once the project has no blob left. Each
 * batch is checked and freed in a hold of the project's pool guard of its own,
 * so a trace that arrives meanwhile waits for one batch; call it outside the
 * guard. A batch is skipped while a trace of the project is being ingested, and
 * the nightly {@link reclaimOrphanTraceResources} frees what is still
 * unreferenced then. Returns how many resources it freed.
 */
async function reclaimPoolResources(db: Db, projectId: number, candidates: Iterable<number>): Promise<number> {
  const lastBlobGone = !(await hasTraceBlob(db, projectId));
  const batches = lastBlobGone ? projectPoolBatches(db, projectId) : poolBatches([...candidates]);
  let freed = 0;
  for await (const ids of batches) {
    await reclaimTracePoolUnlessIngesting(projectId, async () => {
      // Only trust the join table once every blob in the project is indexed.
      if (await hasTraceBlob(db, projectId, eq(traceBlobs.resourcesIndexed, false))) return;
      freed += await freeUnlinkedResources(db, ids);
    });
  }
  if (lastBlobGone) await reclaimTracePoolUnlessIngesting(projectId, () => removeEmptyPoolFolders(db, projectId));
  return freed;
}

/**
 * Delete those of `ids`, pool resources, that no blob references: the rows,
 * then their files. A delete that stops half way leaves a file no row names,
 * which the next trace that holds it writes again; a row without its file would
 * make every later trace lose that resource. Returns how many went.
 */
async function freeUnlinkedResources(db: Db, ids: number[]): Promise<number> {
  const storage = getStorage();
  const freed = await db
    .delete(traceResources)
    .where(and(inArray(traceResources.id, ids), unlinkedResource(db)))
    .returning({ path: traceResources.path });
  await forEachLimited(freed, DELETE_CONCURRENCY, async ({ path }) => {
    try {
      await storage.deleteFile(path);
    } catch (error) {
      console.warn(`[delete-run] Failed to remove trace resource (${path}):`, error);
    }
  });
  return freed.length;
}

/** Remove the blob and pool folders of a project that has neither a blob nor a resource, with any file left in them. */
async function removeEmptyPoolFolders(db: Db, projectId: number): Promise<void> {
  const resources = await db
    .select({ id: traceResources.id })
    .from(traceResources)
    .where(eq(traceResources.projectId, projectId))
    .limit(1);
  if (resources.length > 0 || (await hasTraceBlob(db, projectId))) return;
  const storage = getStorage();
  for (const folder of ['trace-resources', 'blobs']) {
    try {
      await storage.deleteDirectory(`project-${projectId}/${folder}`);
    } catch (error) {
      console.warn(`[delete-run] Failed to remove project-${projectId}/${folder}:`, error);
    }
  }
}

/**
 * How long a trace blob may stay unreferenced before the nightly sweep deletes
 * it. An upload links each blob it stores within its own request.
 */
export const ORPHAN_TRACE_BLOB_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Nightly mop-up: delete the trace blobs no `files` row references, stored more
 * than {@link ORPHAN_TRACE_BLOB_GRACE_MS} ago (the traces of executions an
 * import left out, or of an upload that failed before linking them), with the
 * pool resources only they used. A project with a trace being ingested is left
 * for the next sweep. Returns how many blobs it deleted.
 */
export async function reclaimOrphanTraceBlobs(db: Db, now = Date.now()): Promise<number> {
  const storedBefore = new Date(now - ORPHAN_TRACE_BLOB_GRACE_MS);
  const orphansOf = (projectId?: number) =>
    db
      .select({ id: traceBlobs.id, projectId: traceBlobs.projectId })
      .from(traceBlobs)
      .leftJoin(files, eq(files.blobId, traceBlobs.id))
      .where(
        and(
          isNull(files.id),
          lt(traceBlobs.createdAt, storedBefore),
          projectId === undefined ? undefined : eq(traceBlobs.projectId, projectId),
        ),
      );
  const projectIds = new Set((await orphansOf()).map((r) => r.projectId));

  let removed = 0;
  for (const projectId of projectIds) {
    const removedBefore = removed;
    const candidates = new Set<number>();
    await reclaimTracePoolUnlessIngesting(projectId, async () => {
      const ids = (await orphansOf(projectId)).map((r) => r.id);
      const { deleted, candidatesByProject } = await deleteUnreferencedBlobs(db, ids);
      removed += deleted;
      for (const id of candidatesByProject.get(projectId) ?? []) candidates.add(id);
    });
    if (removed > removedBefore) await reclaimPoolResources(db, projectId, candidates);
  }
  return removed;
}

/**
 * Nightly mop-up: remove shared resources nothing references any more. Catches
 * stragglers a per-delete pass could not — resources orphaned before
 * refcounting existed, left by a blob whose links were only just backfilled, or
 * skipped while a trace was being ingested. Same safety gate as
 * {@link gcTraceBlobs}: a resource is only removed when its project is fully
 * indexed, so a not-yet-backfilled blob can never lose a resource it still
 * needs. It looks for them one range of the pool at a time, never the whole
 * pool in one statement. Returns how many resources it freed.
 */
export async function reclaimOrphanTraceResources(db: Db): Promise<number> {
  let removed = 0;
  for await (const range of idRanges(db, traceResources)) {
    const orphans = await db
      .select({ id: traceResources.id, projectId: traceResources.projectId })
      .from(traceResources)
      .where(and(range, unlinkedResource(db)));
    const byProject = new Map<number, number[]>();
    for (const { id, projectId } of orphans) {
      const ids = byProject.get(projectId);
      if (ids) ids.push(id);
      else byProject.set(projectId, [id]);
    }
    for (const [projectId, ids] of byProject) removed += await reclaimPoolResources(db, projectId, ids);
  }
  return removed;
}

/**
 * Remove a run's own storage directory (`project-{projectId}/run-{runId}/`),
 * which holds every run-scoped object: non-deduped traces, screenshots,
 * videos, attachments and visual diffs. A trailing separator keeps the sweep
 * exact, so removing run 1 never touches run 10. Shared, deduplicated objects
 * (`project-{id}/blobs/`, `project-{id}/trace-resources/`) live outside this
 * directory and are reference-counted by {@link gcTraceBlobs}, so they are left
 * untouched here.
 *
 * This is a backstop for run deletion: it removes files orphaned by an earlier
 * failed deletion, so a run never leaves bytes behind even when a `files` row
 * is missing.
 */
export async function deleteRunStorageDir(projectId: number, runId: number): Promise<void> {
  const storage = getStorage();
  try {
    await storage.deleteDirectory(`project-${projectId}/run-${runId}`);
  } catch (error) {
    console.warn(`[delete-run] Failed to sweep run directory project-${projectId}/run-${runId}:`, error);
  }
}
