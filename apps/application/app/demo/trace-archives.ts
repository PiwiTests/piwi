/**
 * The traces the demo holds, opened as trace archives (`~~/server/utils/trace-archive`): a committed trace from the demo's
 * static assets, or one a visitor imported, from IndexedDB. Each is opened once and shared by every view of it; a
 * failed open is not kept, so a transient fetch error recovers on the next request.
 */
import { openTraceArchive, type TraceArchive } from '~~/server/utils/trace-archive';
import { openZipBlob } from '~/utils/trace-zip';
import { getDemoDbBaseUrl, getDemoImportedFile } from './db.client';

/** A committed trace, served with the demo (mirrors `files.ts`). */
const COMMITTED_TRACE_PREFIX = 'demo/traces/';
/** A trace an import stored, content-addressed (`createDemoImportPort`'s `storeFile`). */
const IMPORTED_TRACE = /^project-\d+\/imported\/[0-9a-f]{64}\.zip$/;

const archives = new Map<string, Promise<TraceArchive | null>>();

/** The trace a demo files row names, opened; null for a path that names no trace the demo holds, or no readable one. */
export function demoTraceArchive(path: string): Promise<TraceArchive | null> {
  const cached = archives.get(path);
  if (cached) return cached;
  const promise = loadArchive(path)
    .catch(() => null)
    .then((archive) => {
      if (!archive) archives.delete(path);
      return archive;
    });
  archives.set(path, promise);
  return promise;
}

async function loadArchive(path: string): Promise<TraceArchive | null> {
  const blob = await archiveBlob(path);
  return blob ? openTraceArchive(await openZipBlob(blob)) : null;
}

async function archiveBlob(path: string): Promise<Blob | null> {
  if (path.startsWith(COMMITTED_TRACE_PREFIX) && !path.includes('..')) {
    const response = await fetch(`${getDemoDbBaseUrl().replace(/\/$/, '')}/${path}`);
    return response.ok ? response.blob() : null;
  }
  if (IMPORTED_TRACE.test(path)) {
    const bytes = await getDemoImportedFile(path);
    return bytes ? new Blob([bytes as Uint8Array<ArrayBuffer>]) : null;
  }
  return null;
}
