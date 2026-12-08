import { and, count, eq, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { heldOperatorLimits, retentionDaysSetting } from '#shared/operator-limits';
import { REPORT_READY_EVENT } from '#shared/notification-events';
import { getDialect } from '../database';
import type { DbClient } from '../database';
import {
  analyticsDashboards,
  assistantConversations,
  assistantMessages,
  assistantUsage,
  casePayloads,
  coverageExecutable,
  coverageFragments,
  coverageReports,
  entityLinks,
  failureClusters,
  failureDiagnoses,
  failureDiagnosisVersions,
  files,
  handbackOutcomes,
  healActions,
  integrationActions,
  locatorSnapshots,
  networkRequests,
  notificationDeliveries,
  projectTestManagement,
  reportSnapshots,
  runCoverage,
  runLocatorBreaks,
  shareLinks,
  subscriptions,
  testManagementCases,
  testManagementCatalogReads,
  testRuns,
  testRunsCases,
} from '../database/schema';
import { deleteFileRow, deleteRunStorageDir, gcTraceBlobs } from './delete-run-files';
import { deleteGraphRowsForRuns } from './graph-ingest';
import { runEventBus } from './run-events';
import { unreferencedFileVersions, unreferencedFragments } from './coverage';
import { recomputeClusterOccurrences } from '#shared/handlers/failure-cluster-ops';
import { archiveRunsIntoRollups, recomputeRollupCells } from '#shared/handlers/analytics/rollups';
import { dayKey } from '#shared/handlers/analytics/common';
import type { DrizzleDB } from '#shared/handlers/db';
import { deleteDashboardRows } from '#shared/handlers/dashboards';
import { dropProjectTestFilters } from '#shared/handlers/analytics/test-filter-memo';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Max ids per IN (...) list — stays well under SQLite's bound-variable limit. */
const ID_BATCH_SIZE = 500;

function* batches<T>(items: T[], size = ID_BATCH_SIZE): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) {
    yield items.slice(i, i + size);
  }
}

/**
 * Runs deleted per slice: each slice reads, deletes and recomputes its own runs (one transaction archives,
 * deletes and recomputes them), so the rollups are exact at every commit, a first purge of years of history
 * never holds SQLite's write lock (or a long PostgreSQL transaction) for the whole aggregation while runs keep
 * arriving, and the executions held in memory at once are one slice's.
 */
const PURGE_SLICE_RUNS = 100;

export interface DeleteRunsResult {
  deletedRuns: number;
  deletedCases: number;
}

/**
 * Delete a set of test runs by id, including their stored files, their
 * deduplicated trace blobs (once nothing else references them) and every
 * dependent row. The single deletion path shared by the per-run delete endpoint
 * and the age-based sweep, so both behave identically.
 *
 * Child rows are deleted explicitly, in FK order, rather than relying on
 * ON DELETE actions: SQLite foreign-key enforcement is a per-connection
 * pragma that not every client opening the file sets, and file/blob cleanup
 * needs the rows before they disappear. The result is identical on both
 * dialects.
 *
 * Trace-blob storage is freed by {@link gcTraceBlobs} AFTER the `files` rows are
 * gone, so a blob shared by several deleted rows (or by another run) is counted
 * correctly.
 *
 * The daily rollups follow in the transaction that deletes the run rows: the
 * retained rows of the touched days are recomputed from the runs that stay.
 * With `archiveRollups` (age-based deletion) the deleted runs' numbers are
 * first added to their cells' archived rows, so the day keeps them; without it
 * (deleting a run by hand) the run's numbers leave the day.
 */
export async function deleteRunsByIds(
  db: DbClient,
  runIds: number[],
  options: { archiveRollups?: boolean; sliceRuns?: number } = {},
): Promise<DeleteRunsResult> {
  if (runIds.length === 0) return { deletedRuns: 0, deletedCases: 0 };

  const runs: DoomedRun[] = [];
  for (const batch of batches(runIds)) {
    runs.push(
      ...(await db
        .select({ id: testRuns.id, projectId: testRuns.projectId, startTime: testRuns.startTime })
        .from(testRuns)
        .where(inArray(testRuns.id, batch))),
    );
  }
  if (runs.length === 0) return { deletedRuns: 0, deletedCases: 0 };

  // A project's day in as few slices as possible, so each day is recomputed about once.
  const ordered = [...runs].sort(
    (a, b) => a.projectId - b.projectId || new Date(a.startTime).getTime() - new Date(b.startTime).getTime(),
  );
  const affectedClusterIds = new Set<number>();
  let deletedCases = 0;
  for (const slice of batches(ordered, options.sliceRuns ?? PURGE_SLICE_RUNS)) {
    deletedCases += await deleteRunSlice(db, slice, options, affectedClusterIds);
  }

  for (const clusterId of affectedClusterIds) {
    await recomputeClusterOccurrences(db, clusterId);
  }
  for (const projectId of new Set(runs.map((run) => run.projectId))) dropProjectTestFilters(projectId);
  // A run deleted while it runs leaves nothing in the event bus: its lanes, its running cases, its steps.
  for (const run of runs) runEventBus.cleanup(run.id);

  return { deletedRuns: runs.length, deletedCases };
}

interface DoomedRun {
  id: number;
  projectId: number;
  startTime: Date;
}

/**
 * Delete one slice of {@link deleteRunsByIds}: the runs' files, blobs, storage
 * directories and dependent rows, then the runs and their executions in one
 * transaction with their days' rollups, then their graph rows and the payloads
 * nothing references any more. Adds the clusters the executions belonged to to
 * `affectedClusterIds`, recomputed once every slice is gone. Returns how many
 * executions went.
 */
async function deleteRunSlice(
  db: DbClient,
  runs: DoomedRun[],
  options: { archiveRollups?: boolean },
  affectedClusterIds: Set<number>,
): Promise<number> {
  const presentRunIds = runs.map((r) => r.id);

  const runsCases: { id: number; failureClusterId: number | null }[] = [];
  for (const batch of batches(presentRunIds)) {
    runsCases.push(
      ...(await db
        .select({ id: testRunsCases.id, failureClusterId: testRunsCases.failureClusterId })
        .from(testRunsCases)
        .where(inArray(testRunsCases.testRunId, batch))),
    );
  }
  const caseIds = runsCases.map((c) => c.id);
  for (const c of runsCases) if (c.failureClusterId) affectedClusterIds.add(c.failureClusterId);

  // Content-addressed payloads referenced by the doomed rows — candidates for
  // GC once the rows are gone (other runs may still reference them).
  const candidatePayloadIds = new Set<number>();
  for (const batch of batches(caseIds)) {
    const refs = await db
      .select({
        aria: testRunsCases.ariaSnapshotPayloadId,
        ariaJson: testRunsCases.ariaSnapshotJsonPayloadId,
        source: testRunsCases.testSourcePayloadId,
        frames: testRunsCases.testSourceFramesPayloadId,
        inventory: testRunsCases.pageInventoryPayloadId,
        locatorPages: testRunsCases.locatorPagesPayloadId,
        codeReach: testRunsCases.codeReachPayloadId,
        coverage: testRunsCases.coveragePayloadId,
        stdout: testRunsCases.stdoutPayloadId,
        stderr: testRunsCases.stderrPayloadId,
      })
      .from(testRunsCases)
      .where(inArray(testRunsCases.id, batch));
    for (const ref of refs) {
      if (ref.aria != null) candidatePayloadIds.add(ref.aria);
      if (ref.ariaJson != null) candidatePayloadIds.add(ref.ariaJson);
      if (ref.source != null) candidatePayloadIds.add(ref.source);
      if (ref.frames != null) candidatePayloadIds.add(ref.frames);
      if (ref.inventory != null) candidatePayloadIds.add(ref.inventory);
      if (ref.locatorPages != null) candidatePayloadIds.add(ref.locatorPages);
      if (ref.codeReach != null) candidatePayloadIds.add(ref.codeReach);
      if (ref.coverage != null) candidatePayloadIds.add(ref.coverage);
      if (ref.stdout != null) candidatePayloadIds.add(ref.stdout);
      if (ref.stderr != null) candidatePayloadIds.add(ref.stderr);
    }
  }

  // Files: delete each row's own storage, delete the rows, then GC any trace
  // blob those rows were the last to reference. The blob ids are collected
  // before deletion but reference-counted after, so the count is honest.
  const candidateBlobIds: Array<number | null> = [];
  for (const batch of batches(caseIds)) {
    const caseFiles = await db.select().from(files).where(inArray(files.testRunsCaseId, batch));
    for (const file of caseFiles) {
      candidateBlobIds.push(file.blobId);
      await deleteFileRow(file);
    }
    await db.delete(files).where(inArray(files.testRunsCaseId, batch));
  }
  for (const batch of batches(presentRunIds)) {
    const runFiles = await db.select().from(files).where(inArray(files.testRunId, batch));
    for (const file of runFiles) {
      candidateBlobIds.push(file.blobId);
      await deleteFileRow(file);
    }
    await db.delete(files).where(inArray(files.testRunId, batch));
  }
  await gcTraceBlobs(db, candidateBlobIds);

  // Sweep each run's storage directory to remove any run-scoped object not
  // tracked in `files` (or orphaned by an earlier failed cleanup). Shared
  // deduplicated blobs and trace resources live outside these directories.
  for (const run of runs) {
    await deleteRunStorageDir(run.projectId, run.id);
  }

  // Dependent rows of the doomed cases/runs.
  for (const batch of batches(presentRunIds)) {
    await db.delete(networkRequests).where(inArray(networkRequests.testRunId, batch));
    await db.delete(entityLinks).where(inArray(entityLinks.testRunId, batch));
    await db.delete(runLocatorBreaks).where(inArray(runLocatorBreaks.runId, batch));
    await db.delete(runCoverage).where(inArray(runCoverage.runId, batch));
  }
  for (const batch of batches(caseIds)) {
    await db.delete(entityLinks).where(inArray(entityLinks.testRunsCaseId, batch));
  }

  // Execution-scoped diagnoses (and their version history) die with the case.
  const doomedDiagnosisIds: number[] = [];
  for (const batch of batches(caseIds)) {
    const rows = await db
      .select({ id: failureDiagnoses.id })
      .from(failureDiagnoses)
      .where(inArray(failureDiagnoses.testRunsCaseId, batch));
    doomedDiagnosisIds.push(...rows.map((r) => r.id));
  }
  for (const batch of batches(doomedDiagnosisIds)) {
    await db.delete(failureDiagnosisVersions).where(inArray(failureDiagnosisVersions.diagnosisId, batch));
  }
  for (const batch of batches(caseIds)) {
    await db.delete(failureDiagnosisVersions).where(inArray(failureDiagnosisVersions.testRunsCaseId, batch));
  }
  for (const batch of batches(doomedDiagnosisIds)) {
    await db.delete(failureDiagnoses).where(inArray(failureDiagnoses.id, batch));
  }

  // Locator snapshots survive their run; only the pointer is cleared.
  for (const batch of batches(presentRunIds)) {
    await db
      .update(locatorSnapshots)
      .set({ lastSeenRunId: null })
      .where(inArray(locatorSnapshots.lastSeenRunId, batch));
  }

  // Hand-back outcomes follow their own age cutoff (`pruneOutcomesOlderThan`); only the run pointer is cleared.
  for (const batch of batches(presentRunIds)) {
    await db.update(handbackOutcomes).set({ runId: null }).where(inArray(handbackOutcomes.runId, batch));
  }

  const touchedDays = runs.map((run) => ({ projectId: run.projectId, day: dayKey(run.startTime) }));
  await db.transaction(async (tx) => {
    const txDb = tx as unknown as DrizzleDB;
    if (options.archiveRollups) await archiveRunsIntoRollups(txDb, presentRunIds);
    for (const batch of batches(presentRunIds)) {
      await tx.delete(testRunsCases).where(inArray(testRunsCases.testRunId, batch));
    }
    for (const batch of batches(presentRunIds)) {
      await tx.delete(testRuns).where(inArray(testRuns.id, batch));
    }
    await recomputeRollupCells(txDb, touchedDays);
  });

  // Graph nodes/edges whose newest evidence was a deleted run, per project, so
  // the feature-graph tables never point at runs that no longer exist.
  const runIdsByProject = new Map<number, number[]>();
  for (const run of runs) {
    const list = runIdsByProject.get(run.projectId) ?? [];
    list.push(run.id);
    runIdsByProject.set(run.projectId, list);
  }
  for (const [projectId, ids] of runIdsByProject) {
    await deleteGraphRowsForRuns(db, projectId, ids);
  }

  // GC payloads no longer referenced by any surviving execution row.
  for (const batch of batches([...candidatePayloadIds])) {
    await db.delete(casePayloads).where(and(inArray(casePayloads.id, batch), payloadUnreferenced())!);
  }

  return caseIds.length;
}

/**
 * The days of runs the nightly sweep keeps at `now`, null or 0 keeping every run: the operator's
 * (`/api/operator/limits`), else `PIWI_RETENTION_DAYS`. While a retention the operator lowered waits its 14 days, the
 * days kept before it.
 */
export function retentionDays(now = new Date()): number | null {
  return retentionDaysSetting(heldOperatorLimits(), process.env, now).value;
}

/**
 * Newest runs per project that age-based pruning always leaves in place
 * (`PIWI_RETENTION_MIN_RUNS`); 0 means no floor.
 */
export function retentionMinRuns(): number {
  const n = Number(process.env.PIWI_RETENTION_MIN_RUNS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export interface AgedRunsResult extends DeleteRunsResult {
  /** Runs past the cutoff left in place because they are kept forever. */
  skippedKept: number;
  /** Runs past the cutoff left in place because they are among their project's newest. */
  skippedNewest: number;
}

/**
 * Predicate: the run is not among the newest `keep` runs of its project, by
 * start time. Ranked over every run of the project, kept or not.
 */
function notAmongNewest(keep: number): SQL {
  return sql`${testRuns.id} NOT IN (
    SELECT id FROM (
      SELECT ${sql.identifier('id')} AS id,
        row_number() OVER (
          PARTITION BY ${sql.identifier('project_id')}
          ORDER BY ${sql.identifier('start_time')} DESC, ${sql.identifier('id')} DESC
        ) AS rn
      FROM ${testRuns}
    ) ranked WHERE rn <= ${keep}
  )`;
}

/**
 * Delete the test runs older than the cutoff that nothing protects. A run is
 * protected when it is kept forever (`kept_at` set), or when it is among the
 * newest `keepNewestPerProject` runs of its project — so a project that stops
 * reporting keeps its last runs instead of emptying. Thin wrapper over
 * {@link deleteRunsByIds}, which owns the full deletion; age-based deletion is
 * archival, so the deleted runs' numbers move to the rollups' archived rows.
 */
export async function deleteRunsOlderThan(
  db: DbClient,
  olderThanDays: number,
  options: { keepNewestPerProject?: number } = {},
): Promise<AgedRunsResult> {
  const cutoffDate = new Date(Date.now() - olderThanDays * MS_PER_DAY);
  const keepNewest = Math.max(0, Math.floor(options.keepNewestPerProject ?? 0));
  const aged = lt(testRuns.startTime, cutoffDate);

  const conditions = [aged, isNull(testRuns.keptAt)];
  if (keepNewest > 0) conditions.push(notAmongNewest(keepNewest));
  const doomed = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(...conditions));

  const [agedTotal] = await db.select({ n: count() }).from(testRuns).where(aged);
  const [agedKept] = await db
    .select({ n: count() })
    .from(testRuns)
    .where(and(aged, isNotNull(testRuns.keptAt)));
  const skippedKept = Number(agedKept?.n ?? 0);
  const skippedNewest = Number(agedTotal?.n ?? 0) - skippedKept - doomed.length;

  const deleted = await deleteRunsByIds(
    db,
    doomed.map((r) => r.id),
    { archiveRollups: true },
  );
  return { ...deleted, skippedKept, skippedNewest };
}

/**
 * Predicate: no surviving `test_runs_cases` row references the payload
 * through any of its payload columns. One NOT EXISTS probe per column, so
 * each hits its partial index.
 */
function payloadUnreferenced(): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.ariaSnapshotPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.ariaSnapshotJsonPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.testSourcePayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.testSourceFramesPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.pageInventoryPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.locatorPagesPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.codeReachPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.coveragePayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.stdoutPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.stderrPayloadId} = ${casePayloads.id})
    AND NOT EXISTS (SELECT 1 FROM ${coverageReports} WHERE ${coverageReports.inventoryPayloadId} = ${casePayloads.id})`;
}

export interface OrphanSweepResult {
  networkRequests: number;
  entityLinks: number;
  diagnoses: number;
  diagnosisVersions: number;
  notificationDeliveries: number;
  casePayloads: number;
  coverageFragments: number;
  coverageFileVersions: number;
  shareLinks: number;
  dashboards: number;
}

async function countWhere(db: DbClient, table: SQLiteTable, where: SQL): Promise<number> {
  const rows = await db
    .select({ n: sql<number>`count(*)` })
    .from(table)
    .where(where);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Delete rows whose parent is already gone. Databases that ran deletes before
 * foreign-key enforcement was enabled (or before the delete paths removed
 * every child table) can hold such orphans; this sweep is idempotent and
 * set-based, so it is safe to run on every retention pass.
 */
export async function sweepOrphans(db: DbClient): Promise<OrphanSweepResult> {
  const orphanedNetworkRequests = sql`NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.id} = ${networkRequests.testRunsCaseId})`;
  const orphanedCaseLinks = sql`${entityLinks.testRunsCaseId} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.id} = ${entityLinks.testRunsCaseId})`;
  const orphanedRunLinks = sql`${entityLinks.testRunId} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${testRuns} WHERE ${testRuns.id} = ${entityLinks.testRunId})`;
  const orphanedDiagnoses = sql`${failureDiagnoses.testRunsCaseId} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.id} = ${failureDiagnoses.testRunsCaseId})`;
  const orphanedVersions = sql`NOT EXISTS (SELECT 1 FROM ${failureDiagnoses} WHERE ${failureDiagnoses.id} = ${failureDiagnosisVersions.diagnosisId})`;
  const orphanedDeliveries = sql`${notificationDeliveries.subscriptionId} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${subscriptions} WHERE ${subscriptions.id} = ${notificationDeliveries.subscriptionId})`;
  // Age gate: a payload is upserted moments before the rows that reference it,
  // so a concurrent sweep must not reap rows from an in-flight ingest batch.
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const orphanedPayloads = and(lt(casePayloads.createdAt, oneHourAgo), payloadUnreferenced())!;
  // Coverage fragments no test's coverage and no remaining execution can reference.
  const orphanedFragments = unreferencedFragments();
  // File versions no run coverage and no fragment names, counted after the fragments go.
  const orphanedFileVersions = unreferencedFileVersions();
  // `share_links.entity_id` is polymorphic over four tables and carries no FK,
  // so a link whose entity was pruned or deleted lingers until this sweep removes
  // it (a snapshot's and a dashboard's links go with them; this is the safety net).
  const orphanedShareLinks = sql`(${shareLinks.entityKind} = 'execution' AND NOT EXISTS (SELECT 1 FROM ${testRunsCases} WHERE ${testRunsCases.id} = ${shareLinks.entityId}))
    OR (${shareLinks.entityKind} = 'cluster' AND NOT EXISTS (SELECT 1 FROM ${failureClusters} WHERE ${failureClusters.id} = ${shareLinks.entityId}))
    OR (${shareLinks.entityKind} = 'report' AND NOT EXISTS (SELECT 1 FROM ${reportSnapshots} WHERE ${reportSnapshots.id} = ${shareLinks.entityId}))
    OR (${shareLinks.entityKind} = 'dashboard' AND NOT EXISTS (SELECT 1 FROM ${analyticsDashboards} WHERE ${analyticsDashboards.id} = ${shareLinks.entityId}))`;
  // A private dashboard whose owner was deleted has no one left who can open it; a shared one stays.
  const orphanedDashboards = and(eq(analyticsDashboards.visibility, 'private'), isNull(analyticsDashboards.ownerId))!;

  const result: OrphanSweepResult = {
    networkRequests: await countWhere(db, networkRequests, orphanedNetworkRequests),
    entityLinks:
      (await countWhere(db, entityLinks, orphanedCaseLinks)) + (await countWhere(db, entityLinks, orphanedRunLinks)),
    diagnoses: await countWhere(db, failureDiagnoses, orphanedDiagnoses),
    diagnosisVersions: await countWhere(db, failureDiagnosisVersions, orphanedVersions),
    notificationDeliveries: await countWhere(db, notificationDeliveries, orphanedDeliveries),
    casePayloads: await countWhere(db, casePayloads, orphanedPayloads),
    coverageFragments: await countWhere(db, coverageFragments, orphanedFragments),
    coverageFileVersions: 0,
    shareLinks: await countWhere(db, shareLinks, orphanedShareLinks),
    dashboards: await countWhere(db, analyticsDashboards, orphanedDashboards),
  };

  await db.delete(networkRequests).where(orphanedNetworkRequests);
  await db.delete(entityLinks).where(orphanedCaseLinks);
  await db.delete(entityLinks).where(orphanedRunLinks);
  // Diagnoses first: their version rows then match the orphaned-versions
  // predicate below (and cascade directly where FK enforcement is active).
  await db.delete(failureDiagnoses).where(orphanedDiagnoses);
  await db.delete(failureDiagnosisVersions).where(orphanedVersions);
  await db.delete(notificationDeliveries).where(orphanedDeliveries);
  await db.delete(casePayloads).where(orphanedPayloads);
  await db.delete(coverageFragments).where(orphanedFragments);
  result.coverageFileVersions = await countWhere(db, coverageExecutable, orphanedFileVersions);
  await db.delete(coverageExecutable).where(orphanedFileVersions);
  await db.delete(shareLinks).where(orphanedShareLinks);
  if (result.dashboards > 0) await deleteDashboardRows(db as unknown as DrizzleDB, orphanedDashboards);

  return result;
}

/**
 * Delete outbox rows that finished dispatching (sent/failed/skipped) before
 * the cutoff. Pending rows are never touched. The outbox is otherwise
 * append-only — without pruning it grows one row per event × channel forever.
 * A quality report's rows say how its snapshot was delivered: they follow the
 * snapshots' retention (`pruneReportSnapshots`).
 */
export async function pruneNotificationDeliveries(db: DbClient, olderThanDays: number): Promise<number> {
  const cutoffDate = new Date(Date.now() - olderThanDays * MS_PER_DAY);
  // Typed operators bind the Date correctly for each dialect (ms integer on
  // SQLite, timestamp on PostgreSQL).
  const settled = and(
    inArray(notificationDeliveries.status, ['sent', 'failed', 'skipped']),
    lt(notificationDeliveries.createdAt, cutoffDate),
    ne(notificationDeliveries.event, REPORT_READY_EVENT),
  )!;
  const pruned = await countWhere(db, notificationDeliveries, settled);
  if (pruned > 0) await db.delete(notificationDeliveries).where(settled);
  return pruned;
}

/** Days a report snapshot is kept when `PIWI_RETENTION_REPORT_DAYS` is unset. */
export const DEFAULT_REPORT_RETENTION_DAYS = 365;

/**
 * Delete report snapshots generated before the cutoff. A snapshot is a frozen
 * quality report of a few tens of kilobytes; its schedule stays.
 */
export async function pruneReportSnapshots(db: DbClient, olderThanDays: number): Promise<number> {
  const old = lt(reportSnapshots.generatedAt, new Date(Date.now() - olderThanDays * MS_PER_DAY));
  const pruned = await countWhere(db, reportSnapshots, old);
  if (pruned > 0) {
    // A report link has no FK to its snapshot: it goes with it.
    await db
      .delete(shareLinks)
      .where(
        and(
          eq(shareLinks.entityKind, 'report'),
          inArray(shareLinks.entityId, db.select({ id: reportSnapshots.id }).from(reportSnapshots).where(old)),
        ),
      );
    await db.delete(reportSnapshots).where(old);
  }
  // A report's delivery rows are written when its snapshot is: they go at the same age.
  await db
    .delete(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.event, REPORT_READY_EVENT),
        inArray(notificationDeliveries.status, ['sent', 'failed', 'skipped']),
        lt(notificationDeliveries.createdAt, new Date(Date.now() - olderThanDays * MS_PER_DAY)),
      ),
    );
  return pruned;
}

/** Days an assistant conversation is kept after its last message when `PIWI_ASSISTANT_RETENTION_DAYS` is unset. */
export const DEFAULT_ASSISTANT_RETENTION_DAYS = 90;

/**
 * Delete the assistant conversations whose last message is older than the
 * cutoff, with their messages, and the usage rows older than it. Returns the
 * number of conversations deleted.
 */
export async function pruneAssistantConversations(db: DbClient, olderThanDays: number): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanDays * MS_PER_DAY);
  const old = lt(assistantConversations.updatedAt, cutoff);
  const pruned = await countWhere(db, assistantConversations, old);
  if (pruned > 0) {
    await db
      .delete(assistantMessages)
      .where(
        inArray(
          assistantMessages.conversationId,
          db.select({ id: assistantConversations.id }).from(assistantConversations).where(old),
        ),
      );
    await db.delete(assistantConversations).where(old);
  }
  await db.delete(assistantUsage).where(lt(assistantUsage.createdAt, cutoff));
  return pruned;
}

/**
 * Delete auto-heal actions that settled (merged/closed/failed/skipped) before the
 * cutoff. Pending, processing and opened actions are never touched: they still
 * have work to do, or hold an open PR that counts toward the cap and keeps its
 * edit from being proposed twice. The DB row is only a record of what Piwi did;
 * deleting it never affects the PR itself, which lives in the user's repository.
 */
export async function pruneHealActions(db: DbClient, olderThanDays: number): Promise<number> {
  const cutoffDate = new Date(Date.now() - olderThanDays * MS_PER_DAY);
  const settled = and(
    inArray(healActions.status, ['merged', 'closed', 'failed', 'skipped']),
    lt(healActions.updatedAt, cutoffDate),
  )!;
  const pruned = await countWhere(db, healActions, settled);
  if (pruned > 0) await db.delete(healActions).where(settled);
  return pruned;
}

/**
 * Delete integration actions that finished (done/failed/skipped) before the
 * cutoff. Pending actions are never touched. The row is only a record of what
 * Piwi wrote to the tracker; deleting it never touches the issue itself.
 */
export async function pruneIntegrationActions(db: DbClient, olderThanDays: number): Promise<number> {
  const cutoffDate = new Date(Date.now() - olderThanDays * MS_PER_DAY);
  const settled = and(
    inArray(integrationActions.status, ['done', 'failed', 'skipped']),
    lt(integrationActions.finishedAt, cutoffDate),
  )!;
  const pruned = await countWhere(db, integrationActions, settled);
  if (pruned > 0) await db.delete(integrationActions).where(settled);
  return pruned;
}

/**
 * Delete the stored test cases, and the record of when they were read, of a test management project no project's
 * binding names any more. A disabled binding still names its project, so its catalog stays for when it is switched
 * on again. Returns the rows removed from both tables.
 */
export async function pruneTestManagementCatalogs(db: DbClient): Promise<number> {
  const unbound = (connectionId: SQL, projectKey: SQL) =>
    sql`NOT EXISTS (SELECT 1 FROM ${projectTestManagement} WHERE ${projectTestManagement.connectionId} = ${connectionId} AND ${projectTestManagement.providerProjectKey} = ${projectKey})`;
  const cases = unbound(sql`${testManagementCases.connectionId}`, sql`${testManagementCases.projectKey}`);
  const reads = unbound(sql`${testManagementCatalogReads.connectionId}`, sql`${testManagementCatalogReads.projectKey}`);
  const pruned =
    (await countWhere(db, testManagementCases, cases)) + (await countWhere(db, testManagementCatalogReads, reads));
  if (pruned > 0) {
    await db.delete(testManagementCases).where(cases);
    await db.delete(testManagementCatalogReads).where(reads);
  }
  return pruned;
}

/**
 * Keep only the newest `keep` history snapshots per diagnosis. Every
 * re-diagnose appends a version row, so long-lived clusters accumulate them
 * without bound.
 */
export async function capDiagnosisVersions(db: DbClient, keep: number): Promise<number> {
  const overflow = sql`${failureDiagnosisVersions.id} IN (
    SELECT id FROM (
      SELECT ${sql.identifier('id')} AS id,
        row_number() OVER (
          PARTITION BY ${sql.identifier('diagnosis_id')}
          ORDER BY ${sql.identifier('created_at')} DESC, ${sql.identifier('id')} DESC
        ) AS rn
      FROM ${failureDiagnosisVersions}
    ) ranked WHERE rn > ${keep}
  )`;
  const pruned = await countWhere(db, failureDiagnosisVersions, overflow);
  if (pruned > 0) await db.delete(failureDiagnosisVersions).where(overflow);
  return pruned;
}

export interface ReclaimSpaceResult {
  attempted: boolean;
  note: string;
}

/** The pages of a SQLite database's free list. */
async function freePageCount(db: DbClient): Promise<number> {
  return Number((await db.get<{ freelist_count: number }>(sql`PRAGMA freelist_count`))?.freelist_count ?? 0);
}

/**
 * The most an incremental vacuum frees between two checkpoints: with no reader holding the WAL, the WAL grows by about
 * this much. The driver runs each step synchronously, so the server answers nothing while one runs: a step moves the
 * pages at the end of the file into the free ones, which takes up to about 100 ms per megabyte when they are scattered.
 */
const VACUUM_STEP_BYTES = 4 * 1024 * 1024;

/**
 * Give freed pages back to the filesystem after a bulk delete.
 *
 * SQLite: checkpoints the WAL and runs an incremental vacuum (effective only
 * when the database was created with auto_vacuum enabled — fresh databases
 * are; for older ones pass `full: true` to run a blocking full VACUUM, which
 * turns incremental auto-vacuum on), in
 * steps of `stepBytes` (`VACUUM_STEP_BYTES` by default) with a checkpoint
 * after each, so the WAL never holds every freed page at once and other
 * writes go on between the steps, then truncates the WAL.
 * PostgreSQL: a no-op — autovacuum owns space reuse there.
 */
export async function reclaimSpace(
  db: DbClient,
  options: { full?: boolean; stepBytes?: number } = {},
): Promise<ReclaimSpaceResult> {
  if (getDialect() === 'postgres') {
    return { attempted: false, note: 'PostgreSQL reclaims space via autovacuum' };
  }
  if (options.full) {
    // A VACUUM applies the auto-vacuum mode set just before it, so the database gives its free pages back by itself
    // from then on. Neither statement returns rows: they run through `executeMultiple`, on the same connection.
    await db.$client.executeMultiple('PRAGMA auto_vacuum = INCREMENTAL; VACUUM');
    await db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
    return { attempted: true, note: 'full VACUUM completed' };
  }
  await db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
  const autoVacuum = await db.get<{ auto_vacuum: number }>(sql`PRAGMA auto_vacuum`);
  if (autoVacuum?.auto_vacuum) {
    const pageSize = (await db.get<{ page_size: number }>(sql`PRAGMA page_size`))?.page_size ?? 4096;
    const stepPages = Math.max(1, Math.floor((options.stepBytes ?? VACUUM_STEP_BYTES) / pageSize));
    let free = await freePageCount(db);
    if (free === 0) return { attempted: true, note: 'incremental vacuum completed' };
    while (free > 0) {
      // The pragma frees one page per step and holds the write lock until its
      // statement ends, so it runs through `executeMultiple`, which steps it to
      // the end. `execute` steps a statement whose rows have no columns once:
      // it would free one page and keep the lock until the statement is
      // garbage-collected.
      await db.$client.executeMultiple(`PRAGMA incremental_vacuum(${stepPages})`);
      // A passive checkpoint waits for no reader: once it has copied every frame, the next write starts the log over.
      await db.run(sql`PRAGMA wal_checkpoint(PASSIVE)`);
      // The client runs each statement synchronously: the server's own requests run between the steps.
      await new Promise((resolve) => setImmediate(resolve));
      const left = await freePageCount(db);
      if (left >= free) break;
      free = left;
    }
    await db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
    return { attempted: true, note: 'incremental vacuum completed' };
  }
  return {
    attempted: false,
    note: 'auto_vacuum is disabled on this database; compact it from Settings → Storage, or run cleanup with vacuum:true, to reclaim space',
  };
}
