import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { DbClient } from '../database';
import { files, testRuns, traceBlobResources, traceBlobs, traceResources } from '../database/schema';
import { isVisibleRun, type RunVisibilityFields } from '#shared/run-eligibility';
import { resolveRunProjectId } from './project-access';

/** Either slash separates two segments of a stored path. */
const SEPARATOR = /[\\/]/;

/** A segment lower-cased without its trailing dots and spaces, which a case-insensitive or Windows filesystem ignores. */
const resolvedSegment = (segment: string) => segment.replace(/[. ]+$/, '').toLowerCase();

/** A stored path's segments as storage resolves them (`resolvedSegment`), the empty and `.` ones dropped. */
export function storedPathSegments(path: string): string[] {
  return path
    .split(SEPARATOR)
    .map(resolvedSegment)
    .filter((segment) => segment !== '');
}

/** Whether `viewerId` sees one of `runs`; a file no run names is read only when `unnamed` is. */
function seesAny(runs: RunVisibilityFields[], viewerId: number | null, unnamed = true): boolean {
  return runs.length === 0 ? unnamed : runs.some((run) => isVisibleRun(run, viewerId));
}

const RUN_FIELDS = { origin: testRuns.origin, requesterId: testRuns.requesterId };

/**
 * The names the row of a path's segment `resolved` may hold: the segment as the path spells it, and in lower case. Both
 * are looked up as they are, so the index answers; a file whose stored name holds a capital letter is read under that
 * exact name alone.
 */
function storedNames(path: string, resolved: string): string[] {
  const spelled = path.split(SEPARATOR).filter((segment) => resolvedSegment(segment) === resolved);
  return [...new Set([...spelled, resolved])];
}

/**
 * Whether `viewerId` may read a file stored under project `projectId`'s folder, as far as private runs go: a run's
 * own folder (`run-<id>/`) and the files a run's records name (a report's folder, a trace blob, a pooled trace
 * resource) are read only by those who see one of the runs that hold them. A trace blob or resource no run's file
 * names yet is read by nobody.
 */
export async function storedFileVisible(
  db: DbClient,
  projectId: number,
  path: string,
  viewerId: number | null,
): Promise<boolean> {
  const [, folder, ...inFolder] = storedPathSegments(path);
  if (!folder) return true;
  // A folder named with `~` or `:` (a short 8.3 name, an NTFS stream) is read by nobody.
  if (/[~:]/.test(folder)) return false;
  const runFolder = folder.match(/^run-(\d+)$/);
  if (runFolder) return (await resolveRunProjectId(db, Number(runFolder[1]), viewerId)) === projectId;
  if (folder === 'blobs') {
    const [name] = inFolder;
    if (!name?.split('.')[0]) return true;
    const runs = await db
      .select(RUN_FIELDS)
      .from(traceBlobs)
      .innerJoin(files, eq(files.blobId, traceBlobs.id))
      .innerJoin(testRuns, eq(testRuns.id, files.testRunId))
      .where(
        and(
          eq(traceBlobs.projectId, projectId),
          inArray(
            traceBlobs.hash,
            storedNames(path, name).map((stored) => stored.split('.')[0]!),
          ),
        ),
      );
    return seesAny(runs, viewerId, false);
  }
  if (folder === 'trace-resources') {
    // A pool file is directly in the folder, or in the subfolder of its hash (`tracePoolPath`): its name comes last.
    const name = inFolder.at(-1);
    if (!name) return true;
    const runs = await db
      .select(RUN_FIELDS)
      .from(traceResources)
      .innerJoin(traceBlobResources, eq(traceBlobResources.resourceId, traceResources.id))
      .innerJoin(files, eq(files.blobId, traceBlobResources.blobId))
      .innerJoin(testRuns, eq(testRuns.id, files.testRunId))
      .where(and(eq(traceResources.projectId, projectId), inArray(traceResources.name, storedNames(path, name))));
    return seesAny(runs, viewerId, false);
  }
  // A report file, or a file of an extracted report, whose `files` row names its entry file inside the folder.
  const reportPath = `project-${projectId}/${folder}`;
  const storedPath = sql`lower(${files.path})`;
  const runs = await db
    .select(RUN_FIELDS)
    .from(files)
    .innerJoin(testRuns, eq(testRuns.id, files.testRunId))
    .where(
      and(
        eq(testRuns.projectId, projectId),
        or(
          eq(storedPath, reportPath),
          eq(sql`substr(${storedPath}, 1, ${sql.raw(String(reportPath.length + 1))})`, `${reportPath}/`),
        ),
      ),
    );
  return seesAny(runs, viewerId);
}
