/**
 * Where the trace view reads a trace from. One interface, so its panes read a stored trace, a running test or a local
 * file the same way, each answering with the shapes of the stored trace's routes.
 */
import type {
  ApiResponse,
  TraceActionResponse,
  TraceBodyResponse,
  TraceFramesResponse,
  TraceModelAction,
  TraceModelResponse,
  TraceNetworkResponse,
} from '~~/types/api';
import { snapshotFrameHtml, snapshotFrameInlineHtml, snapshotFrameNonce } from '~~/server/utils/snapshot-frame-html';

/** The page at one moment of an action: a URL that serves the rendered document, or the document itself. */
export type SnapshotDocument = { url: string } | { html: string };

export interface TraceSource {
  /** The trace's actions, pages, events and contexts. */
  model(): Promise<TraceModelResponse>;
  /** One action in detail: its arguments, call log, error, stack and what it returned. */
  action(id: string): Promise<TraceActionResponse>;
  /** The page as the trace captured it before or after an action, rendered read-only; null when it captured none. */
  snapshotDocument(id: string, phase: 'before' | 'after'): Promise<SnapshotDocument | null>;
  /** The screencast's frames, on the trace's clock. */
  frames(): Promise<TraceFramesResponse>;
  /** The URL of one screencast frame, by its name in the trace. */
  image(name: string): string;
  /** Every request the trace recorded. */
  network(): Promise<TraceNetworkResponse>;
  /** One request's or response's body, by its `sha1` in the trace. */
  body(sha1: string): Promise<TraceBodyResponse>;
}

/** What `storedTraceSource` needs from the app: how it calls the API, its base path, and whether it is the demo. */
export interface StoredTraceSourceOptions {
  /** The app's `$fetch`, which resolves `/api/...` against the base path. */
  fetch: <T>(path: string, options?: { query?: Record<string, string> }) => Promise<T>;
  /** The app's base path (`/`, `/demo/`), which a URL the browser loads itself carries. */
  baseURL: string;
  /** The demo has no server to render a page: it builds the document from the snapshot's HTML, as the server does. */
  demo?: boolean;
}

type DomSnapshotResponse = ApiResponse<typeof import('~~/server/api/test-run-cases/[id]/dom-snapshot.get').default>;

/** Whether the trace captured the page of an action at a phase. */
function captured(action: TraceModelAction | undefined, phase: 'before' | 'after'): boolean {
  return !!action?.has.dom.includes(phase);
}

/**
 * An execution's stored trace, read through its `/api/test-run-cases/:id/...` routes. The model is read once. A page
 * is asked for only at a moment the model lists, and exactly (`exact=1`): the snapshot routes answer that moment's
 * page or none, never the failure-time page in its place.
 */
export function storedTraceSource(testRunsCaseId: number, options: StoredTraceSourceOptions): TraceSource {
  const route = `/api/test-run-cases/${testRunsCaseId}`;
  const served = `${options.baseURL.replace(/\/$/, '')}${route}`;
  const get = options.fetch;
  let model: Promise<TraceModelResponse> | null = null;
  const readModel = () => {
    model ??= get<TraceModelResponse>(`${route}/trace-model`).catch((error: unknown) => {
      model = null;
      throw error;
    });
    return model;
  };
  return {
    model: readModel,
    action: (id) => get<TraceActionResponse>(`${route}/trace-action`, { query: { action: id } }),
    async snapshotDocument(id, phase) {
      const { model: read } = await readModel();
      if (
        !captured(
          read?.actions.find((a) => a.id === id),
          phase,
        )
      )
        return null;
      const moment = { callId: id, phase, exact: '1' };
      if (!options.demo) {
        return { url: `${served}/dom-snapshot-frame?${new URLSearchParams({ mode: 'readonly', ...moment })}` };
      }
      const snapshot = await get<DomSnapshotResponse>(`${route}/dom-snapshot`, { query: moment });
      if (snapshot.status !== 'ok' || !snapshot.html || snapshot.source === 'aria') return null;
      // A document loaded inline takes no header: it carries the frame's policy itself, as the served frame's header.
      const nonce = snapshotFrameNonce();
      return { html: snapshotFrameInlineHtml(snapshotFrameHtml(snapshot.html, 'readonly', nonce), nonce) };
    },
    frames: () => get<TraceFramesResponse>(`${route}/trace-frames`),
    image: (name) => `${served}/trace-frame?name=${encodeURIComponent(name)}`,
    network: () => get<TraceNetworkResponse>(`${route}/trace-network`),
    body: (sha1) => get<TraceBodyResponse>(`${route}/trace-network-body`, { query: { sha1 } }),
  };
}
