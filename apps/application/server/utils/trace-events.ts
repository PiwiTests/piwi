/**
 * Node-free trace event parsing: turn the JSONL event streams inside a
 * Playwright trace ZIP into structured actions / console / network / DOM
 * snapshot data. Lives in its own module (like `dom-snapshot-aria.ts`) so the
 * browser demo can parse the committed demo trace with the exact same code the
 * server uses — only ZIP inflation differs per runtime (node zlib in
 * `trace-zip.ts`, DecompressionStream in the demo).
 *
 * We only parse what is useful for the diagnosis context and DOM snapshots.
 */
import { snapshotPhase, type SnapshotPhase } from '@piwitests/core/live-inspect';
import { hideSecretsInText } from '@piwitests/core/mask';
import { hideTypedStepTitle, stepLabel } from '@piwitests/core/step-analysis';
import { stripAnsi } from '#shared/error-parse';
import { pageErrorStackPlace, pageErrorText } from '#shared/error-text';
import { isSoftAssertionTitle, sameCodeLocation } from '#shared/step-tree';
import { traceCallAction } from '#shared/video-actions';
import { safeStorageSegment } from './sanitize-filename';
import { readCallResult } from './trace-call-values';

/** A source position, as a trace records a call site or an error's stack frame. */
export interface TraceSourceFrame {
  file: string;
  line: number;
  column: number;
  function?: string;
}

export interface TraceAction {
  callId: string;
  /** The call's protocol name (`Frame.click`), or the API name an older trace records (`locator.click`). */
  apiName: string;
  /**
   * The name a reader knows the action by, set by the parser (`traceActionLabel`): `Click getByRole('button')`, with
   * the text a fill types and anything shaped like a secret hidden.
   */
  label?: string;
  /** The title the trace gives a runner action (`Click`, `Expect "toHaveText"`, `Fixture "page"`). */
  title?: string;
  /** What the runner action acts on, beside its title: a locator, a URL. */
  subtitle?: string;
  /** The group Playwright files a runner action under (`configuration`, `route`). */
  group?: string;
  /** The runner action a library call ran for (`pw:api@44`), by its `callId`. */
  stepId?: string;
  class?: string;
  method?: string;
  params?: Record<string, unknown>;
  startTime: number;
  endTime?: number;
  error?: { message?: string; stack?: string };
  pageId?: string;
  /** The runner step this action ran inside (`Test.*` actions nest: a `test.step` holds its calls). */
  parentId?: string;
  /** The call site: the first frame of the stack the trace recorded for the action. */
  location?: TraceSourceFrame;
  /** The stack a runner action records with it (a library call's is in the `.stacks` file), its first frames. */
  inlineStack?: TraceSourceFrame[];
  wallTime?: number;
  log?: string[];
  /** When the trace recorded each line of `log`, in its own timebase; absent in a trace that records none. */
  logAt?: number[];
  /** What the call returned, each part of its result written as the trace viewer prints it (`readCallResult`). */
  result?: Record<string, string>;
  /**
   * The attachments a runner action made (`testInfo.attach`): their names and types, their bodies left out, and the
   * `sha1` of a body the trace keeps (`attachments/<sha1>`).
   */
  attachments?: Array<{ name: string; contentType: string; sha1?: string }>;
  /** The annotations the test held when a runner action ended (`test.info().annotations`), at most 50. */
  annotations?: TraceAnnotation[];
  snapshotName?: string;
  beforeSnapshot?: string;
  afterSnapshot?: string;
  /**
   * Trace-relative path of the aria-tree JSON captured before / after this
   * action (`aria/<callId>-<phase>.json`), present when the trace was recorded
   * with `snapshots.aria` (Playwright 1.63+). `After` is the last capture after
   * the action began: its `after` one, else its input-time one, which
   * `ariaSnapshotAction` also names.
   */
  ariaSnapshotBefore?: string;
  ariaSnapshotAction?: string;
  ariaSnapshotAfter?: string;
  /**
   * Trace-relative path of the PNG captured before / at the input of / after
   * this action (`screenshots/<callId>-<phase>.png`), present when the trace was
   * recorded with `snapshots.screen`; `After` as for the aria tree.
   */
  screenshotBefore?: string;
  screenshotAction?: string;
  screenshotAfter?: string;
  /**
   * Where the action put the mouse, in viewport pixels: the `point` of its
   * `input` event, recorded for a pointer action (click, hover, `mouse.move`…).
   */
  point?: { x: number; y: number };
  /** The box of the element the action acted on at its input, in viewport pixels: the `box` of its `input` event. */
  box?: { x: number; y: number; width: number; height: number };
  /** The viewport of the browser context the action's `input` event was recorded in, when it set one. */
  inputViewport?: { width: number; height: number };
}

export interface TraceConsoleEntry {
  /** The console message's type, or `pageerror` for an uncaught page error. */
  type: string;
  text: string;
  timestamp: number;
  /**
   * Legacy traces carry a preformatted string; modern ones a structured location (a page error's with `line` and
   * `column`).
   */
  location?: string | { url?: string; lineNumber?: number; columnNumber?: number; line?: number; column?: number };
  /** The page that logged it or raised it. */
  pageId?: string;
}

/** What the test wrote to its standard output or error, as the runner's trace records it. */
export interface TraceOutputEntry {
  stream: 'stdout' | 'stderr';
  /** At most {@link MAX_OUTPUT_TEXT} characters of it. */
  text: string;
  timestamp: number;
}

/** A page the trace saw opened or closed, a dialog a page opened, or a download a page started. */
export type TracePageEvent =
  | { kind: 'page-open'; pageId: string; openerPageId?: string; timestamp: number }
  | { kind: 'page-close'; pageId: string; timestamp: number }
  | { kind: 'dialog'; pageId?: string; dialogType: string; message: string; timestamp: number }
  | { kind: 'download'; pageId?: string; url: string; suggestedFilename: string; timestamp: number };

/** The most output entries and page events a parsed trace keeps, and the longest text of one entry. */
const MAX_OUTPUT_ENTRIES = 10_000;
const MAX_PAGE_EVENTS = 10_000;
const MAX_OUTPUT_TEXT = 4000;

export interface TraceNetworkRequest {
  url: string;
  method: string;
  statusCode?: number;
  headers?: Record<string, string>;
  startTime: number;
  endTime?: number;
}

/**
 * One `frame-snapshot` event from the trace: the serialized DOM Playwright
 * captured before/after an action. `html` is the internal node-array format
 * (`[TAG, {attrs}, ...children]`, back-references as `[[snapshotsAgo, nodeIndex]]`)
 * rendered by `renderSnapshotHtml` (dom-snapshot-render.ts).
 */
export interface TraceFrameSnapshot {
  callId?: string;
  snapshotName?: string;
  /** v9 traces key a snapshot by `callId` + `phase` (`before`/`action`/`after`) instead of `snapshotName`. */
  phase?: string;
  pageId?: string;
  frameId?: string;
  frameUrl?: string;
  doctype?: string;
  html: unknown;
  isMainFrame?: boolean;
  /** The page's viewport size when the snapshot was taken (for scaled rendering). */
  viewport?: { width: number; height: number };
  /** When it was taken, in the trace's own timebase (as action `startTime` and a screencast frame's `timestamp`). */
  timestamp?: number;
  /** When it was taken, in epoch ms: what the screencast frame its canvases are drawn from is matched with. */
  wallTime?: number;
}

/**
 * A `context-options` header. Every trace opens with one per recorded context:
 * `origin: 'testRunner'` carries the test-level facts (timeout, start), while
 * `origin: 'library'` carries the browser context (name, viewport, locale) and
 * the display title `file:line › suite › … › test`.
 */
/** A test annotation as the trace records it (`{ type, description? }`). */
export interface TraceAnnotation {
  type: string;
  description?: string;
}

export interface TraceContextOptions {
  origin?: string;
  browserName?: string;
  title?: string;
  /** Epoch ms when the context opened — the anchor for the monotonic clock. */
  wallTime?: number;
  /** Monotonic ms at the same instant as `wallTime`. */
  monotonicTime?: number;
  playwrightVersion?: string;
  platform?: string;
  testTimeout?: number;
  /** The language the test was written in (`javascript`, `python`, `csharp`, `java`). */
  sdkLanguage?: string;
  /** The attribute `getByTestId` reads. */
  testIdAttributeName?: string;
  options?: Record<string, unknown>;
  /** The test's annotations when the runner's context opened, raw: read through `readTraceAnnotations`. */
  annotations?: unknown;
}

/**
 * The options of a browser context Piwi shows and stores: how the page was emulated, the fields of a run's
 * `BrowserConfig`. The others can carry a credential (`httpCredentials`, `extraHTTPHeaders`, `storageState`, `proxy`)
 * and are never read.
 */
export const SHOWN_CONTEXT_OPTIONS = [
  'viewport',
  'deviceScaleFactor',
  'isMobile',
  'hasTouch',
  'locale',
  'timezoneId',
  'geolocation',
  'colorScheme',
  'reducedMotion',
  'forcedColors',
  'contrast',
  'offline',
  'bypassCSP',
  'javaScriptEnabled',
  'serviceWorkers',
  'userAgent',
] as const;

/**
 * One `screencast-frame` event: an image of a page the trace recorded when the page
 * painted something new (any trace recorded with `screenshots`, Playwright's default).
 */
export interface TraceScreencastFrame {
  pageId: string;
  /**
   * The archive entry holding the image: `screencast/<name>.jpeg` from Playwright 1.63
   * (the event's `file`), `resources/<name>.jpeg` before it (the event's `sha1`).
   */
  file: string;
  width: number;
  height: number;
  /** When the trace recorded it, in the trace's own timebase (as action `startTime`). */
  timestamp: number;
  /** When the browser showed it, in epoch ms, from Chromium: a snapshot's `wallTime` is matched with it. */
  frameSwapWallTime?: number;
}

/** A top-level `error` event: one of the errors the test ended with. */
export interface TraceErrorEvent {
  message?: string;
  stack?: Array<{ file?: string; line?: number; column?: number }>;
}

export interface ParsedTraceData {
  actions: TraceAction[];
  consoleEntries: TraceConsoleEntry[];
  networkRequests: TraceNetworkRequest[];
  /** DOM snapshots in trace order (back-references resolve against earlier ones). */
  frameSnapshots: TraceFrameSnapshot[];
  /** Screencast frames in trace order, every page's together. */
  screencastFrames: TraceScreencastFrame[];
  /**
   * The action that raised the test's own error (see `fatalActionIndex`), else
   * the action a test timeout interrupted.
   */
  failingAction: TraceAction | null;
  /** Failing action index in `actions` array for nearby context. */
  failingActionIndex: number;
  /** `context-options` headers in trace order (runner context first). */
  contexts: TraceContextOptions[];
  /** Top-level `error` events — present when the trace recorded a failure. */
  errors: TraceErrorEvent[];
  /** What the test wrote to stdout and stderr, in trace order (a runner's trace only). */
  output: TraceOutputEntry[];
  /** The pages opened and closed, the dialogs and the downloads, in trace order. */
  pageEvents: TracePageEvent[];
  /** The browser context each page was recorded in, as its index in `contexts`. */
  pageContexts?: Record<string, number>;
  /** All parsed events (raw), for building the summary. */
  eventCount: number;
  /** True when the failing action was identified by timeout fallback (no action had an error). */
  timeoutFallback: boolean;
  /**
   * Largest timestamp observed anywhere in the trace, in the same timebase as
   * action startTime/endTime. 0 when no timestamp was found.
   */
  traceEndTime: number;
}

/**
 * Order the trace event files: the runner-level `test.trace` first, then the
 * per-context files (`0-trace.trace`, `1-trace.trace`, …) in numeric order, then
 * anything else. Keeps the action timeline coherent when several files are
 * concatenated; snapshot back-references resolve per-frame so cross-file order
 * never affects DOM rendering.
 */
export function traceFileRank(name: string): number {
  if (name === 'test.trace' || name === 'trace.trace') return -1;
  const m = name.match(/^(\d+)-trace\.trace$/);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Parse the decoded text of one or more `*.trace` JSONL files (already ordered
 * by `traceFileRank`) into structured trace data. Unparseable lines are
 * skipped, never thrown on.
 */
export function parseTraceTexts(texts: string[]): ParsedTraceData {
  const events = texts
    .flatMap((text) => text.split('\n'))
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean) as Record<string, unknown>[];

  return extractFromEvents(events);
}

/** A captured response body: the filename naming its stored body, plus its recorded MIME type. */
export interface TraceResource {
  /** The resource filename in the project's shared `trace-resources` pool (the ZIP's `resources/` entry name, prefix stripped). */
  sha1: string;
  /** The recorded `Content-Type` (`response.content.mimeType`), when known — names the data: URI. */
  mimeType?: string;
}

/** The bare `resources/` filename a response body is stored under, from either trace format. */
function resourceBodyName(content: { _sha1?: unknown; _file?: unknown } | undefined): string | null {
  // Trace format v8 names the stored body `_sha1` (a bare filename such as
  // `<hash>.css`); v9 — Playwright's current format — renamed it to `_file` and
  // prefixes it with `resources/`. Both name the same on-disk file: reduce either
  // to the bare filename the pool (`trace-resources/<name>`) and the demo ZIP
  // (`resources/<name>`) are keyed by.
  const ref =
    typeof content?._sha1 === 'string' ? content._sha1 : typeof content?._file === 'string' ? content._file : '';
  // The name addresses the storage pool, so it must be a single path segment.
  return safeStorageSegment(ref.replace(/^resources\//, ''));
}

/**
 * Map every resource URL captured in a trace's `.network` stream to the stored
 * body naming it and its MIME type. Used to inline a DOM snapshot's external
 * assets: a `<link href>` (or a CSS `url(...)`) resolves to a URL here, whose
 * filename names the body in the project's shared `trace-resources` pool.
 * Later snapshots win on duplicate URLs. Node-free (shared with the browser
 * demo, which reads `resources/<name>` straight from the ZIP). Unparseable lines
 * are skipped.
 */
export function parseResourceSnapshots(texts: string[]): Map<string, TraceResource> {
  const map = new Map<string, TraceResource>();
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (!line) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      if (!evt || evt.type !== 'resource-snapshot') continue;
      const snapshot = evt.snapshot as Record<string, unknown> | undefined;
      const request = snapshot?.request as { url?: unknown } | undefined;
      const content = (
        snapshot?.response as { content?: { _sha1?: unknown; _file?: unknown; mimeType?: unknown } } | undefined
      )?.content;
      const url = request?.url;
      const sha1 = resourceBodyName(content);
      if (typeof url === 'string' && url && sha1) {
        map.set(url, { sha1, mimeType: typeof content?.mimeType === 'string' ? content.mimeType : undefined });
      }
    }
  }
  return map;
}

/**
 * A trace's `pageError` event (an exception the page threw and nothing caught) as a console entry, `pageerror`, as the
 * capture fixtures record it: its error's first stack line, or the value thrown that is no `Error`, and the place it
 * was thrown (`params.location`, which traces record from Playwright 1.60), else its stack's first frame that names a
 * URL.
 */
function pageErrorEntry(params: unknown, timestamp: number): TraceConsoleEntry | null {
  if (!params || typeof params !== 'object') return null;
  const { error, location } = params as {
    error?: { error?: { name?: unknown; message?: unknown; stack?: unknown }; value?: unknown };
    location?: { url?: unknown; line?: unknown; column?: unknown };
  };
  const thrown = error?.error;
  const text = thrown ? pageErrorText(thrown) : thrownValueText(error?.value);
  if (!text) return null;
  const placed =
    typeof location?.url === 'string' && location.url
      ? { url: location.url, line: Number(location.line ?? 0), column: Number(location.column ?? 0) }
      : pageErrorStackPlace(thrown?.stack);
  return { type: 'pageerror', text, timestamp, location: placed ?? undefined };
}

/** A page's event (`page`, `pageClosed`, `dialog`, `download`) as the parser keeps it, or null for any other event. */
function readPageEvent(method: unknown, params: unknown, timestamp: number): TracePageEvent | null {
  if (!params || typeof params !== 'object') return null;
  const p = params as Record<string, unknown>;
  const pageId = typeof p.pageId === 'string' ? p.pageId : undefined;
  const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, MAX_OUTPUT_TEXT) : '');
  if (method === 'page' && pageId) {
    return typeof p.openerPageId === 'string'
      ? { kind: 'page-open', pageId, openerPageId: p.openerPageId, timestamp }
      : { kind: 'page-open', pageId, timestamp };
  }
  if (method === 'pageClosed' && pageId) return { kind: 'page-close', pageId, timestamp };
  if (method === 'dialog') {
    return { kind: 'dialog', pageId, dialogType: text(p.type) || 'dialog', message: text(p.message), timestamp };
  }
  if (method === 'download') {
    return { kind: 'download', pageId, url: text(p.url), suggestedFilename: text(p.suggestedFilename), timestamp };
  }
  return null;
}

/**
 * The text of what the test wrote as a `Buffer`, which the trace holds as base64 (a spawned process's output piped to
 * its own), at most `max` characters of it; empty when it is no base64.
 */
function base64Text(base64: string, max: number): string {
  try {
    const binary = atob(base64.slice(0, Math.ceil((max * 16) / 3 / 4) * 4));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes).slice(0, max);
  } catch {
    return '';
  }
}

/** Whether a value is a finite number. */
function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A body the trace keeps of an attachment: `attachments/<sha1>`. */
const TRACE_ATTACHMENT_FILE_RE = /^attachments\/([0-9a-f]{40})$/;

/**
 * The names and types of the attachments an `after` event lists, at most 50, credentials in a name hidden, with the
 * `sha1` of each body the trace keeps.
 */
function readAttachments(value: unknown): TraceAction['attachments'] {
  if (!Array.isArray(value)) return undefined;
  const attachments = value
    .filter((item): item is { name: string; contentType?: unknown; file?: unknown } => typeof item?.name === 'string')
    .slice(0, 50)
    .map((item) => {
      const sha1 = typeof item.file === 'string' ? TRACE_ATTACHMENT_FILE_RE.exec(item.file)?.[1] : undefined;
      return {
        name: hideSecretsInText(item.name).slice(0, 200),
        contentType: typeof item.contentType === 'string' ? item.contentType.slice(0, 100) : 'application/octet-stream',
        ...(sha1 ? { sha1 } : {}),
      };
    });
  return attachments.length ? attachments : undefined;
}

/** The annotations a trace event lists, at most 50, each a `type` and an optional `description`, cut to length. */
export function readTraceAnnotations(value: unknown): TraceAnnotation[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is { type: string; description?: unknown } => typeof item?.type === 'string')
    .slice(0, 50)
    .map((item) => ({
      type: item.type.slice(0, 200),
      ...(typeof item.description === 'string' ? { description: item.description.slice(0, 2000) } : {}),
    }));
}

/** A thrown value that is no `Error` as Playwright serializes it (`{ s: 'boom' }`, `{ n: 42 }`), as text. */
function thrownValueText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const { s, n, b, v } = value as { s?: unknown; n?: unknown; b?: unknown; v?: unknown };
  const plain = s ?? n ?? b ?? v;
  return plain === undefined ? '' : String(plain);
}

function extractFromEvents(events: Record<string, unknown>[]): ParsedTraceData {
  const actions: TraceAction[] = [];
  const consoleEntries: TraceConsoleEntry[] = [];
  const networkRequests: TraceNetworkRequest[] = [];
  const frameSnapshots: TraceFrameSnapshot[] = [];
  const screencastFrames: TraceScreencastFrame[] = [];
  const contexts: TraceContextOptions[] = [];
  const errors: TraceErrorEvent[] = [];
  const output: TraceOutputEntry[] = [];
  const pageEvents: TracePageEvent[] = [];
  // Each trace file opens with its context's options, so a page belongs to the context read last when it first shows.
  const pageContexts: Record<string, number> = {};
  const seePage = (id: unknown) => {
    if (typeof id === 'string' && id && contexts.length > 0 && !Object.hasOwn(pageContexts, id)) {
      pageContexts[id] = contexts.length - 1;
    }
  };

  // Map callId → beforeSnapshot/afterSnapshot from before/after events
  const beforeSnapshots = new Map<string, string>();
  const afterSnapshots = new Map<string, string>();

  // Modern traces split each call into a `before` event (opens the action) and
  // an `after` event (closes it with endTime/error), with standalone `log`
  // events in between; legacy traces carry one self-contained `action` event.
  // Open modern actions are keyed here until their `after` arrives — an action
  // left unclosed (test killed mid-call) keeps `endTime` undefined, which is
  // exactly what the timeout fallback below looks for.
  const openActions = new Map<string, TraceAction>();

  // Largest timestamp seen across all events, in the trace's own timebase.
  let traceEndTime = 0;

  for (const evt of events) {
    const type = evt.type as string;
    seePage(evt.pageId);
    if (type === 'frame-snapshot') seePage((evt.snapshot as { pageId?: unknown } | undefined)?.pageId);
    if (type === 'event') seePage((evt.params as { pageId?: unknown } | undefined)?.pageId);

    // Fold in any timestamp this event carries so traceEndTime tracks the last
    // moment the trace recorded (used as an upper bound for timed-out actions).
    for (const key of ['time', 'startTime', 'endTime'] as const) {
      const ts = evt[key];
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > traceEndTime) {
        traceEndTime = ts;
      }
    }

    if (type === 'before') {
      const callId = evt.callId as string;
      if (!callId) continue;
      const pointers = (evt.pointers ?? {}) as Record<string, string>;
      // v8 `before` events carry the snapshot name; v9 omits it and instead emits a
      // standalone `frame-snapshot` with `phase: 'before'`, named `before@${callId}`
      // above. Fall back to that name so the failing action still points at its
      // before-snapshot; a name with no matching snapshot is simply skipped by
      // extractDomSnapshot, so this is safe when an action captured none.
      const beforeSnapshot = (evt.beforeSnapshot as string) || pointers.beforeSnapshot || `before@${callId}`;
      if (beforeSnapshot) beforeSnapshots.set(callId, beforeSnapshot);
      const cls = evt.class as string | undefined;
      const method = evt.method as string | undefined;
      const action: TraceAction = {
        callId,
        apiName: (evt.apiName as string) || (cls && method ? `${cls}.${method}` : method || 'unknown'),
        class: cls,
        method,
        params: evt.params as Record<string, unknown> | undefined,
        startTime: (evt.startTime as number) ?? 0,
        pageId: evt.pageId as string | undefined,
        beforeSnapshot,
      };
      if (typeof evt.parentId === 'string') action.parentId = evt.parentId;
      readNaming(evt, action);
      const location = topFrame(evt.stack);
      if (location) action.location = location;
      const inline = stackFrames(evt.stack);
      if (inline.length > 0) action.inlineStack = inline;
      openActions.set(callId, action);
      actions.push(action);
    }

    if (type === 'after') {
      const callId = evt.callId as string;
      const action = callId ? openActions.get(callId) : undefined;
      if (action) {
        if (typeof evt.endTime === 'number') action.endTime = evt.endTime;
        const error = unwrapAfterError(evt.error);
        if (error) action.error = error;
        const result = readCallResult(evt.result, action.method);
        if (result) action.result = result;
        const attachments = readAttachments(evt.attachments);
        if (attachments) action.attachments = attachments;
        const annotations = readTraceAnnotations(evt.annotations);
        if (annotations.length) action.annotations = annotations;
        // Same v8/v9 split as the `before` event: v9 omits the pointer and emits a
        // `frame-snapshot` with `phase: 'after'`, named `after@${callId}` above.
        const afterSnapshot =
          (evt.afterSnapshot as string) ||
          ((evt.pointers as Record<string, string> | undefined)?.afterSnapshot ?? '') ||
          `after@${callId}`;
        if (afterSnapshot) {
          action.afterSnapshot = afterSnapshot;
          afterSnapshots.set(callId, afterSnapshot);
        }
      }
    }

    if (type === 'input') {
      const callId = evt.callId as string;
      const action = callId ? openActions.get(callId) : undefined;
      const point = evt.point as { x?: unknown; y?: unknown } | undefined;
      if (action && finite(point?.x) && finite(point?.y)) action.point = { x: point.x, y: point.y };
      const box = evt.box as { x?: unknown; y?: unknown; width?: unknown; height?: unknown } | undefined;
      if (action && finite(box?.x) && finite(box?.y) && finite(box?.width) && finite(box?.height)) {
        if (box.width >= 0 && box.height >= 0) {
          action.box = { x: box.x, y: box.y, width: box.width, height: box.height };
        }
      }
      // Each trace file opens with its context's options: the last read is the context this event was recorded in.
      const viewport = contexts.at(-1)?.options?.viewport as { width?: unknown; height?: unknown } | undefined;
      if (action && finite(viewport?.width) && finite(viewport?.height) && viewport.width > 0 && viewport.height > 0) {
        action.inputViewport = { width: viewport.width, height: viewport.height };
      }
    }

    if (type === 'log') {
      const callId = evt.callId as string;
      const message = evt.message as string | undefined;
      const action = callId ? openActions.get(callId) : undefined;
      if (action && message) {
        const lines = (action.log ??= []);
        // Each line's time, while every line so far had one: a line without breaks the run, and none is kept.
        if (typeof evt.time === 'number' && Number.isFinite(evt.time) && (action.logAt?.length ?? 0) === lines.length) {
          (action.logAt ??= []).push(evt.time);
        } else delete action.logAt;
        lines.push(message);
      }
    }

    if (type === 'context-options') {
      contexts.push(evt as TraceContextOptions);
    }

    if (type === 'error' && (typeof evt.message === 'string' || Array.isArray(evt.stack))) {
      errors.push(evt as TraceErrorEvent);
    }

    if (type === 'frame-snapshot' && evt.snapshot && typeof evt.snapshot === 'object') {
      const snapshot = evt.snapshot as TraceFrameSnapshot;
      // Trace format v9 (Playwright's current format) dropped `snapshotName` and
      // identifies a frame snapshot by `callId` + `phase` instead. Rebuild the v8
      // `${phase}@${callId}` name so the existing name-based matching keeps working
      // (renderSnapshotHtml, extractDomSnapshot, and the action pointers below).
      if (!snapshot.snapshotName && snapshot.callId && snapshot.phase) {
        snapshot.snapshotName = `${snapshot.phase}@${snapshot.callId}`;
      }
      frameSnapshots.push(snapshot);
    }

    // 1.63 aria / screen snapshots: one file per action per phase, keyed to the
    // action's callId (the `before` event opened the action just before). The
    // recorder emits `before`, an optional input-time `action`, and `after`.
    // The input-time one is kept as itself, and as the page after the action
    // until an `after` one arrives, which arrives last in the stream.
    if (type === 'aria-snapshot' || type === 'screenshot') {
      const callId = evt.callId as string;
      const file = evt.file as string | undefined;
      const phase = evt.phase as string | undefined;
      const action = callId ? openActions.get(callId) : undefined;
      if (action && file) {
        if (phase === 'before') {
          if (type === 'aria-snapshot') action.ariaSnapshotBefore = file;
          else action.screenshotBefore = file;
        } else if (phase === 'action' || phase === 'after') {
          if (type === 'aria-snapshot') action.ariaSnapshotAfter = file;
          else action.screenshotAfter = file;
          if (phase === 'action') {
            if (type === 'aria-snapshot') action.ariaSnapshotAction = file;
            else action.screenshotAction = file;
          }
        }
      }
    }

    if (type === 'screencast-frame') {
      const frame = screencastFrameOf(evt);
      if (frame) screencastFrames.push(frame);
    }

    // Modern traces emit console messages as their own top-level event; older
    // ones wrap them in a generic `event` with `method: 'console'` (below).
    if (type === 'console') {
      const text =
        (evt.text as string) ??
        (Array.isArray(evt.args)
          ? (evt.args as Array<Record<string, unknown>>).map((a) => String(a?.value ?? a?.preview ?? '')).join(' ')
          : '');
      if (text) {
        consoleEntries.push({
          type: (evt.messageType as string) || 'log',
          text,
          timestamp: (evt.time as number) ?? 0,
          location: evt.location as TraceConsoleEntry['location'],
          ...(typeof evt.pageId === 'string' && evt.pageId ? { pageId: evt.pageId } : {}),
        });
      }
    }

    if (type === 'action') {
      const callId = evt.callId as string;
      if (!callId) continue;
      const pointers = (evt.pointers ?? {}) as Record<string, string>;
      const action: TraceAction = {
        callId,
        apiName: (evt.apiName as string) || (evt.method as string) || 'unknown',
        class: evt.class as string,
        method: evt.method as string,
        params: evt.params as Record<string, unknown> | undefined,
        startTime: (evt.startTime as number) ?? 0,
        endTime: evt.endTime as number | undefined,
        error: evt.error as { message?: string; stack?: string } | undefined,
        pageId: evt.pageId as string,
        parentId: typeof evt.parentId === 'string' ? evt.parentId : undefined,
        location: topFrame(evt.stack),
        log: evt.log as string[] | undefined,
        snapshotName: (pointers.snapshot as string) || pointers.afterSnapshot,
        beforeSnapshot: beforeSnapshots.get(callId) || (pointers.beforeSnapshot as string),
        afterSnapshot: pointers.afterSnapshot as string,
      };
      readNaming(evt, action);
      // A trace that carries both a `before` and an `action` for the same call
      // gets the self-contained event's defined fields folded into the open
      // action rather than a duplicate row.
      const open = openActions.get(callId);
      if (open) {
        for (const [key, value] of Object.entries(action)) {
          if (value !== undefined) (open as unknown as Record<string, unknown>)[key] = value;
        }
      } else {
        actions.push(action);
      }

      // Track after-snapshot for nearby context
      if (pointers.afterSnapshot) afterSnapshots.set(callId, pointers.afterSnapshot);
    }

    if ((type === 'stdout' || type === 'stderr') && output.length < MAX_OUTPUT_ENTRIES) {
      const text =
        typeof evt.text === 'string'
          ? evt.text.slice(0, MAX_OUTPUT_TEXT)
          : typeof evt.base64 === 'string'
            ? base64Text(evt.base64, MAX_OUTPUT_TEXT)
            : null;
      const timestamp = evt.timestamp;
      if (text !== null && typeof timestamp === 'number' && Number.isFinite(timestamp)) {
        output.push({ stream: type, text, timestamp });
        if (timestamp > traceEndTime) traceEndTime = timestamp;
      }
    }

    if (type === 'event' && pageEvents.length < MAX_PAGE_EVENTS) {
      const time = typeof evt.time === 'number' ? evt.time : evt.startTime;
      const pageEvent = typeof time === 'number' ? readPageEvent(evt.method, evt.params, time) : null;
      if (pageEvent) pageEvents.push(pageEvent);
    }

    if (type === 'event' && evt.method === 'pageError') {
      const entry = pageErrorEntry(evt.params, (evt.time as number) ?? 0);
      if (entry && typeof evt.pageId === 'string' && evt.pageId) entry.pageId = evt.pageId;
      if (entry) consoleEntries.push(entry);
    }

    if (type === 'event') {
      const method = evt.method as string;
      const eventData = evt.event as Record<string, unknown> | undefined;
      if (!eventData) continue;
      const timestamp = (evt.time as number) ?? (evt.startTime as number) ?? 0;

      if (method === 'console') {
        const text =
          (eventData.text as string) ??
          (Array.isArray(eventData.args) ? eventData.args.map((a: unknown) => String(a ?? '')).join(' ') : '');
        if (text) {
          consoleEntries.push({
            type: (eventData.type as string) || 'log',
            text,
            timestamp,
            location: eventData.location as string | undefined,
          });
        }
      }

      if (method === '__create__' || method === '__update__') {
        const url = eventData.url as string;
        if (url) {
          const existing = networkRequests.find((nr) => nr.url === url && nr.method === (eventData.method as string));
          if (existing) {
            if (eventData.response) {
              const resp = eventData.response as Record<string, unknown>;
              existing.statusCode = (resp.status as number) ?? (resp.statusCode as number);
              existing.endTime = timestamp;
            }
          } else {
            networkRequests.push({
              url,
              method: (eventData.method as string) || 'GET',
              statusCode:
                (eventData.statusCode as number) ??
                ((eventData.response as Record<string, unknown> | undefined)?.status as number | undefined),
              headers: eventData.headers as Record<string, string> | undefined,
              startTime: timestamp,
              endTime: timestamp,
            });
          }
        }
      }
    }
  }

  nameActions(actions);

  // Find the failing action: the one that raised the test's own error, then the
  // timeout fallback.
  let failingIndex = fatalActionIndex(actions, errors);
  let failingAction: TraceAction | null = failingIndex >= 0 ? actions[failingIndex]! : null;
  let timeoutFallback = false;

  // Timeout fallback: when no action has an error, the test was killed
  // mid-action. The interrupted action has no endTime and no error entry —
  // its log tail (e.g. "waiting for locator(…)") is the most diagnostic fact.
  if (!failingAction && actions.length > 0) {
    failingIndex = actions.length - 1;
    for (let i = actions.length - 1; i >= 0; i--) {
      if (actions[i]!.endTime == null && !actions[i]!.error) {
        failingIndex = i;
        break;
      }
    }
    failingAction = actions[failingIndex]!;
    timeoutFallback = true;
  }

  return {
    actions,
    consoleEntries,
    networkRequests,
    frameSnapshots,
    screencastFrames,
    contexts,
    errors,
    output,
    pageEvents,
    pageContexts,
    failingAction,
    failingActionIndex: failingAction ? failingIndex : -1,
    eventCount: events.length,
    timeoutFallback,
    traceEndTime,
  };
}

/** The naming fields a `before` or `action` event carries (`title`, `subtitle`, `group`, `stepId`), onto its action. */
function readNaming(evt: Record<string, unknown>, action: TraceAction): void {
  for (const key of ['title', 'subtitle', 'group', 'stepId'] as const) {
    const value = evt[key];
    if (typeof value === 'string' && value.trim()) action[key] = value;
  }
}

/** The longest label an action gets; a longer one is cut. */
const MAX_LABEL = 300;

/**
 * The name a reader knows an action by: a runner action's own title and subtitle (`Click getByRole('button')`); for a
 * library call, the title and subtitle of the runner action it ran for, else its own title, else the API name an
 * older trace records (`locator.click`), else its label as the video marks give it (`traceCallAction`), else its
 * protocol name (`Frame.click`). The text a fill or a typing writes, and anything shaped like a secret, is hidden, as
 * in every call title Piwi shows; a step of the test's own (`test.step`, a hook, a fixture) keeps its words.
 */
export function traceActionLabel(action: TraceAction, runner: TraceAction | undefined): string {
  const named = runner?.title ? runner : action.title ? action : undefined;
  const own = named
    ? stepLabel({ title: named.title!, subtitle: named.subtitle })
    : recordsApiName(action)
      ? action.apiName
      : (traceCallAction(action)?.label ?? action.apiName);
  const category = named?.class === 'Test' ? named.method : undefined;
  return hideSecretsInText(hideTypedStepTitle(own, category)).slice(0, MAX_LABEL);
}

/** Whether the trace recorded the action's API name (`locator.click`, before 1.5x), not only its class and method. */
function recordsApiName(action: TraceAction): boolean {
  const { apiName, method } = action;
  return apiName !== 'unknown' && apiName !== method && apiName !== `${action.class}.${method}`;
}

/**
 * Give every action its `label`, a library call reading the runner action it ran for: the one its `stepId` names,
 * else, from Playwright 1.65, the one that shares its `callId`, which becomes its `stepId`.
 */
function nameActions(actions: TraceAction[]): void {
  const runners = new Map(actions.filter((a) => a.class === 'Test').map((a) => [a.callId, a]));
  for (const action of actions) {
    if (action.class !== 'Test' && !action.stepId && runners.has(action.callId)) action.stepId = action.callId;
    action.label = traceActionLabel(action, action.stepId ? runners.get(action.stepId) : undefined);
  }
}

/** A `screencast-frame` event as a frame, or null when it names no image, no page or no time. */
function screencastFrameOf(evt: Record<string, unknown>): TraceScreencastFrame | null {
  const file =
    typeof evt.file === 'string' && evt.file
      ? evt.file
      : typeof evt.sha1 === 'string' && evt.sha1
        ? `resources/${evt.sha1}`
        : null;
  const { pageId, timestamp, width, height, frameSwapWallTime } = evt;
  if (!file || typeof pageId !== 'string' || typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null;
  return {
    pageId,
    file,
    width: typeof width === 'number' && width > 0 ? width : 0,
    height: typeof height === 'number' && height > 0 ? height : 0,
    timestamp,
    ...(typeof frameSwapWallTime === 'number' && Number.isFinite(frameSwapWallTime) ? { frameSwapWallTime } : {}),
  };
}

/** The first frame of a recorded stack, when it names a file and a line. */
function topFrame(stack: unknown): TraceSourceFrame | undefined {
  const frame = Array.isArray(stack) ? (stack[0] as Record<string, unknown> | undefined) : undefined;
  if (typeof frame?.file !== 'string' || typeof frame.line !== 'number') return undefined;
  return { file: frame.file, line: frame.line, column: typeof frame.column === 'number' ? frame.column : 0 };
}

/** The most frames of an inline stack an action keeps. */
const MAX_INLINE_FRAMES = 30;

/** The frames of a stack a `before` event records inline, as far as each names a file and a line. */
function stackFrames(stack: unknown): TraceSourceFrame[] {
  if (!Array.isArray(stack)) return [];
  const frames: TraceSourceFrame[] = [];
  for (const raw of stack.slice(0, MAX_INLINE_FRAMES) as Array<Record<string, unknown> | null>) {
    if (typeof raw?.file !== 'string' || typeof raw.line !== 'number') continue;
    const frame: TraceSourceFrame = {
      file: raw.file,
      line: raw.line,
      column: typeof raw.column === 'number' ? raw.column : 0,
    };
    if (typeof raw.function === 'string' && raw.function) frame.function = raw.function.slice(0, 200);
    frames.push(frame);
  }
  return frames;
}

/** The first line of an error message, without ANSI codes. */
function firstLine(message: string | undefined): string {
  return stripAnsi(message ?? '')
    .split('\n')[0]!
    .trim();
}

/**
 * The action that raised the error that stopped the test: the last runner action of the test body whose error is one
 * of the test's, when no runner action of the body but an attachment started after it ended and it is no soft
 * assertion (Playwright attaches its error context there); the innermost
 * errored action inside it with the same error. A failed soft assertion is followed by more of the body. -1 when the
 * body went on, or no body action raised one of the test's errors.
 */
function stoppingActionIndex(actions: readonly TraceAction[], errors: readonly TraceErrorEvent[]): number {
  const heads = new Set(errors.map((e) => firstLine(e.message)).filter(Boolean));
  const byId = new Map<string, TraceAction>();
  for (const a of actions) if (!byId.has(a.callId) || a.class === 'Test') byId.set(a.callId, a);
  const inHook = (action: TraceAction): boolean => {
    const seen = new Set<TraceAction>();
    for (
      let a: TraceAction | undefined = action;
      a && !seen.has(a);
      a = a.parentId ? byId.get(a.parentId) : undefined
    ) {
      seen.add(a);
      if (a.class === 'Test' && (a.method === 'hook' || a.method === 'fixture')) return true;
    }
    return false;
  };
  const body = actions.flatMap((a, i) => (a.class === 'Test' && !inHook(a) ? [i] : []));
  const raised = body.filter((i) => actions[i]!.error && heads.has(firstLine(actions[i]!.error!.message)));
  if (raised.length === 0) return -1;
  const last = actions[latestAction(actions, raised)]!;
  if (last.endTime === undefined || isSoftAssertionTitle(last.title)) return -1;
  if (body.some((i) => actions[i]!.method !== 'test.attach' && actions[i]!.startTime > last.endTime!)) return -1;
  const head = firstLine(last.error!.message);
  const same = actions.flatMap((a, i) =>
    a.error && firstLine(a.error.message) === head && (a === last || actionHolds(actions, last, a)) ? [i] : [],
  );
  return innermostAction(actions, same);
}

/**
 * The action that raised the test's own error. A run can hold several errored
 * actions: an error the test caught and went on from, a runner step around the
 * action that threw (it carries the same error), and the page-side twin of a
 * runner action (`Frame.expect`, which only says `Expect failed`). The action that
 * stopped the test wins, so after a failed soft assertion the error that ended the
 * test is the one named. Else the trace's test-level `error` events name the errors
 * the test ended with, in order: the action whose error reads the same first line
 * and was called where the event's stack points wins, then one that matches the
 * first line alone — the innermost of them, and the latest when several remain.
 * Without a match, the latest errored action, preferring the runner's `Test.*`
 * actions. -1 when no action errored.
 */
export function fatalActionIndex(actions: readonly TraceAction[], errors: readonly TraceErrorEvent[]): number {
  const errored = actions.flatMap((action, i) => (action.error ? [i] : []));
  if (errored.length === 0) return -1;
  const stopped = stoppingActionIndex(actions, errors);
  if (stopped >= 0) return stopped;
  const headOf = (i: number) => firstLine(actions[i]!.error!.message);
  for (const error of errors) {
    const head = firstLine(error.message);
    const frame = topFrame(error.stack);
    if (!head || !frame) continue;
    const thrownThere = errored.filter((i) => headOf(i) === head && sameCodeLocation(actions[i]!.location, frame));
    if (thrownThere.length > 0) return innermostAction(actions, thrownThere);
  }
  for (const error of errors) {
    const head = firstLine(error.message);
    const matching = errored.filter((i) => head && headOf(i) === head);
    if (matching.length > 0) return innermostAction(actions, matching);
  }
  const runner = errored.filter((i) => actions[i]!.class === 'Test');
  return latestAction(actions, runner.length > 0 ? runner : errored);
}

const actionsById = new WeakMap<readonly TraceAction[], Map<string, TraceAction>>();

/**
 * The action that captured the page under `callId`: its snapshots, screenshots, accessibility trees and pointer. A
 * runner action captures nothing itself: the library call it ran for did, which shares its id from Playwright 1.65 and
 * names it as its `stepId` before; of several such calls, the first that holds a screenshot, an accessibility tree or
 * a pointer. Any other id names one action.
 */
export function capturingAction(actions: readonly TraceAction[], callId: string): TraceAction | undefined {
  let runner: TraceAction | undefined;
  let ranFor: TraceAction | undefined;
  let captured: TraceAction | undefined;
  for (const action of actions) {
    if (action.class === 'Test') {
      if (action.callId === callId) runner ??= action;
    } else if (action.callId === callId) return action;
    else if (action.stepId === callId) {
      ranFor ??= action;
      if (!captured && holdsCapture(action)) captured = action;
    }
  }
  return captured ?? ranFor ?? runner;
}

/**
 * A frame snapshot's action and moment: from its own fields, else from its `<phase>@<callId>` name (`input@…` before
 * 1.63 is the `action` moment), or null for a snapshot of no moment.
 */
export function frameSnapshotMoment(snapshot: TraceFrameSnapshot): { callId: string; phase: SnapshotPhase } | null {
  const phase = snapshotPhase(snapshot as unknown as Record<string, unknown>);
  const name = snapshot.snapshotName ?? '';
  const callId = snapshot.callId ?? (name.indexOf('@') > 0 ? name.slice(name.indexOf('@') + 1) : '');
  return phase && callId ? { callId, phase } : null;
}

/**
 * The name of the page's own snapshot (its main frame's) of a moment of an action, from the first of `callIds` that
 * has one: a runner step's id, then the library calls it ran; undefined when none has one.
 */
export function momentSnapshotName(
  snapshots: readonly TraceFrameSnapshot[],
  callIds: readonly string[],
  phase: SnapshotPhase,
): string | undefined {
  for (const callId of callIds) {
    const found = snapshots.find((s) => {
      if (s.isMainFrame === false || !s.snapshotName) return false;
      const moment = frameSnapshotMoment(s);
      return moment?.phase === phase && moment.callId === callId;
    });
    if (found) return found.snapshotName;
  }
  return undefined;
}

/** The ids whose snapshots are an action's: its own, then, for a runner step, those of the library calls it ran. */
export function snapshotCallIds(actions: readonly TraceAction[], callId: string): string[] {
  const ids = new Set([callId]);
  for (const action of actions) if (action.class !== 'Test' && action.stepId === callId) ids.add(action.callId);
  return [...ids];
}

/** Whether an action holds a screenshot, an accessibility tree or a pointer of its own. */
function holdsCapture(action: TraceAction): boolean {
  return !!(
    action.screenshotBefore ||
    action.screenshotAfter ||
    action.ariaSnapshotBefore ||
    action.ariaSnapshotAfter ||
    action.point
  );
}

/**
 * Whether action `outer` holds action `inner`: `outer` is on `inner`'s runner
 * parent chain, or, when `inner` records no parent, `outer` is a runner action
 * whose time span contains it.
 */
export function actionHolds(actions: readonly TraceAction[], outer: TraceAction, inner: TraceAction): boolean {
  if (outer === inner) return false;
  if (inner.parentId) {
    let byId = actionsById.get(actions);
    if (!byId) {
      // A parent is a runner action: it wins over the library call that shares its id.
      byId = new Map();
      for (const a of actions) if (!byId.has(a.callId) || a.class === 'Test') byId.set(a.callId, a);
      actionsById.set(actions, byId);
    }
    for (let p = byId.get(inner.parentId); p; p = p.parentId ? byId.get(p.parentId) : undefined) {
      if (p === outer) return true;
    }
    return false;
  }
  return (
    outer.class === 'Test' &&
    outer.startTime <= inner.startTime &&
    (inner.endTime ?? Number.POSITIVE_INFINITY) <= (outer.endTime ?? Number.POSITIVE_INFINITY)
  );
}

/** The innermost of `indices` (one that holds none of the others), the latest when several are. */
function innermostAction(actions: readonly TraceAction[], indices: number[]): number {
  const leaves = indices.filter((i) => !indices.some((j) => actionHolds(actions, actions[i]!, actions[j]!)));
  return latestAction(actions, leaves.length > 0 ? leaves : indices);
}

/** The action of `indices` that started last, the later one in the list on a tie. */
function latestAction(actions: readonly TraceAction[], indices: number[]): number {
  return indices.reduce((best, i) => (actions[i]!.startTime >= actions[best]!.startTime ? i : best));
}

/**
 * The page-side action a runner action (`Test.*`) drove: the snapshots and the
 * aria and screen captures live on the library call (`Frame.click`,
 * `Frame.expect`), which runs inside the runner action's span. The last one
 * inside the span, an errored one first. Null for a library action, or when
 * none ran inside it.
 */
export function pageActionOf(parsed: Pick<ParsedTraceData, 'actions'>, action: TraceAction | null): TraceAction | null {
  if (!action || action.class !== 'Test') return null;
  const end = action.endTime ?? Number.POSITIVE_INFINITY;
  const inside = parsed.actions.filter(
    (a) =>
      a.class !== 'Test' &&
      a.startTime >= action.startTime - SPAN_TOLERANCE_MS &&
      (a.endTime ?? a.startTime) <= end + SPAN_TOLERANCE_MS,
  );
  const errored = inside.filter((a) => a.error);
  const pool = errored.length > 0 ? errored : inside;
  return pool[pool.length - 1] ?? null;
}

/** Slack for the rounding between the runner's clock readings and the library's. */
const SPAN_TOLERANCE_MS = 1;

/**
 * `after` events carry the failure either flat (`{ message, stack }`) or, in
 * some Playwright versions, nested one level (`{ error: { message, stack } }`).
 */
function unwrapAfterError(raw: unknown): { message?: string; stack?: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const outer = raw as Record<string, unknown>;
  if (typeof outer.message === 'string' || typeof outer.stack === 'string') {
    return outer as { message?: string; stack?: string };
  }
  const inner = outer.error;
  if (inner && typeof inner === 'object') {
    const e = inner as Record<string, unknown>;
    if (typeof e.message === 'string' || typeof e.stack === 'string') {
      return e as { message?: string; stack?: string };
    }
  }
  return undefined;
}
