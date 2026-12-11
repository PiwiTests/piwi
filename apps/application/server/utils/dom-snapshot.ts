/**
 * Failure-time DOM snapshot resolution over stored traces. The pure rendering
 * (`renderSnapshotHtml`/`extractDomSnapshot`) lives in the node-free
 * `dom-snapshot-render.ts` so the browser demo can reuse it; this module wires
 * it to node-only trace loading (storage + zlib via `trace-evidence.ts`). No
 * re-exports: Nitro auto-imports every server/utils export, and duplicates
 * would shadow each other — import the pure API from `dom-snapshot-render.ts`
 * directly.
 */
import { getStorage } from '../storage';
import { getTraceFrameFromBlob, loadStoredTraceEvents } from './trace-evidence';
import { screencastImageDataUri } from './trace-insights';
import { decodeResource } from './resource-compression';
import type { TraceResource } from './trace-events';
import {
  DOM_SNAPSHOT_CAP_CHARS,
  extractDomSnapshot,
  MAX_SCREENCAST_URI_CHARS,
  withCanvasScreencast,
  withPageInteraction,
  type DomSnapshotResult,
  type DomSnapshotSource,
  type SnapshotMoment,
  withoutFrameUrls,
} from './dom-snapshot-render';
// The ARIA-snapshot fallback renderer lives in its own node-free module so the
// browser demo can reuse it (the trace path above pulls in node-only zlib).
import { renderAriaSnapshotHtml } from './dom-snapshot-aria';
import { inlineSnapshotAssets, type SnapshotAssets } from './snapshot-assets';
import { childFramesAsText } from '#shared/snapshot-frames';

/**
 * A stored trace's captured resources: the bodies under the project's
 * `trace-resources` pool, whose id is in the blob path
 * (`project-<id>/blobs/<hash>.zip`); null for a path that names no project.
 */
function storedTraceAssets(blobPath: string, byUrl: Map<string, TraceResource>): SnapshotAssets | null {
  const projectId = /^project-(\d+)\//.exec(blobPath)?.[1];
  if (!projectId) return null;
  return {
    byUrl,
    read: async (res) => {
      try {
        return decodeResource(await getStorage().readFile(`project-${projectId}/trace-resources/${res.sha1}`));
      } catch {
        return null;
      }
    },
  };
}

/** Options for {@link getTraceDomSnapshot}. */
export interface TraceDomSnapshotOptions {
  /** Inline external stylesheets and images from the trace's resources (the rendered page only). */
  inlineStyles?: boolean;
  /** One action's snapshot to render first, see `extractDomSnapshot`. */
  at?: SnapshotMoment;
  /** For a reader of the text (the AI context): each child frame's document written inside its iframe (`childFramesAsText`). */
  framesAsText?: boolean;
}

/** `extractDomSnapshot` over a stored (slim) trace blob, optionally inlining its stylesheets and images. */
export async function getTraceDomSnapshot(
  blobPath: string,
  capChars: number,
  options: TraceDomSnapshotOptions = {},
): Promise<DomSnapshotResult> {
  const events = await loadStoredTraceEvents(blobPath);
  if (!events) return { status: 'no-trace' };

  // The rendered page views keep the page's inline images and render its child frames; a text consumer gets no image,
  // and the frames only when it reads them as text.
  const view = {
    keepInlineImages: options.inlineStyles,
    childFrames: options.inlineStyles || options.framesAsText,
    canvases: options.inlineStyles,
  };
  const result = extractDomSnapshot(events.parsed, capChars, view, options.at);
  if (options.framesAsText && !options.inlineStyles && result.html) {
    return withoutFrameUrls({ ...result, html: childFramesAsText(result.html) });
  }
  if (!options.inlineStyles) return withoutFrameUrls(result);
  const assets = storedTraceAssets(blobPath, events.resourcesByUrl);
  let inlined = withoutFrameUrls(result);
  try {
    if (assets) inlined = await inlineSnapshotAssets(result, assets);
  } catch {
    // Inlining is best-effort decoration — never fail the snapshot over it.
  }
  return withStoredScreencast(inlined, blobPath);
}

/** A rendered page with the screencast frame its canvases are drawn from, read from the stored trace. */
async function withStoredScreencast(result: DomSnapshotResult, blobPath: string): Promise<DomSnapshotResult> {
  if (!result.screencastFrame) return result;
  try {
    const frame = await getTraceFrameFromBlob(blobPath, result.screencastFrame);
    return withCanvasScreencast(result, screencastImageDataUri(frame?.bytes ?? null, MAX_SCREENCAST_URI_CHARS));
  } catch {
    return result;
  }
}

/** Options for {@link resolveCaseDomSnapshot}. */
export interface ResolveCaseDomSnapshotOptions {
  /**
   * Which representation to render. Defaults to `dom` (trace-derived) when a
   * trace exists, falling back to `aria`. Pass `aria` to force the ARIA tree
   * even when a trace is available (the view toggle).
   */
  source?: DomSnapshotSource;
  /**
   * Inline the trace's stylesheets and images so the snapshot renders as
   * recorded. The rendered page frame (`dom-snapshot-frame`) requests it; text
   * consumers such as the AI context do not, where inlined bundles would just
   * be noise.
   */
  inlineStyles?: boolean;
  /**
   * One action's snapshot to render first — the DOM beside a screenshot of the same moment. With `exact`, that one or
   * none: no failure-time page and no ARIA tree in its place.
   */
  at?: SnapshotMoment;
  /** The case's page state: its focus, hover and selection apply to the failure-time snapshot. */
  pageState?: unknown;
}

/**
 * Resolve the failure-time snapshot for a case. By default it prefers the
 * trace-derived DOM and falls back to the ARIA tree, but `source: 'aria'`
 * forces the ARIA tree even when a trace exists. The result reports which
 * representation it is (`source`) and every representation available for the
 * case (`availableSources`) so the UI can offer a view toggle. Shared by the
 * dom-snapshot endpoint and the interactive locator picker.
 */
export async function resolveCaseDomSnapshot(
  traceBlobPath: string | null | undefined,
  ariaSnapshot: string | null | undefined,
  capChars: number = DOM_SNAPSHOT_CAP_CHARS,
  options: ResolveCaseDomSnapshotOptions = {},
): Promise<DomSnapshotResult> {
  // Render the ARIA tree up front (cheap) so we can both offer it as a toggle
  // and serve it directly without parsing the trace when it's the one requested.
  // A moment asked for exactly is that moment's page or none: the failure-time tree is neither.
  const ariaHtml = ariaSnapshot && !options.at?.exact ? renderAriaSnapshotHtml(ariaSnapshot) : null;
  let domAvailable = !!traceBlobPath;
  const ariaAvailable = !!ariaHtml;

  const sources = (): DomSnapshotSource[] => {
    const list: DomSnapshotSource[] = [];
    if (domAvailable) list.push('dom');
    if (ariaAvailable) list.push('aria');
    return list;
  };
  const asAria = (): DomSnapshotResult => ({
    status: 'ok',
    html: ariaHtml!,
    truncated: false,
    snapshotName: 'aria-fallback',
    source: 'aria',
    availableSources: sources(),
  });

  // Explicit ARIA request — skip the trace entirely.
  if (options.source === 'aria' && ariaHtml) return asAria();

  if (traceBlobPath) {
    const result = await getTraceDomSnapshot(traceBlobPath, capChars, {
      inlineStyles: options.inlineStyles,
      at: options.at,
    });
    if (result.status === 'ok' && result.html) {
      return withPageInteraction({ ...result, source: 'dom', availableSources: sources() }, options.pageState);
    }
    // A moment asked for exactly has no stand-in.
    if (options.at?.exact) return { status: 'no-snapshot', availableSources: sources() };
    // The trace produced no usable DOM — drop it as an option and fall back.
    domAvailable = false;
  }
  if (ariaHtml) return asAria();
  return { status: 'no-trace', availableSources: sources() };
}
