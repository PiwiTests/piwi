/**
 * The server's whole "import one archive" path, shared by the multipart upload
 * endpoint, the desktop app's local-path import and the MCP import tool:
 * project resolution (with scope checks and auto-create), idempotency by
 * content hash, the storage quota (an archive already imported answers its run,
 * any other is refused once the quota refuses files or new runs), blob-report
 * vs trace dispatch, and the storage-backed `ImportPort`.
 */
import { createHash } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiError } from './api-error';
import { getDatabase } from '../database';
import { getStorage } from '../storage';
import { getProjectScope } from './project-access';
import { resolveIngestProject } from './ingest-project';
import { resolveMaxImportBytes } from './upload-limits';
import { attachmentFileName } from './sanitize-filename';
import { persistRunCases } from './persist-run-cases';
import { sha256File, upsertTraceBlob, upsertTraceFileAt } from './trace-blobs';
import { deleteRunStorageDir, gcTraceBlobs } from './delete-run-files';
import { parseBlobReport, BlobReportError } from './blob-report';
import { parseTraceArchive, looksLikeTrace, TraceImportError } from './trace-import';
import { openArchiveFile, ArchiveError } from './archive-reader';
import { openZipFile, ZipLimitError, type ZipFile } from './trace-zip';
import { parseErrorContext, consoleLogsFromTrace } from './import-evidence';
import { parseTraceEvents } from './trace-parser';
import { runEventBus } from './run-events';
import { refuseImportAtQuota } from './storage-quota';
import {
  findImportedRun,
  importBlobReportRun,
  importTraceRun,
  toBytes,
  type ImportPort,
  type StoredImportFile,
} from '#shared/handlers/import-runs';
import type { ImportRunResponse } from '#shared/import.types';
import { formatBytes } from '#shared/utils/format-bytes';

export interface ImportArchiveInput {
  /** The authenticated caller, as returned by `requireAuth`. */
  user: unknown;
  projectName: string;
  /**
   * The archive, in a private file of this server's disk that nothing else writes while it is read (an upload's temp
   * file, or the copy `importLocalArchive` makes): hashed as a stream and read by position, never whole.
   */
  archive: { filename: string; path: string };
  environment?: string | null;
  label?: string | null;
  /** Hex SHA-256 grouping key gathering several traces into one run. */
  importGroup?: string | null;
}

/**
 * {@link importArchive} for a file of this machine that its owner may change while it is read (a blob report Playwright
 * rewrites at the end of each run): imported from a private copy, removed after.
 */
export async function importLocalArchive(input: ImportArchiveInput): Promise<ImportRunResponse> {
  const dir = await mkdtemp(join(tmpdir(), 'piwi-local-import-'));
  try {
    const copy = join(dir, 'archive.zip');
    await copyFile(input.archive.path, copy);
    return await importArchive({ ...input, archive: { filename: input.archive.filename, path: copy } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function importArchive(input: ImportArchiveInput): Promise<ImportRunResponse> {
  const { user, projectName, archive } = input;

  const maxUploadBytes = resolveMaxImportBytes();
  const { size } = await stat(archive.path);
  if (size === 0) {
    throw apiError({ statusCode: 400, message: 'The uploaded archive is empty' });
  }
  if (size > maxUploadBytes) {
    throw apiError({ statusCode: 413, message: `Archive too large (max ${formatBytes(maxUploadBytes)})` });
  }

  // Hashed server-side rather than trusted from the client: this is the
  // idempotency key, so a wrong value would let the same archive import twice.
  const { hash: importHash } = await sha256File(archive.path);

  const db = await getDatabase();
  const scope = await getProjectScope(db, user as any);

  // An archive for a project that does not exist yet is not imported already: the quota refuses it before the project
  // is created.
  const project = await resolveIngestProject(db, scope, projectName, null, {
    beforeCreate: () => refuseImportAtQuota(db),
  });

  const duplicate = await findImportedRun(db, project.id, importHash);
  if (duplicate) return duplicate;
  await refuseImportAtQuota(db);

  const file = await openZipFile(archive.path);
  try {
    return await importOpenedArchive(input, project.id, importHash, file);
  } finally {
    await file.close();
  }
}

async function importOpenedArchive(
  input: ImportArchiveInput,
  projectId: number,
  importHash: string,
  file: ZipFile,
): Promise<ImportRunResponse> {
  const { archive } = input;
  const environment = input.environment ?? null;
  const label = input.label ?? null;
  const importGroup = input.importGroup ?? null;
  const db = await getDatabase();

  // Both kinds of archive are ZIPs; only their contents tell them apart.
  let opened;
  try {
    opened = await openArchiveFile(file);
  } catch (error) {
    if (error instanceof ArchiveError) throw apiError({ statusCode: 400, message: error.message });
    throw error;
  }
  const { entryNames, readEntry } = opened;

  await getStorage().mkdir(`project-${projectId}`);

  try {
    if (!entryNames.includes('report.jsonl')) {
      if (!looksLikeTrace(entryNames)) {
        throw apiError({
          statusCode: 400,
          message:
            'Unrecognised archive: expected a Playwright blob report (blob-report/report-*.zip) or a trace file (trace.zip).',
        });
      }

      const parsed = await parseTraceArchive(entryNames, readEntry);
      // The archive is the trace: handed over as a Blob of its file, which the port stores from the file.
      const trace = { path: archive.path, blob: await openAsBlob(archive.path) };
      const result = await importTraceRun(db, createServerImportPort(trace), {
        projectId,
        parsed,
        bytes: trace.blob,
        readEntry,
        importHash,
        importGroup,
        source: importGroup ? 'trace files' : archive.filename,
        environment,
        label,
      });
      console.log(`[Import] Trace "${parsed.case.title}" imported into run #${result.runId}`);
      return result;
    }

    const parsed = await parseBlobReport(readEntry);
    if (parsed.cases.length === 0) {
      throw apiError({ statusCode: 400, message: 'The archive contains no test results' });
    }

    const result = await importBlobReportRun(db, createServerImportPort(), {
      projectId,
      parsed,
      readEntry,
      importHash,
      source: archive.filename,
      environment,
      label,
    });
    console.log(
      `[Import] Run #${result.runId} imported from ${archive.filename}: ` +
        `${result.totalTests} executions, ${result.traceCount} traces, ${result.attachmentCount} attachments`,
    );
    return result;
  } catch (error) {
    // The parsers speak in their own error types; the HTTP status is this
    // layer's business.
    if (error instanceof BlobReportError || error instanceof TraceImportError) {
      throw apiError({ statusCode: 400, message: error.message });
    }
    throw error;
  }
}

/**
 * The server's half of an import: executions go through the shared write path,
 * traces into the content-addressed blob store, and other attachments under the
 * run's directory in whichever storage backend is configured. A trace imported
 * on its own is its archive, handed over as `trace.blob` and stored from
 * `trace.path`.
 */
function createServerImportPort(trace?: { path: string; blob: Blob }): ImportPort {
  const storage = getStorage();

  return {
    persistRunCases: (db, projectId, testRunId, cases, options) =>
      persistRunCases(db as never, projectId, testRunId, cases as never, options),

    async storeFile({
      projectId,
      testRunId,
      testRunsCaseId,
      kind,
      entryName,
      bytes,
      digest,
    }): Promise<StoredImportFile> {
      if (kind === 'trace' && trace && bytes === trace.blob) {
        try {
          const blob = await upsertTraceFileAt(projectId, trace.path, digest);
          return { path: blob.path.replace(/\\/g, '/'), size: blob.size, blobId: blob.id };
        } catch (error) {
          // The trace's own refusals keep their status; one larger than an import reads is refused, never retried.
          if (error && typeof error === 'object' && 'statusCode' in error) throw error;
          if (error instanceof ZipLimitError) {
            throw apiError({ statusCode: 413, message: `The trace is too large to import: ${error.message}` });
          }
          throw storeFailure(kind, entryName, error);
        }
      }
      // A buffer otherwise: an entry read out of the archive.
      const raw = await toBytes(bytes);
      const data = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

      try {
        if (kind === 'trace') {
          // Content-addressed, so a trace shared by several runs is stored once
          // and lands on the same path every time it is imported — which is
          // what lets a repeated upload be recognised.
          const hash = digest ?? createHash('sha256').update(data).digest('hex');
          const blob = await upsertTraceBlob(projectId, hash, data);
          return { path: blob.path.replace(/\\/g, '/'), size: blob.size, blobId: blob.id };
        }

        const dir = `project-${projectId}/run-${testRunId}/${testRunsCaseId}`;
        await storage.mkdir(dir);
        const path = `${dir}/${attachmentFileName(entryName.split('/').pop() ?? '')}`;
        await storage.writeFile(path, data);
        return { path: path.replace(/\\/g, '/'), size: data.length };
      } catch (error) {
        throw storeFailure(kind, entryName, error);
      }
    },

    async discardFiles(db, { projectId, runId, blobIds }) {
      await deleteRunStorageDir(projectId, runId);
      await gcTraceBlobs(db as never, blobIds);
    },

    async readTraceConsole(bytes, startedAt) {
      try {
        const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return consoleLogsFromTrace(await parseTraceEvents(data), startedAt);
      } catch {
        return null;
      }
    },

    parseErrorContext: (markdown, declLine) => parseErrorContext(markdown, { declLine }),

    publishRunSubmitted: (payload) => runEventBus.publishGlobal({ type: 'run-submitted', ...payload }),
    publishRollupUpdated: (payload) => runEventBus.publishGlobal({ type: 'rollup-updated', ...payload }),

    warn: (message) => console.warn(`[Import] ${message}`),
  };
}

/** A file the import could not store: the import fails whole, leaving no run, so a retry once storage recovers imports it in full. */
function storeFailure(kind: string, entryName: string, error: unknown) {
  console.error(`[Import] Failed to store ${kind} ${entryName}: ${error}`);
  return apiError({
    statusCode: 503,
    message: `The archive's files could not be stored, so nothing was imported: ${error instanceof Error ? error.message : String(error)}`,
  });
}
