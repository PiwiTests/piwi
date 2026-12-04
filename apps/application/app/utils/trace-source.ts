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
  TraceSnapshotPhase,
} from '~~/types/api';
import { ariaJsonTreeToText, parseAriaJsonTree } from '#shared/aria-json';
import { snapshotFrameHtml, snapshotFrameInlineHtml, snapshotFrameNonce } from '~~/server/utils/snapshot-frame-html';

/** A way of showing an action's page: its screenshot, its DOM, its accessibility tree or the execution's video. */
export type TracePageView = 'screenshot' | 'dom' | 'aria' | 'video';

/** The video the execution recorded, and when its first frame was shown, in epoch ms: the trace's clock. */
export interface TraceVideo {
  src: string;
  startMs: number;
}

/** The page at one moment of an action: a URL that serves the rendered document, or the document itself. */
export type SnapshotDocument = { url: string } | { html: string };

export interface TraceSource {
  /** The trace's actions, pages, events and contexts. */
  model(): Promise<TraceModelResponse>;
  /** One action in detail: its arguments, call log, error, stack and what it returned. */
  action(id: string): Promise<TraceActionResponse>;
  /**
   * The page as the trace captured it at a moment of an action, rendered read-only with the locator tool
   * (`#shared/snapshot-locator-frame`); null when it captured none.
   */
  snapshotDocument(id: string, phase: TraceSnapshotPhase): Promise<SnapshotDocument | null>;
  /** The URL of the screenshot the trace took of an action's page at a moment; null when it took none. */
  screenshot(id: string, phase: TraceSnapshotPhase): Promise<string | null>;
  /**
   * The accessibility tree the trace captured of an action's page at a moment, as ARIA text: empty for a page with no
   * accessible element, null when it captured none.
   */
  ariaTree(id: string, phase: TraceSnapshotPhase): Promise<string | null>;
  /** The screencast's frames, on the trace's clock. */
  frames(): Promise<TraceFramesResponse>;
  /** The URL of one screencast frame, by its name in the trace. */
  image(name: string): string;
  /**
   * The URL of the body of an attachment the trace keeps, by the `sha1` the model lists, answering 413 past `limit`
   * bytes when one is given; null where the source serves none.
   */
  attachment(sha1: string, limit?: number): string | null;
  /** Every request the trace recorded. */
  network(): Promise<TraceNetworkResponse>;
  /** One request's or response's body, by its `sha1` in the trace. */
  body(sha1: string): Promise<TraceBodyResponse>;
}

/** What `storedTraceSource` needs from the app: how it calls the API, its base path, and whether it is the demo. */
export interface StoredTraceSourceOptions {
  /** The app's `$fetch`, which resolves `/api/...` against the base path; `text` answers the body unparsed. */
  fetch: <T>(path: string, options?: { query?: Record<string, string>; responseType?: 'text' }) => Promise<T>;
  /** The app's base path (`/`, `/demo/`), which a URL the browser loads itself carries. */
  baseURL: string;
  /** The demo has no server to render a page: it builds the document from the snapshot's HTML, as the server does. */
  demo?: boolean;
}

type DomSnapshotResponse = ApiResponse<typeof import('~~/server/api/test-run-cases/[id]/dom-snapshot.get').default>;

/** Whether the trace captured an action's page document, screenshot or accessibility tree at a phase. */
function captured(
  action: TraceModelAction | undefined,
  kind: 'dom' | 'screen' | 'aria',
  phase: TraceSnapshotPhase,
): boolean {
  return !!action?.has[kind].includes(phase);
}

/**
 * An execution's stored trace, read through its `/api/test-run-cases/:id/...` routes. The model is read once. A page,
 * a screenshot or a tree is asked for only at a moment the model lists, and a page exactly (`exact=1`): the snapshot
 * routes answer that moment's page or none, never the failure-time page in its place.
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
  const actionOf = async (id: string) => (await readModel()).model?.actions.find((a) => a.id === id);
  return {
    model: readModel,
    action: (id) => get<TraceActionResponse>(`${route}/trace-action`, { query: { action: id } }),
    async snapshotDocument(id, phase) {
      if (!captured(await actionOf(id), 'dom', phase)) return null;
      const moment = { callId: id, phase, exact: '1' };
      if (!options.demo) {
        return { url: `${served}/dom-snapshot-frame?${new URLSearchParams({ mode: 'locate', ...moment })}` };
      }
      const snapshot = await get<DomSnapshotResponse>(`${route}/dom-snapshot`, { query: moment });
      if (snapshot.status !== 'ok' || !snapshot.html || snapshot.source === 'aria') return null;
      // A document loaded inline takes no header: it carries the frame's policy itself, as the served frame's header.
      const nonce = snapshotFrameNonce();
      return { html: snapshotFrameInlineHtml(snapshotFrameHtml(snapshot.html, 'locate', nonce), nonce) };
    },
    async screenshot(id, phase) {
      if (!captured(await actionOf(id), 'screen', phase)) return null;
      return `${served}/trace-snapshot?${new URLSearchParams({ callId: id, kind: 'screen', phase })}`;
    },
    async ariaTree(id, phase) {
      if (!captured(await actionOf(id), 'aria', phase)) return null;
      const query = { callId: id, kind: 'aria', phase };
      const tree = parseAriaJsonTree(await get<string>(`${route}/trace-snapshot`, { query, responseType: 'text' }));
      return tree ? ariaJsonTreeToText(tree) : null;
    },
    frames: () => get<TraceFramesResponse>(`${route}/trace-frames`),
    image: (name) => `${served}/trace-frame?name=${encodeURIComponent(name)}`,
    attachment: (sha1, limit) =>
      `${served}/trace-attachment?sha1=${encodeURIComponent(sha1)}${limit === undefined ? '' : `&limit=${limit}`}`,
    network: () => get<TraceNetworkResponse>(`${route}/trace-network`),
    body: (sha1) => get<TraceBodyResponse>(`${route}/trace-network-body`, { query: { sha1 } }),
  };
}
