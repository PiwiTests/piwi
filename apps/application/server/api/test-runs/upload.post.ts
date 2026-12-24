import { getDatabase } from '../../database';
import { projects, testRuns, files } from '../../database/schema';
import type { Project } from '../../database/schema';
import { eq } from 'drizzle-orm';
import { upsertTraceFileAt } from '../../utils/trace-blobs';
import { join, posix } from 'path';
import { randomBytes } from 'node:crypto';
import { decompressDirectory } from '../../utils/compression';
import { requireAuth } from '../../utils/auth';
import { runReporterId } from '../../utils/run-viewer';
import { getStorage } from '../../storage';
import { uploadDirectory } from '../../utils/storage-helpers';
import { sanitizeFilename } from '../../utils/sanitize-filename';
import { attachmentStoragePaths } from '../../utils/attachment-paths';
import { tmpdir } from 'os';
import { rm, mkdtemp, readdir } from 'fs/promises';
import { persistRunCases } from '../../utils/persist-run-cases';
import { mapWireCaseToRunCase } from '../../utils/map-wire-case';
import { deriveTraceEvidence } from '../../utils/trace-fallback-evidence';
import { recordIngestHealth } from '../../utils/ingest-health';
import { refuseRunsPastCeiling, storageQuotaState } from '../../utils/storage-quota';
import { reportedNotKept, type IngestHealth } from '#shared/ingest-health';
import { sanitizeMetadata } from '../../utils/sanitize';
import { checkUploadRun } from '../../utils/batch-payload';
import { storableRunDuration } from '../../utils/run-duration';
import { resolveRunBranch } from '../../utils/run-branch';
import { isVisibleRun, runCommit, runOrigin } from '#shared/run-eligibility';
import { runEventBus } from '../../utils/run-events';
import { runFinalizeSideEffects } from '../../utils/run-finalize-side-effects';
import { cancelInstanceRuns, cancelReplacedRun } from '../../utils/cancel-instance-runs';
import { renewHeldRunToken } from '../../utils/batch-run';
import { deliverOnce, readDeliveryKey, storeOrDiscardRun } from '../../utils/run-deliveries';
import {
  addBatchShard,
  batchShardRun,
  batchShardTally,
  countFlakyBatchCases,
  finalizeShardedRun,
  publishShardProgress,
} from '../../utils/sharded-runs';
import { settleFinalizingRun } from '../../utils/finalizing-runs';
import { getProjectScope, scopeAllows } from '../../utils/project-access';
import { resolveIngestProject } from '../../utils/ingest-project';
import { resolveMaxUploadBytes } from '../../utils/upload-limits';
import { streamMultipart, type StreamedMultipart } from '../../utils/multipart-stream';
import { sumFailedAndTimedOut } from '#shared/utils/test-counts';
import { formatBytes } from '#shared/utils/format-bytes';
import { applyReporterKeep } from '#shared/handlers/run-keep';
import { sanitizeResourceReport } from '#shared/resource-report';
import { saveResourceReportPart } from '#shared/handlers/resource-reports';
import { saveEnvironmentSnapshots } from '#shared/handlers/environment-snapshots';
import type { TestCasePayload, TestRunSubmitPayload } from '#shared/types';
import { storableRunErrors } from '../../utils/storable-values';
import { runStepColumns } from '../../utils/run-steps';
import { publicRunUrl } from '#shared/run-url';
import { resolveRunEnvironment } from '#shared/handlers/environments';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Upload test results with reports, traces, and attachments',
    description:
      'Upload Playwright test run results as multipart form data, including HTML reports, trace files, and other attachments. Supports both new runs and attaching files to existing streaming runs. The answer names the run’s page (`runUrl`): under `PIWI_SITE_URL` when it is set, else as a path under the address the client reached. For a new run, a `testRun` or `testCases` field of the wrong type answers 400 naming the first such field. Once the stored bytes reach `PIWI_STORAGE_QUOTA_BYTES`, the results are stored and every file part (reports, traces, attachments) is skipped: the answer adds `filesNotKept`, `{ count, errorCode }` with `errorCode` `STORAGE_QUOTA_FILES_REFUSED`, and the run’s ingest health counts them by kind. Past the quota’s ceiling, an upload that would create a run answers 409 with `errorCode` `STORAGE_QUOTA_EXCEEDED`; one that attaches files to a run (`runId`) goes on.',
    'x-required-permission': 'run:submit',
    requestBody: {
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {
              projectName: { type: 'string' },
              testRun: {
                type: 'string',
                description:
                  'JSON-encoded test run data. Its `deliveryKey`, as on the submit endpoint, makes a repeated delivery answer with the run its first delivery stored, with `duplicate: true` and its files unread; while that run waits `finalizing` for its files (its results went to `/api/test-runs/upload/results`), the answer carries a new `streamToken` for them, which takes the place of the one held before, as a repeat to that route does. Its `replacesRun`, as on the submit endpoint, cancels the run the reporter streamed before it fell back to this upload. Its `split`, as on the submit endpoint, says how a shard of a sharded run was split.',
              },
              testCases: { type: 'string', description: 'JSON-encoded test cases array' },
            },
            required: ['projectName', 'testRun'],
          },
        },
      },
    },
  },
});

// Default labels for known report types
const REPORT_TYPE_LABELS: Record<string, string> = {
  html: 'HTML Report',
  monocart: 'Monocart Report',
  blob: 'Blob Report',
};

/** A name under the project's storage folder no other report takes: the upload time, then a random part. */
function uniqueReportName(suffix: string): string {
  return `run-${Date.now()}-${randomBytes(4).toString('hex')}-${suffix}`;
}

/** Return a human-readable label for a report type */
function getReportLabel(type: string, override?: string): string {
  if (override) return override;
  return REPORT_TYPE_LABELS[type] ?? `${type.charAt(0).toUpperCase() + type.slice(1)} Report`;
}

export default eventHandler(async (event) => {
  // `run:submit` on at least one project, from the route meta; the project itself is checked below.
  const user = await requireAuth(event);

  const maxUploadBytes = resolveMaxUploadBytes();
  const contentLength = parseInt(getRequestHeader(event, 'content-length') ?? '0', 10);
  if (contentLength > maxUploadBytes) {
    throw apiError({ statusCode: 413, message: `Upload too large (max ${formatBytes(maxUploadBytes)})` });
  }

  // Once the storage quota is reached, the file parts are read past and not kept.
  const filesRefused = (await storageQuotaState(await getDatabase()))?.filesRefused ?? false;

  // Stream the request to temp files, within the upload cap counted on the bytes
  // read: the reporter sends chunked bodies, which declare no length. Each file
  // is read back from disk only when it is stored.
  const multipart = await streamMultipart(event, {
    maxTotalBytes: maxUploadBytes,
    maxFieldBytes: maxUploadBytes,
    maxTotalFieldBytes: maxUploadBytes,
    maxFields: MAX_UPLOAD_PARTS,
    maxFiles: MAX_UPLOAD_PARTS,
    discardFiles: filesRefused,
  });
  try {
    return await handleUpload(user, runReporterId(event, user), multipart, filesRefused);
  } finally {
    await multipart.cleanup();
  }
});

/** Most value fields, and most file parts, one upload may carry (a few per test case). */
const MAX_UPLOAD_PARTS = 100_000;

/** A file part of the upload, read from its temp file when it is stored. */
interface UploadedFile {
  filename: string;
  path: string;
  size: number;
}

async function handleUpload(
  user: Awaited<ReturnType<typeof requireAuth>>,
  reporterId: number | null,
  multipart: StreamedMultipart,
  filesRefused: boolean,
) {
  // Parse form fields
  let projectName: string | undefined;
  let existingTestRunId: number | undefined; // Set when attaching uploads to an already-created streaming run
  let testRunData: Omit<TestRunSubmitPayload, 'projectName' | 'testCases'> | undefined;
  let testCasesData: TestCasePayload[] = [];
  // Map of report type -> { filename, path, label }
  const reportFiles: Map<string, UploadedFile & { label?: string }> = new Map();
  // Trace files attached for specific test case indices: index -> file
  const traceFiles: Map<number, UploadedFile> = new Map();
  // Non-trace attachments: test case index -> array of { name, contentType, originalName }
  const attachmentMeta: Map<number, { name: string; contentType: string; originalName: string }[]> = new Map();
  const attachmentFiles: Map<number, UploadedFile[]> = new Map();
  // The size of the results as sent (the `testRun` and `testCases` fields), which a run counts toward the storage quota.
  let resultsBytes = 0;

  for (const part of multipart.files) {
    const file = { filename: sanitizeFilename(part.filename), path: part.path, size: part.size };
    if (part.field === 'htmlReport') {
      // The 'htmlReport' field is the report of type 'html'
      reportFiles.set('html', file);
    } else if (part.field.startsWith('report_')) {
      // Any report type: the field name is 'report_<type>'
      const type = part.field.slice('report_'.length);
      if (type && /^[a-z0-9_-]+$/i.test(type)) reportFiles.set(type, file);
    } else if (part.field.startsWith('trace_')) {
      const traceIndex = parseInt(part.field.slice('trace_'.length), 10);
      if (!isNaN(traceIndex)) traceFiles.set(traceIndex, file);
    } else if (part.field.startsWith('attach_file_')) {
      const idx = parseInt(part.field.slice('attach_file_'.length), 10);
      if (!isNaN(idx)) {
        if (!attachmentFiles.has(idx)) attachmentFiles.set(idx, []);
        attachmentFiles.get(idx)!.push(file);
      }
    }
  }

  for (const [name, value] of multipart.fields) {
    if (name === 'runId') {
      const parsed = parseInt(value, 10);
      if (!isNaN(parsed) && parsed > 0) existingTestRunId = parsed;
    } else if (name === 'projectName') {
      projectName = value;
    } else if (name === 'testRun') {
      resultsBytes += Buffer.byteLength(value);
      try {
        testRunData = JSON.parse(value);
      } catch {
        throw apiError({
          statusCode: 400,
          message: 'Invalid JSON in testRun field',
        });
      }
    } else if (name === 'testCases') {
      resultsBytes += Buffer.byteLength(value);
      try {
        testCasesData = JSON.parse(value);
      } catch {
        throw apiError({
          statusCode: 400,
          message: 'Invalid JSON in testCases field',
        });
      }
    } else if (name.startsWith('report_label_')) {
      // Optional label override: 'report_label_<type>'
      const entry = reportFiles.get(name.slice('report_label_'.length));
      if (entry) entry.label = value;
    } else if (name.startsWith('attach_meta_')) {
      const idx = parseInt(name.slice('attach_meta_'.length), 10);
      if (!isNaN(idx)) {
        try {
          const parsed = JSON.parse(value);
          if (Array.isArray(parsed)) {
            attachmentMeta.set(
              idx,
              parsed.map((a: Record<string, unknown>) => ({
                name: String(a.name || 'attachment'),
                contentType: String(a.contentType || 'application/octet-stream'),
                originalName: String(a.originalName || 'attachment'),
              })),
            );
          }
        } catch {
          // Metadata is optional; ignore parse errors
        }
      }
    }
  }

  // At the storage quota, every file part goes unkept: counted by kind for the run's ingest health, then dropped.
  const notKept: IngestHealth = {};
  if (filesRefused) {
    notKept.reportsNotKept = reportFiles.size;
    notKept.tracesNotKept = traceFiles.size;
    notKept.attachmentsNotKept = [...attachmentFiles.values()].reduce((sum, list) => sum + list.length, 0);
    reportFiles.clear();
    traceFiles.clear();
    attachmentFiles.clear();
    attachmentMeta.clear();
  }
  const notKeptCount = (notKept.reportsNotKept ?? 0) + (notKept.tracesNotKept ?? 0) + (notKept.attachmentsNotKept ?? 0);

  // Validate required fields
  if (!projectName || !testRunData) {
    throw apiError({
      statusCode: 400,
      message: 'Missing required fields: projectName, testRun',
    });
  }
  // A run this upload creates is checked, with its test cases, before anything is stored.
  if (!existingTestRunId) checkUploadRun(testRunData, testCasesData);

  const db = await getDatabase();
  const scope = await getProjectScope(db, user as any, 'run:submit');
  const storage = getStorage();

  // If attaching to an existing streaming run, look up the run and its project
  let project: Project | undefined;
  let attachingToExistingRun = false;
  let existingRunStatus: string | undefined;

  if (existingTestRunId) {
    const existingRunRows = await db.select().from(testRuns).where(eq(testRuns.id, existingTestRunId));
    const existingRun = existingRunRows[0];
    if (!existingRun || !isVisibleRun(existingRun, user.id)) {
      throw apiError({ statusCode: 404, message: 'Existing test run not found' });
    }
    const projectRows = await db.select().from(projects).where(eq(projects.id, existingRun.projectId));
    project = projectRows[0];
    if (!project || !scopeAllows(scope, project.id)) {
      throw apiError({ statusCode: 403, message: 'No access to this project' });
    }
    attachingToExistingRun = true;
    existingRunStatus = existingRun.status;
  }

  if (!project) {
    project = await resolveIngestProject(db, scope, projectName, testRunData.projectDescription, {
      beforeCreate: () => refuseRunsPastCeiling(db),
    });
  }

  // A repeated delivery (the reporter gave up waiting and sent the run again)
  // answers with the run its first delivery stored, its reports and traces unread.
  const deliveryKey = attachingToExistingRun ? null : readDeliveryKey(testRunData.deliveryKey);
  const delivered = await deliverOnce(db, project.id, deliveryKey, async () => {
    // Create project directory in storage
    const projectPath = `project-${project.id}`;
    await storage.mkdir(projectPath);

    // Helper: store a report file and return { path, size }
    async function storeReport(type: string, report: UploadedFile): Promise<{ path: string; size: number }> {
      if (report.filename.endsWith('.gz')) {
        // Extract the gzip compressed archive to a temp directory of its own first
        const reportDir = posix.join(projectPath, uniqueReportName(`${type}-report`));
        const tempDir = await mkdtemp(join(tmpdir(), `piwi-report-${type}-`));

        try {
          await decompressDirectory(report.path, tempDir);

          // Determine the correct entry file for this report type.
          // Blob reports contain .zip archives rather than HTML; find the first one.
          // All other report types (html, monocart, …) use index.html.
          let entryFile = 'index.html';
          if (type === 'blob') {
            const extracted = await readdir(tempDir);
            const zipFile = extracted.find((f) => f.endsWith('.zip'));
            if (zipFile) entryFile = zipFile;
          }

          const size = await uploadDirectory(tempDir, reportDir, storage);
          return { path: posix.join(reportDir, entryFile), size };
        } catch (error) {
          console.error(`Failed to extract ${type} report: ${error}`);
          // Drop what was copied of it, then save it as a gz file
          await storage
            .deleteDirectory(reportDir)
            .catch((e) => console.warn(`[Upload] Failed to remove the partial ${type} report at ${reportDir}: ${e}`));
          return storeReportFile(report);
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      }
      // A zip is stored as is (blob reports are downloadable zip archives), as is
      // any other format
      return storeReportFile(report);
    }

    /** Store a report as the single file it was uploaded as. */
    async function storeReportFile(report: UploadedFile): Promise<{ path: string; size: number }> {
      const path = posix.join(projectPath, uniqueReportName(report.filename));
      await storage.writeFileFrom(path, report.path);
      return { path, size: report.size };
    }

    // Create or retrieve the test run; a created one carries its isFullRun and status for the finalize side effects.
    let testRun: { id: number; projectId: number; isFullRun?: number; status?: string };
    const incomingResources = sanitizeResourceReport(testRunData.resourceReport);

    // A shard of a batch run: its executions join the run its instance's shards
    // share, and the last shard to arrive settles it.
    const instanceId = testRunData.instanceId || null;
    const shardTotal = testRunData.shardTotal;
    const isBatchShard = !attachingToExistingRun && !!instanceId && !!(shardTotal && shardTotal > 1);

    if (attachingToExistingRun && existingTestRunId) {
      // Attach reports to an already-created streaming run — do not create a new run
      testRun = { id: existingTestRunId, projectId: project.id };
      await applyReporterKeep(db, existingTestRunId, testRunData.keep);
    } else if (isBatchShard) {
      const run = await batchShardRun(db, project.id, instanceId!, testRunData, reporterId);
      testRun = { id: run.id, projectId: run.projectId };
      if (incomingResources) await saveResourceReportPart(db, run.id, incomingResources);
      await saveEnvironmentSnapshots(db, run.id, testRunData.environments);
      await applyReporterKeep(db, run.id, testRunData.keep);
    } else {
      // Create a new test run (standard batch upload), unless the storage is past its quota's ceiling. Like
      // `/submit`, it replaces the instance's run still in flight: the stream that fell back to this upload, or a run
      // registered for it, which would otherwise wait until the stale-run sweep marks it interrupted.
      await refuseRunsPastCeiling(db);
      await cancelInstanceRuns(db, project.id, instanceId, undefined, !!(shardTotal && shardTotal > 1));
      const metadata = sanitizeMetadata(testRunData.metadata || null);
      const testRunResult = await db
        .insert(testRuns)
        .values({
          projectId: project.id,
          status: testRunData.status,
          startTime: new Date(testRunData.startTime),
          duration: testRunData.duration == null ? null : storableRunDuration(testRunData.duration),
          totalTests: testRunData.totalTests || 0,
          passedTests: testRunData.passedTests || 0,
          failedTests: sumFailedAndTimedOut(testRunData.failedTests, testRunData.timedOutTests),
          skippedTests: testRunData.skippedTests || 0,
          didNotRunTests: testRunData.didNotRunTests || 0,
          ...(await resolveRunEnvironment(db as never, project.id, testRunData.environment)),
          branch: resolveRunBranch(testRunData.metadata),
          label: testRunData.label || null,
          metadata,
          origin: runOrigin(metadata),
          commit: runCommit(metadata),
          reporterId,
          instanceId,
          playwrightVersion: testRunData.playwrightVersion || null,
          reporterVersion: testRunData.reporterVersion || null,
          isFullRun: testRunData.isFullRun !== false ? 1 : 0,
          filterDetails: testRunData.filterDetails || null,
          ...runStepColumns(testRunData.setupSteps),
          runErrors: storableRunErrors(testRunData.runErrors),
          resultsBytes,
        })
        .returning();

      const resultTestRun = testRunResult[0];

      if (!resultTestRun) {
        throw apiError({
          statusCode: 500,
          message: 'Failed to create test run',
        });
      }

      testRun = {
        id: resultTestRun.id,
        projectId: resultTestRun.projectId,
        isFullRun: resultTestRun.isFullRun,
        status: resultTestRun.status,
      };
      if (incomingResources) await saveResourceReportPart(db, resultTestRun.id, incomingResources);
      await saveEnvironmentSnapshots(db, resultTestRun.id, testRunData.environments);
      await applyReporterKeep(db, resultTestRun.id, testRunData.keep);
    }

    // Store all reports once the run exists, and collect their metadata. Reports
    // are processed one at a time: a `.gz` report is inflated to a temp
    // directory, one of its files in memory at a time, then copied to storage.
    const storedReports: { type: string; label: string; path: string; size: number }[] = [];

    for (const [type, report] of [...reportFiles.entries()]) {
      try {
        console.log(`[Upload] Storing ${type} report: ${report.filename}`);
        const { path: storedPath, size } = await storeReport(type, report);
        const label = getReportLabel(type, report.label);
        console.log(`[Upload] Stored ${type} report at ${storedPath} (${size} bytes)`);
        storedReports.push({ type, label, path: storedPath, size });
      } catch (error) {
        console.error(`[Upload] Failed to store ${type} report: ${error}`);
      }
    }

    // Batch insert report records into the files table
    if (storedReports.length > 0) {
      await db.insert(files).values(
        storedReports.map((r) => ({
          testRunId: testRun.id,
          type: 'report',
          subtype: r.type,
          label: r.label,
          path: r.path.replace(/\\/g, '/'),
          size: r.size,
        })),
      );
    }

    // When attaching reports to an existing streaming run, either settle a
    // finalizing run to the status its reporter sent to /finish, or re-notify if
    // it already finished.
    if (attachingToExistingRun) {
      const settledStatus =
        existingRunStatus === 'finalizing'
          ? await settleFinalizingRun(db, { id: testRun.id, projectId: testRun.projectId })
          : null;

      if (!settledStatus) {
        // Run already had a final status — just re-notify for dashboard refresh.
        // Re-read it: the stale-run sweep may have settled the run while the
        // reports were being stored.
        const [current] = await db
          .select({ status: testRuns.status })
          .from(testRuns)
          .where(eq(testRuns.id, testRun.id));
        runEventBus.publishGlobal({
          type: 'run-finished',
          runId: testRun.id,
          projectId: testRun.projectId,
          status: current?.status ?? existingRunStatus!,
        });
      }
    }

    // Written once a held run settled, which rewrites its metadata. The files skipped here add up; those its reporter
    // says it did not send, on any upload to a run (a new run took them with its metadata), count as the larger of the
    // stored and the sent counts, so an upload sent again adds nothing.
    await recordIngestHealth(
      db,
      testRun.id,
      notKept,
      attachingToExistingRun ? reportedNotKept(testRunData.metadata) : {},
    );

    // Create the run's directory for attachments
    const testRunPath = `project-${project.id}/run-${testRun.id}`;
    await storage.mkdir(testRunPath);

    // Insert test cases using the new schema (skipped when attaching to an existing streaming run)
    if (!attachingToExistingRun && testCasesData && testCasesData.length > 0) {
      // Traces and attachments are keyed by the index of their case in the
      // upload; a duplicate case the insert skipped has no execution to link to.
      const persist = () => persistRunCases(db, project.id, testRun.id, testCasesData.map(mapWireCaseToRunCase));
      // A run this upload created is removed when its executions fail to store; a shard's run, which holds the
      // other shards' executions, stays.
      const insertedRunCases = isBatchShard ? await persist() : await storeOrDiscardRun(db, testRun.id, persist);
      const executionByIndex = new Map(insertedRunCases.map((row) => [row.inputIndex, row]));

      // Store trace files linked to their test run case, in the project's
      // content-addressed blob store: a trace stored before is reused.
      // Execution rows that got a trace this upload — evidence is derived from
      // them once all files are stored.
      const tracedCaseIds: number[] = [];
      let tracesSkipped = 0;
      if (executionByIndex.size > 0) {
        for (const [index, traceFile] of traceFiles) {
          const inserted = executionByIndex.get(index);
          if (!inserted?.id) continue;
          const testRunsCaseId = inserted.id;

          try {
            const blob = await upsertTraceFileAt(project!.id, traceFile.path);
            console.log(`[Upload] Stored trace for case #${testRunsCaseId} at ${blob.path}`);
            await db.insert(files).values({
              testRunsCaseId,
              testRunId: testRun.id,
              type: 'trace',
              path: blob.path.replace(/\\/g, '/'),
              size: blob.size,
              blobId: blob.id,
            });
            tracedCaseIds.push(testRunsCaseId);
          } catch (error) {
            console.error(`[Upload] Failed to store trace for case #${testRunsCaseId}: ${error}`);
            tracesSkipped++;
          }
        }
      }

      await recordIngestHealth(db, testRun.id, { tracesSkipped });

      // Store non-trace attachments (screenshots, videos, custom files) linked to test run cases
      if (executionByIndex.size > 0 && attachmentMeta.size > 0) {
        for (const [index, metaList] of attachmentMeta) {
          const inserted = executionByIndex.get(index);
          if (!inserted?.id) continue;
          const testRunsCaseId = inserted.id;
          const filesList = attachmentFiles.get(index) || [];

          const attachmentDir = `${testRunPath}/${testRunsCaseId}`;
          await storage.mkdir(attachmentDir);
          const count = Math.min(metaList.length, filesList.length);
          const storagePaths = attachmentStoragePaths(
            attachmentDir,
            filesList.slice(0, count).map((f) => f.filename),
          );

          for (let fi = 0; fi < count; fi++) {
            const meta = metaList[fi]!;
            const fileEntry = filesList[fi]!;
            const storagePath = storagePaths[fi]!;

            try {
              await storage.writeFileFrom(storagePath, fileEntry.path);
              await db.insert(files).values({
                testRunsCaseId,
                testRunId: testRun.id,
                type: 'attachment',
                subtype: meta.name,
                label: meta.contentType,
                path: storagePath.replace(/\\/g, '/'),
                size: fileEntry.size,
              });
              console.log(`[Upload] Stored attachment "${meta.name}" for case #${testRunsCaseId}`);
            } catch (error) {
              console.error(`[Upload] Failed to store attachment for case #${testRunsCaseId}: ${error}`);
            }
          }
        }
      }

      // With traces and attachments stored, recover the evidence the capture
      // fixtures would have provided (console, network, ARIA) for any execution
      // that got a trace but no fixture data. Idempotent and best-effort.
      for (const tracedCaseId of tracedCaseIds) {
        try {
          await deriveTraceEvidence(db, tracedCaseId);
        } catch (error) {
          console.error(`[Upload] Failed to derive trace evidence for case #${tracedCaseId}: ${error}`);
        }
      }
    }

    // Compute and store performance summary (avgTestDuration, p90TestDuration, p95TestDuration) + flaky count
    // Only applicable for new (non-streaming) runs that include test case data
    if (!attachingToExistingRun && !isBatchShard && testCasesData && testCasesData.length > 0) {
      const durations = testCasesData.map((tc) => tc.duration);

      // Flaky count is independent of whether duration data is present
      const flakyTestCount = countFlakyBatchCases(testCasesData);

      const stats = durationStats(durations);
      if (stats) {
        await db
          .update(testRuns)
          .set({
            avgTestDuration: stats.avg,
            p90TestDuration: stats.p90,
            p95TestDuration: stats.p95,
            flakyTests: flakyTestCount,
          })
          .where(eq(testRuns.id, testRun.id));
      } else if (flakyTestCount > 0) {
        // No duration data, but still persist flaky count
        await db.update(testRuns).set({ flakyTests: flakyTestCount }).where(eq(testRuns.id, testRun.id));
      }
    }

    if (isBatchShard) {
      await addBatchShard(db, testRun.id, batchShardTally(testRunData, testCasesData, resultsBytes));
      if (!(await finalizeShardedRun(db, testRun.id, 'run-submitted'))) await publishShardProgress(db, testRun.id);
    } else if (!attachingToExistingRun) {
      // Once stored, the run takes the place of the run its reporter streamed, which it names, finalizing too.
      if (!(shardTotal && shardTotal > 1)) await cancelReplacedRun(db, project.id, testRunData.replacesRun);
      // A new run is announced once its executions and files are stored, as `/submit` announces one.
      runEventBus.publishGlobal({
        type: 'run-submitted',
        runId: testRun.id,
        projectId: testRun.projectId,
        status: testRun.status,
      });
      // For new (non-streaming) runs, fire the finalize side effects after cases are
      // persisted — probe-aware, so a probe-stamped upload stays silent.
      await runFinalizeSideEffects(
        db,
        testRun.id,
        {
          projectId: project.id,
          metadata: testRunData?.metadata,
          isFullRun: testRun.isFullRun,
          status: testRun.status,
        },
        { awaitRollup: true },
      );
    }

    return {
      success: true,
      runId: testRun.id,
      runUrl: publicRunUrl(testRun.id),
      projectId: project.id,
      reports: storedReports.map((r) => ({ type: r.type, label: r.label, path: r.path })),
      ...(notKeptCount > 0 && {
        filesNotKept: { count: notKeptCount, errorCode: 'STORAGE_QUOTA_FILES_REFUSED' as const },
      }),
    };
  });
  if (!('duplicate' in delivered)) return delivered;

  // A repeat of a run `/upload/results` holds `finalizing` until its files are in answers, as a repeat there does,
  // with a new token for them, which takes the place of the one it held.
  const streamToken = await renewHeldRunToken(db, delivered.runId);
  return streamToken ? { ...delivered, streamToken } : delivered;
}
