import { eq, inArray, isNotNull, sql, type Column } from 'drizzle-orm';
import { files, traceBlobs, traceResourceDays, testRuns, projects } from '../../server/database/schema';
import { classifyEvidenceFile } from '../file-classify';
import { utcDaySql } from '../utils/utc-day-sql';
import type { DrizzleDB } from './db';
import { idRanges, letOthersRun } from './id-ranges';
import type {
  StorageAnalysisData,
  StorageKind,
  StorageKindUsage,
  StorageProjectUsage,
  StorageTimeBucket,
} from '../../types/api';

const DAY_MS = 24 * 60 * 60 * 1000;
const TARGET_BUCKETS = 30;

/** How many kept runs' files one statement adds up. */
const KEPT_RUNS_PER_QUERY = 200;

/** Stable display order for the evidence families. */
const KIND_ORDER: StorageKind[] = ['trace', 'screenshot', 'video', 'report', 'attachment', 'visual-diff'];

/** The storage family a files row belongs to (reports and visual diffs by type; the rest via the shared classifier). */
function storageKindOf(row: { type: string; subtype: string | null; label: string | null; path: string }): StorageKind {
  if (row.type === 'report') return 'report';
  if (row.type === 'visual-diff') return 'visual-diff';
  if (row.type === 'trace') return 'trace';
  return classifyEvidenceFile(row);
}

/** The bytes a files row stores itself: none for a trace blob's, whose bytes the blob counts. */
const OWN_BYTES = sql`CASE WHEN ${files.blobId} IS NULL THEN coalesce(${files.size}, 0) ELSE 0 END`;

/** The value of `column` where the classifier reads it, an attachment without a content type, else null. */
const whenGuessed = (column: Column) =>
  sql<
    string | null
  >`CASE WHEN ${files.type} = 'attachment' AND coalesce(${files.label}, '') = '' THEN ${column} ELSE NULL END`;

/**
 * Compute the storage breakdown by evidence family, by project and over time.
 *
 * Physical footprint is counted honestly: a deduplicated trace is stored once
 * in `trace_blobs` (with its shared `trace_resources`), so the many `files`
 * rows that reference a blob contribute to the file *count* but their bytes
 * come from the blob, never from each per-case row. A blob counts what its own
 * files occupy (`stored_size`: the slim ZIP and its manifest), not the size of
 * the trace as uploaded, whose pooled parts the `trace_resources` rows already
 * count; a blob not yet measured by the startup backfill falls back to that
 * uploaded size.
 *
 * Admin-only and computed on demand. The pool's rows number in the millions, so
 * they are never read here: their bytes come from `trace_resource_days`, which
 * the database's triggers keep. The files and the blobs are added up by the
 * database, one range of ids at a time, and each group of files goes through
 * the canonical classifier, so no evidence kind is derived in SQL.
 */
export async function getStorageAnalysis(db: DrizzleDB): Promise<StorageAnalysisData> {
  const kindBytes = new Map<StorageKind, number>();
  const kindFiles = new Map<StorageKind, number>();
  const projectBytes = new Map<number, number>();
  const projectFiles = new Map<number, number>();
  const dayBytes = new Map<number, number>();
  let totalBytes = 0;
  let totalFiles = 0;

  const count = (kind: StorageKind, projectId: number | null, day: unknown, bytes: number, fileCount: number) => {
    totalBytes += bytes;
    totalFiles += fileCount;
    kindBytes.set(kind, (kindBytes.get(kind) ?? 0) + bytes);
    kindFiles.set(kind, (kindFiles.get(kind) ?? 0) + fileCount);
    if (projectId != null) {
      projectBytes.set(projectId, (projectBytes.get(projectId) ?? 0) + bytes);
      projectFiles.set(projectId, (projectFiles.get(projectId) ?? 0) + fileCount);
    }
    if (bytes > 0) dayBytes.set(Number(day), (dayBytes.get(Number(day)) ?? 0) + bytes);
  };

  for await (const range of idRanges(db, files)) {
    const groups = await db
      .select({
        // `files` carries no project id: the run a file belongs to does.
        projectId: testRuns.projectId,
        day: utcDaySql(files.createdAt),
        type: files.type,
        label: files.label,
        subtype: whenGuessed(files.subtype),
        path: whenGuessed(files.path),
        bytes: sql<number>`sum(${OWN_BYTES})`,
        files: sql<number>`count(*)`,
      })
      .from(files)
      .leftJoin(testRuns, eq(testRuns.id, files.testRunId))
      .where(range)
      .groupBy(sql`1`, sql`2`, sql`3`, sql`4`, sql`5`, sql`6`);
    for (const group of groups) {
      const kind = storageKindOf({ ...group, path: group.path ?? '' });
      count(kind, group.projectId, group.day, Number(group.bytes), Number(group.files));
    }
  }
  for await (const range of idRanges(db, traceBlobs)) {
    const groups = await db
      .select({
        projectId: traceBlobs.projectId,
        day: utcDaySql(traceBlobs.createdAt),
        bytes: sql<number>`sum(coalesce(${traceBlobs.storedSize}, ${traceBlobs.size}))`,
      })
      .from(traceBlobs)
      .where(range)
      .groupBy(sql`1`, sql`2`);
    for (const group of groups) count('trace', group.projectId, group.day, Number(group.bytes), 0);
  }
  for (const pooled of await db.select().from(traceResourceDays)) {
    count('trace', pooled.projectId, pooled.day, pooled.bytes, 0);
  }

  const keptRuns = await db.select({ id: testRuns.id }).from(testRuns).where(isNotNull(testRuns.keptAt));
  const kept = { runs: keptRuns.length, files: 0, bytes: 0 };
  for (let i = 0; i < keptRuns.length; i += KEPT_RUNS_PER_QUERY) {
    if (i > 0) await letOthersRun();
    const runIds = keptRuns.slice(i, i + KEPT_RUNS_PER_QUERY).map((run) => run.id);
    const [own] = await db
      .select({ files: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(${OWN_BYTES}), 0)` })
      .from(files)
      .where(inArray(files.testRunId, runIds));
    kept.files += Number(own?.files ?? 0);
    kept.bytes += Number(own?.bytes ?? 0);
  }
  const projectRows = await db.select({ id: projects.id, name: projects.name, label: projects.label }).from(projects);

  const byKind: StorageKindUsage[] = KIND_ORDER.map((kind) => ({
    kind,
    bytes: kindBytes.get(kind) ?? 0,
    files: kindFiles.get(kind) ?? 0,
  }))
    .filter((k) => k.bytes > 0 || k.files > 0)
    .sort((a, b) => b.bytes - a.bytes);

  const projectMeta = new Map<number, { name: string; label: string | null }>();
  for (const p of projectRows) projectMeta.set(p.id, { name: p.name, label: p.label });
  const byProject: StorageProjectUsage[] = [...projectBytes.keys()]
    .map((projectId) => ({
      projectId,
      name: projectMeta.get(projectId)?.name ?? `Project ${projectId}`,
      label: projectMeta.get(projectId)?.label ?? null,
      bytes: projectBytes.get(projectId) ?? 0,
      files: projectFiles.get(projectId) ?? 0,
    }))
    .filter((p) => p.bytes > 0 || p.files > 0)
    .sort((a, b) => b.bytes - a.bytes);

  const { overTime, bucketDays } = buildTimeSeries(dayBytes);

  return {
    totalBytes,
    totalFiles,
    projectCount: byProject.length,
    byKind,
    byProject,
    overTime,
    bucketDays,
    kept,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * Bucket the bytes stored each UTC day across the real span of the retained
 * data (first to last day), aiming for ~`TARGET_BUCKETS` buckets of whole days: a
 * month of 31 days shows each of them. The cumulative series ends at the
 * current total footprint.
 */
function buildTimeSeries(bytesByDay: Map<number, number>): { overTime: StorageTimeBucket[]; bucketDays: number } {
  let first = Infinity;
  let last = -Infinity;
  for (const day of bytesByDay.keys()) {
    first = Math.min(first, day);
    last = Math.max(last, day);
  }
  if (!Number.isFinite(first)) return { overTime: [], bucketDays: 1 };

  const bucketDays = Math.max(1, Math.ceil((last - first) / TARGET_BUCKETS));
  const bytesByBucket = new Array<number>(Math.floor((last - first) / bucketDays) + 1).fill(0);
  for (const [day, bytes] of bytesByDay) bytesByBucket[Math.floor((day - first) / bucketDays)]! += bytes;

  let cumulativeBytes = 0;
  const overTime = bytesByBucket.map((bytes, index) => {
    cumulativeBytes += bytes;
    return {
      date: new Date((first + index * bucketDays) * DAY_MS).toISOString().slice(0, 10),
      bytes,
      cumulativeBytes,
    };
  });
  return { overTime, bucketDays };
}
