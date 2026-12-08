/**
 * A trace the trace view reads in the browser, from an archive (`~~/server/utils/trace-archive`): a local file nothing
 * uploads. It answers the trace view's questions with the shapes of a stored trace's routes, built by the same
 * node-free builders, and places the test on a time axis from the trace alone, as an import of the file would.
 */
import type { TraceBodyResponse, TraceFramesResponse, TraceNetworkResponse, TraceModelResponse } from '~~/types/api';
import {
  buildTimelineTrace,
  buildTraceBodyPreview,
  buildTraceFrames,
  buildTraceNetwork,
  matchNetworkBodySha1,
  readRequestBodies,
  readSocketMessages,
  resolveSnapshotFile,
  traceFrameSource,
  traceImageContentType,
} from '~~/server/utils/trace-insights';
import { buildTraceActionDetails } from '~~/server/utils/trace-model';
import { importedTraceCase } from '~~/server/utils/trace-import';
import { snapshotFrameHtml, snapshotFrameInlineHtml, snapshotFrameNonce } from '~~/server/utils/snapshot-frame-html';
import { buildFailureTimeline, type FailureTimeline } from '#shared/failure-timeline';
import { ariaJsonTreeToText, parseAriaJsonTree } from '#shared/aria-json';
import { archivePage, type TraceArchive } from '~~/server/utils/trace-archive';
import type { TraceSource } from './trace-source';

/** A trace source over an archive, which holds the images it shows until it is closed. */
export interface ArchiveTraceSource extends TraceSource {
  /** Lets go of the images it made for the page: the view showing it is gone. */
  close(): void;
}

/** What the trace records of its test, when it records one: the case an import of it would store. */
export function archiveCase(archive: TraceArchive) {
  if (!archive.parsed) return null;
  try {
    return importedTraceCase(archive.parsed).case;
  } catch {
    return null;
  }
}

/**
 * The trace view's source for a trace archive. A screenshot, a screencast frame or a page's image is handed to the
 * page as an object URL, made once and revoked by `close`. A page renders inline, carrying the frame's policy itself
 * (`snapshotFrameInlineHtml`), as the demo's do.
 */
export function archiveTraceSource(archive: TraceArchive): ArchiveTraceSource {
  const urls = new Map<string, string>();
  let closed = false;
  const imageUrl = async (key: string, read: () => Promise<Uint8Array | null>): Promise<string | null> => {
    const known = urls.get(key);
    if (known) return known;
    const bytes = await read().catch(() => null);
    const type = bytes ? traceImageContentType(bytes) : null;
    // A read that ends after the source closed makes no address: nothing would let it go.
    if (!bytes || !type || closed) return null;
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
    urls.set(key, url);
    return url;
  };
  const knownTestFilePath = archiveCase(archive)?.filePath ?? null;
  const parsed = archive.parsed;
  const captured = (id: string, kind: 'dom' | 'screen' | 'aria', phase: string) =>
    !!archive
      .model()
      ?.actions.find((a) => a.id === id)
      ?.has[kind].includes(phase as never);

  return {
    async model(): Promise<TraceModelResponse> {
      const model = archive.model();
      return model ? { status: 'ok', model } : { status: 'no-trace' };
    },
    async action(id) {
      const model = archive.model();
      if (!parsed || !model) return { status: 'no-trace' };
      return buildTraceActionDetails(parsed, model, id, {
        stacks: archive.stacks,
        readSource: archive.readSource,
        knownTestFilePath,
      });
    },
    async snapshotDocument(id, phase) {
      if (!captured(id, 'dom', phase)) return null;
      const page = await archivePage(archive, { callId: id, phase, exact: true });
      if (page.status !== 'ok' || !page.html) return null;
      const nonce = snapshotFrameNonce();
      return { html: snapshotFrameInlineHtml(snapshotFrameHtml(page.html, 'locate', nonce), nonce) };
    },
    async screenshot(id, phase) {
      const file = captured(id, 'screen', phase) ? resolveSnapshotFile(parsed, id, 'screen', phase) : null;
      return file ? imageUrl(file, () => archive.readEntry(file)) : null;
    },
    async ariaTree(id, phase) {
      const file = captured(id, 'aria', phase) ? resolveSnapshotFile(parsed, id, 'aria', phase) : null;
      const bytes = file ? await archive.readEntry(file) : null;
      const tree = bytes ? parseAriaJsonTree(new TextDecoder().decode(bytes)) : null;
      return tree ? ariaJsonTreeToText(tree) : null;
    },
    async frames(): Promise<TraceFramesResponse> {
      const frames = buildTraceFrames(parsed);
      // An image's address is asked for as it renders: every frame the axis may draw is made ready first.
      for (const page of frames.pages) {
        for (const frame of page.frames) {
          if (closed) return frames;
          const source = traceFrameSource(parsed, frame.name);
          if (!source) continue;
          await imageUrl(frame.name, () =>
            source.kind === 'resource' ? archive.readResource(source.name) : archive.readEntry(source.name),
          );
        }
      }
      return frames;
    },
    image: (name) => urls.get(name) ?? '',
    attachment: () => null,
    async network(): Promise<TraceNetworkResponse> {
      const socketMessages = await readSocketMessages(archive.network, archive.readResource);
      const requestBodies = await readRequestBodies(archive.network, archive.readResource);
      return buildTraceNetwork(parsed, archive.network, { socketMessages, requestBodies });
    },
    async body(sha1): Promise<TraceBodyResponse> {
      const match = /^[a-f0-9]{40}(\.[a-z0-9]{1,10})?$/.test(sha1) ? matchNetworkBodySha1(archive.network, sha1) : null;
      const bytes = match ? await archive.readResource(match.name) : null;
      return match && bytes ? buildTraceBodyPreview(bytes, match.mimeType) : { status: 'not-found' };
    },
    close() {
      closed = true;
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    },
  };
}

/**
 * The test a trace archive records on the Timeline's time axis, from the trace alone: its steps, console and the
 * events the trace holds, as the axis of an execution imported from this trace would place them. Null when the trace
 * records no test to place.
 */
export function archiveTimeline(archive: TraceArchive): FailureTimeline | null {
  const testCase = archiveCase(archive);
  const model = archive.fullModel();
  if (!testCase || !archive.parsed || !model) return null;
  const trace = buildTimelineTrace(archive.parsed, archive.stacks, model, { knownTestFilePath: testCase.filePath });
  return buildFailureTimeline({
    startedAt: testCase.startedAt,
    duration: testCase.duration,
    timeout: testCase.timeout,
    status: testCase.status,
    error: testCase.error,
    steps: testCase.steps,
    consoleLogs: testCase.consoleLogs,
    specFile: testCase.filePath,
    traceActions: trace?.actions ?? null,
    traceStart: trace?.start ?? null,
    traceEvents: trace?.events ?? null,
  });
}
