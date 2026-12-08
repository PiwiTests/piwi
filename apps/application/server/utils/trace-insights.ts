/**
 * Node-free parsing of the trace streams the DOM-snapshot path ignores: the
 * `trace.stacks` call-stack index, the embedded source files (`src/{sha1}.{ext}`,
 * or `resources/src@{sha1}.txt` in older traces), and the HAR-like
 * `resource-snapshot` events in `*.network`.
 * Powers the "go deeper" evidence views (full call stack with source, full
 * network trace) and their AI-diagnosis sections. Like `trace-events.ts`, this
 * module must stay free of node imports so the browser demo can run the exact
 * same code over the committed demo trace — only ZIP inflation and resource
 * reads differ per runtime (see `TraceResourceReader`).
 */
import {
  capturingAction,
  pageActionOf,
  type ParsedTraceData,
  type TraceAction,
  type TraceScreencastFrame,
  type TraceSourceFrame,
} from './trace-events';
import {
  HIDDEN_VALUE,
  hideSecretsInError,
  hideSecretsInText,
  hideSecretsInUrl,
  isSecretName,
} from '@piwitests/core/mask';
import { maskSensitiveText } from './dom-snapshot-render';
import { stripAnsi } from '#shared/error-parse';
import { diffAriaSnapshots } from '#shared/page-diff';
import { wallClockOf } from '#shared/video-actions';
import type {
  TraceBodyResponse,
  TraceCallStackResponse,
  TraceFramePage,
  TraceFramesResponse,
  ServerLogEntry,
  ServerSpanEntry,
  TraceNetworkEntry,
  TraceNetworkResponse,
  TraceSocketMessage,
  TraceSnapshotPhase,
  TraceSnapshotsResponse,
  TraceSnapshotStep,
  TraceModel,
  TraceModelEvent,
  TraceStackFrame,
} from '../../types/api';
import type {
  TimelineTrace,
  TimelineTraceAction,
  TimelineTraceEvent,
  TimelineTraceEventKind,
} from '#shared/failure-timeline';
import { safeStorageSegment } from './sanitize-filename';
import { sanitizeUrl } from './sanitize';

/**
 * Reads one `resources/{name}` file of the trace — from the shared pool on the server, from the ZIP itself in the demo.
 * With `maxBytes`, a file larger than that is not read: null, its decompression stopped at that size.
 */
export type TraceResourceReader = (name: string, maxBytes?: number) => Promise<Uint8Array | null>;

/** Reads the source file a trace embeds for one path, by the hex SHA-1 of that absolute path; null when it has none. */
export type TraceSourceReader = (pathSha1: string) => Promise<Uint8Array | null>;

/**
 * The source reader of a trace, over both layouts Playwright writes: a
 * `src/{sha1}.{ext}` entry (1.63 and later, the extension the file's own) and
 * a `resources/src@{sha1}.txt` resource (earlier versions). `sourceNames` lists
 * the archive's `src/` entry names and `readSourceEntry` reads one of them. A
 * trace that holds `src/` entries holds no `src@` resource, so a file it does
 * not embed is read from nowhere else.
 */
export function traceSourceReader(
  sourceNames: Iterable<string>,
  readSourceEntry: (entryName: string) => Promise<Uint8Array | null>,
  readResource: TraceResourceReader,
): TraceSourceReader {
  const names = [...sourceNames];
  return async (pathSha1) => {
    const entry = names.find((name) => name === `src/${pathSha1}` || name.startsWith(`src/${pathSha1}.`));
    if (entry) return readSourceEntry(entry);
    return names.length > 0 ? null : readResource(`src@${pathSha1}.txt`);
  };
}

/** A stack frame as stored in `trace.stacks`: [fileIndex, line, column, functionName?]. */
export type RawStackFrame = [number, number, number, string?];

export interface TraceStacksIndex {
  /** Absolute file paths exactly as recorded on the machine that ran the tests. */
  files: string[];
  /** Normalized callId (`call@6`) → frames, innermost first. */
  byCallId: Map<string, RawStackFrame[]>;
}

/**
 * Parse one or more `*.stacks` JSON documents (`{ files, stacks: [[callId,
 * frames]] }`). Stack keys are numeric in modern traces (`6` for `call@6`) and
 * strings in older ones — both normalize to the event stream's `call@N` form.
 * Returns null when nothing parseable was found.
 */
export function parseStacksTexts(texts: string[]): TraceStacksIndex | null {
  const files: string[] = [];
  const byCallId = new Map<string, RawStackFrame[]>();

  for (const text of texts) {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      continue;
    }
    if (!doc || typeof doc !== 'object') continue;
    const docFiles = (doc as { files?: unknown }).files;
    const docStacks = (doc as { stacks?: unknown }).stacks;
    if (!Array.isArray(docFiles) || !Array.isArray(docStacks)) continue;

    // File indexes are per-document; offset them when merging several docs.
    const offset = files.length;
    files.push(...docFiles.map((f) => String(f)));

    for (const entry of docStacks) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [rawId, rawFrames] = entry as [unknown, unknown];
      if (!Array.isArray(rawFrames)) continue;
      const callId = typeof rawId === 'number' ? `call@${rawId}` : String(rawId);
      const frames: RawStackFrame[] = [];
      for (const frame of rawFrames) {
        if (!Array.isArray(frame) || frame.length < 3) continue;
        const [fileIdx, line, column, fn] = frame as [unknown, unknown, unknown, unknown];
        if (typeof fileIdx !== 'number' || typeof line !== 'number' || typeof column !== 'number') continue;
        frames.push([fileIdx + offset, line, column, typeof fn === 'string' ? fn : undefined]);
      }
      if (frames.length > 0 && !byCallId.has(callId)) byCallId.set(callId, frames);
    }
  }

  return byCallId.size > 0 || files.length > 0 ? { files, byCallId } : null;
}

/** Hex SHA-1 of a string — how Playwright names an embedded source: the SHA-1 of its absolute path. */
export async function sha1Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const DEFAULT_MAX_FRAMES = 50;
const DEFAULT_CONTEXT_LINES = 12;

export interface BuildCallStackOptions {
  /** The case's project-relative spec path (from the DB) — anchors abs-path → display-path derivation. */
  knownTestFilePath?: string | null;
  maxFrames?: number;
  contextLines?: number;
  /** The action whose stack to build, by its `callId`; the failing action's by default. */
  callId?: string;
}

/**
 * Build the full-call-stack view for the failing action. The stack itself
 * comes from `trace.stacks`; each distinct file's source is read by the SHA-1
 * of its absolute path through `readSource` — a miss (trace recorded with
 * `sources: false`, or the resource was pruned) degrades that frame to
 * `source: null`, never an error. When the failing action has no stack entry,
 * the nearest preceding action that has one is used (its `apiName` is
 * reported so the UI stays honest about whose stack it shows).
 */
export async function buildTraceCallStack(
  parsed: ParsedTraceData,
  stacks: TraceStacksIndex | null,
  readSource: TraceSourceReader,
  options: BuildCallStackOptions = {},
): Promise<TraceCallStackResponse> {
  if (!stacks || stacks.byCallId.size === 0) return { status: 'no-stacks' };

  const { action, frames: rawFrames } = options.callId
    ? stackOfAction(parsed, stacks, options.callId)
    : pickStackAction(parsed, stacks);
  if (!action || !rawFrames) return { status: 'no-stacks' };

  const maxFrames = options.maxFrames ?? DEFAULT_MAX_FRAMES;
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES;
  const kept = rawFrames.slice(0, maxFrames);

  // Derive the runner-side project root by locating the stack file that ends
  // with the spec path the reporter stored (project-relative). Every file
  // under that root gets a repo-relative display path and counts as
  // in-project (dependency dirs excepted).
  const known = normalizeSlashes(options.knownTestFilePath ?? '').replace(/^\.\//, '');
  const root = deriveProjectRoot(stacks.files, known);

  // Read each distinct file's embedded source once.
  const sourceByFile = new Map<string, string[] | null>();
  for (const [fileIdx] of kept) {
    const absPath = stacks.files[fileIdx];
    if (absPath === undefined || sourceByFile.has(absPath)) continue;
    const source = await readSource(await sha1Hex(absPath));
    sourceByFile.set(absPath, source ? decodeText(source).split('\n') : null);
  }

  const frames: TraceStackFrame[] = [];
  for (const [fileIdx, line, column, functionName] of kept) {
    const absPath = stacks.files[fileIdx];
    if (absPath === undefined) continue;
    const { file: display, inProject, absFile } = displayPathOf(absPath, root, known);

    const allLines = sourceByFile.get(absPath) ?? null;
    let source: TraceStackFrame['source'] = null;
    if (allLines && line >= 1 && line <= allLines.length) {
      const startLine = Math.max(1, line - contextLines);
      const endLine = Math.min(allLines.length, line + contextLines);
      source = { startLine, lines: allLines.slice(startLine - 1, endLine), totalLines: allLines.length };
    }

    frames.push({
      file: display,
      absFile,
      line,
      column,
      functionName,
      inProject,
      source,
    });
  }

  if (frames.length === 0) return { status: 'no-stacks' };
  return {
    status: 'ok',
    frames,
    hasSources: frames.some((f) => f.source),
    apiName: action.apiName,
    title: action.label ?? action.apiName,
    errorMessage: action.error?.message ? hideSecretsInError(stripAnsi(action.error.message)).slice(0, 500) : undefined,
  };
}

/**
 * The runner-side project root: the prefix of a stack file path that, stripped,
 * leaves the reporter's project-relative spec path. Null when the paths are
 * already relative or the spec file is not among them.
 */
function deriveProjectRoot(files: string[], known: string): string | null {
  if (!known) return null;
  for (const file of files) {
    const norm = normalizeSlashes(file);
    if (norm === known) return null; // already relative — nothing to strip
    if (norm.endsWith(`/${known}`)) return norm.slice(0, norm.length - known.length);
  }
  return null;
}

/** A stack file's repo-relative display path and whether it counts as in-project. */
function displayPathOf(
  absPath: string,
  root: string | null,
  known: string,
): { file: string; inProject: boolean; absFile: string | undefined } {
  const norm = normalizeSlashes(absPath);
  let display: string;
  let inProject: boolean;
  if (root && norm.startsWith(root)) {
    display = norm.slice(root.length);
    inProject = !display.includes('node_modules/');
  } else if (norm === known && known) {
    display = norm;
    inProject = true;
  } else {
    display = shortenPath(norm);
    inProject = !norm.includes('node_modules/') && !root;
  }
  return { file: display, inProject, absFile: norm === display ? undefined : norm };
}

/**
 * Each runner action's library call with a stack in the `.stacks` file: the first that ran for it. A runner action
 * records its own stack inline, a library call in the `.stacks` file.
 */
function libraryTwins(parsed: ParsedTraceData, stacks: TraceStacksIndex | null): Map<string, string> {
  const twins = new Map<string, string>();
  if (!stacks) return twins;
  for (const a of parsed.actions) {
    if (a.stepId && a.stepId !== a.callId && !twins.has(a.stepId) && stacks.byCallId.get(a.callId)?.length) {
      twins.set(a.stepId, a.callId);
    }
  }
  return twins;
}

/**
 * The model's actions, in order, each with when it started and its call stack as lightweight display frames (no
 * source windows): what the failure timeline joins its steps to (`joinStepsToActions`). An action's frames are its
 * own in the `.stacks` file, else those of the library call that ran for it, else the stack it recorded inline.
 */
export function buildTimelineTraceActions(
  parsed: ParsedTraceData | null,
  stacks: TraceStacksIndex | null,
  model: TraceModel | null,
  options: { knownTestFilePath?: string | null } = {},
): TimelineTraceAction[] {
  if (!parsed || !model) return [];
  const known = normalizeSlashes(options.knownTestFilePath ?? '').replace(/^\.\//, '');
  const inlineOf = new Map<string, TraceSourceFrame[]>();
  for (const a of parsed.actions) {
    if (a.inlineStack?.length && !inlineOf.has(a.callId)) inlineOf.set(a.callId, a.inlineStack);
  }
  const inlineFiles = [...inlineOf.values()].flatMap((frames) => frames.map((f) => f.file));
  const root = deriveProjectRoot([...(stacks?.files ?? []), ...inlineFiles], known);
  const twins = libraryTwins(parsed, stacks);
  return model.actions.map((action) => {
    const own = stacks?.byCallId.get(action.id);
    const twin = twins.get(action.id);
    const raw = own?.length ? own : twin ? stacks?.byCallId.get(twin) : undefined;
    const recorded = raw?.length
      ? raw.flatMap(([fileIdx, line, , functionName]) => {
          const file = stacks!.files[fileIdx];
          return file === undefined ? [] : [{ file, line, function: functionName }];
        })
      : (inlineOf.get(action.id) ?? []);
    const frames: NonNullable<TimelineTraceAction['frames']> = recorded.map((frame) => {
      const { file, inProject } = displayPathOf(frame.file, root, known);
      return { file, line: frame.line, function: frame.function ?? null, inProject };
    });
    return {
      id: action.id,
      title: action.title,
      kind: action.kind,
      start: action.start,
      location: action.location ?? null,
      ...(frames.length > 0 ? { frames } : {}),
      ...(action.retriedAt?.length ? { retriedAt: action.retriedAt } : {}),
    };
  });
}

/** The kinds of the trace model's events the timeline's axis places; console messages come from the execution's own. */
const TIMELINE_EVENT_KINDS: ReadonlySet<TraceModelEvent['kind']> = new Set<TimelineTraceEventKind>([
  'navigation',
  'page-open',
  'page-close',
  'download',
  'dialog',
  'stdout',
  'stderr',
]);

/**
 * What the timeline reads of a trace (`TimelineTrace`): its start, its actions (`buildTimelineTraceActions`), and the
 * events of its model the axis places, each by its index in the model's events and its page by its number.
 */
export function buildTimelineTrace(
  parsed: ParsedTraceData | null,
  stacks: TraceStacksIndex | null,
  model: TraceModel | null,
  options: { knownTestFilePath?: string | null } = {},
): TimelineTrace | null {
  if (!parsed || !model) return null;
  const numbers = new Map(model.pages.map((page, i) => [page.id, i + 1]));
  const events: TimelineTraceEvent[] = [];
  model.events.forEach((event, index) => {
    if (!TIMELINE_EVENT_KINDS.has(event.kind)) return;
    const page = event.pageId ? numbers.get(event.pageId) : undefined;
    events.push({
      index,
      kind: event.kind as TimelineTraceEventKind,
      at: event.at,
      text: event.text,
      ...(page ? { page } : {}),
      ...(event.status !== undefined ? { status: event.status } : {}),
      ...(event.dialogType ? { dialogType: event.dialogType } : {}),
    });
  });
  return { start: model.start, actions: buildTimelineTraceActions(parsed, stacks, model, options), events };
}

/**
 * One action's stack: its own frames, else, for a runner action, those of the library call that ran for it (the
 * runner records its stack inline, the library in `.stacks`).
 */
function stackOfAction(
  parsed: ParsedTraceData,
  stacks: TraceStacksIndex,
  callId: string,
): { action: TraceAction | null; frames: RawStackFrame[] | null } {
  const action = parsed.actions.find((a) => a.callId === callId) ?? null;
  if (!action) return { action: null, frames: null };
  const own = stacks.byCallId.get(callId);
  if (own?.length) return { action, frames: own };
  const twin = libraryTwins(parsed, stacks).get(callId);
  return { action, frames: twin ? stacks.byCallId.get(twin)! : null };
}

/**
 * The failing action's stack, else the stack of the page-side action it drove
 * (a runner action records none), else the nearest preceding action that has one.
 */
function pickStackAction(
  parsed: ParsedTraceData,
  stacks: TraceStacksIndex,
): { action: TraceAction | null; frames: RawStackFrame[] | null } {
  const failing = parsed.failingAction;
  const ownFrames = failing ? stacks.byCallId.get(failing.callId) : undefined;
  if (failing && ownFrames?.length) return { action: failing, frames: ownFrames };
  const pageAction = pageActionOf(parsed, failing);
  const pageFrames = pageAction ? stacks.byCallId.get(pageAction.callId) : undefined;
  if (pageAction && pageFrames?.length) return { action: pageAction, frames: pageFrames };
  const fromIndex = parsed.failingActionIndex >= 0 ? parsed.failingActionIndex : parsed.actions.length - 1;
  for (let i = fromIndex; i >= 0; i--) {
    const action = parsed.actions[i];
    if (!action) continue;
    const frames = stacks.byCallId.get(action.callId);
    if (frames?.length) return { action, frames };
  }
  return { action: null, frames: null };
}

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, '/');
}

/** Keep the tail of an out-of-project path readable without leaking the whole machine layout. */
function shortenPath(path: string): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 4) return path;
  return `…/${parts.slice(-4).join('/')}`;
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

// ---------------------------------------------------------------------------
// Network (`*.network` resource-snapshot events)
// ---------------------------------------------------------------------------

interface HarHeader {
  name?: unknown;
  value?: unknown;
}

/** The `snapshot` payload of one `resource-snapshot` line — HAR entry shaped. */
export interface TraceResourceSnapshot {
  startedDateTime?: string;
  time?: number;
  request?: {
    method?: string;
    url?: string;
    headers?: HarHeader[];
    bodySize?: number;
    postData?: { mimeType?: string; text?: string; _sha1?: string; _file?: string };
  };
  response?: {
    status?: number;
    statusText?: string;
    headers?: HarHeader[];
    bodySize?: number;
    content?: { size?: number; mimeType?: string; _sha1?: string; _file?: string };
    _transferSize?: number;
    _failureText?: string;
  };
  timings?: { dns?: number; connect?: number; ssl?: number; send?: number; wait?: number; receive?: number };
  serverIPAddress?: string;
  _monotonicTime?: number;
  _resourceType?: string;
  _failureText?: string;
  /** The page that made the request; absent for a request of the test's API client. */
  pageref?: string;
  /** The frame that made the request. */
  _frameref?: string;
  /** The test's API client that made the request (`APIRequestContext`); absent for a page's. */
  _apiRequestRef?: string;
  /** What the test's own route did with the request. */
  _wasFulfilled?: boolean;
  _wasContinued?: boolean;
  _wasAborted?: boolean;
}

/** Parse `*.network` JSONL texts into their raw HAR-like snapshots (order preserved). */
export function parseNetworkTexts(texts: string[]): TraceResourceSnapshot[] {
  const snapshots: TraceResourceSnapshot[] = [];
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (!line) continue;
      let evt: unknown;
      try {
        evt = JSON.parse(line);
      } catch {
        continue;
      }
      if (!evt || typeof evt !== 'object') continue;
      const { type, snapshot } = evt as { type?: unknown; snapshot?: unknown };
      if (type === 'resource-snapshot' && snapshot && typeof snapshot === 'object') {
        snapshots.push(snapshot as TraceResourceSnapshot);
      }
    }
  }
  return snapshots;
}

/**
 * The stored resource name a network body carrier (`response.content` or
 * `request.postData`) points at, or null when it holds none. Older v8 traces
 * carry the bare content hash as `_sha1`; v9 traces (Playwright 1.63+) renamed
 * it to `_file` and prefix it with `resources/`. Stripping that prefix yields
 * the same bare name both readers key on (`project-<id>/trace-resources/<name>`
 * in the server pool, `resources/<name>` in the demo ZIP), so this normalizes
 * both spellings, exactly like `trace-events.ts` does for DOM-snapshot assets.
 */
function resourceBodyName(carrier: { _sha1?: string; _file?: string } | undefined): string | null {
  if (carrier?._sha1) return safeStorageSegment(carrier._sha1);
  if (carrier?._file) return safeStorageSegment(carrier._file.replace(/^resources\//, ''));
  return null;
}

/**
 * Header names whose values are always replaced with `[masked]`. A broader
 * name heuristic below catches custom variants (`x-anything-token`, …);
 * over-masking is deliberate — surviving values still pass
 * {@link maskSensitiveText}.
 */
export const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-session-id',
  'x-amz-security-token',
  'x-goog-api-key',
]);

const SENSITIVE_HEADER_NAME_RE = /token|secret|session|auth|cookie|api-?key/i;
const MAX_HEADERS = 50;
const MAX_HEADER_VALUE_CHARS = 2000;
const MAX_URL_CHARS = 2048;
const MAX_POST_DATA_CHARS = 2000;

/**
 * Mask sensitive header values and cap list/value sizes. Every other value has its credentials hidden as the trace
 * model hides them (`hideSecretsInText`: a `Referer`'s or a `Location`'s query, a URL's password).
 */
export function maskHeaders(headers: HarHeader[] | undefined): Array<{ name: string; value: string }> {
  if (!Array.isArray(headers)) return [];
  return headers.slice(0, MAX_HEADERS).map((h) => {
    const name = String(h?.name ?? '');
    const rawValue = String(h?.value ?? '');
    const masked =
      SENSITIVE_HEADERS.has(name.toLowerCase()) || SENSITIVE_HEADER_NAME_RE.test(name)
        ? '[masked]'
        : hideSecretsInText(maskSensitiveText(rawValue));
    return { name, value: capChars(masked, MAX_HEADER_VALUE_CHARS) };
  });
}

/** A request's address with its token-shaped strings masked and its credentials hidden (`hideSecretsInUrl`), capped. */
function maskRequestUrl(url: string): string {
  return capChars(hideSecretsInUrl(maskSensitiveText(url)), MAX_URL_CHARS);
}

/** How far past a body's cap its text is read for credentials, so one the cap cuts is still hidden whole. */
const BODY_SECRET_MARGIN = 2_000;

/** A body that reads as a form's fields whatever its content type: `name=value` pairs joined by `&`, nothing else. */
const FORM_FIELDS_RE = /^[^=&\s]{1,256}=[^&\s]*(?:&[^=&\s]{1,256}=[^&\s]*)*$/;

/** A multipart part's name, on its `Content-Disposition` line. */
const PART_NAME_RE = /^content-disposition:[^"\n]*\bname="([^"\n]{0,256})"/i;

/**
 * A string argument of a GraphQL query, `name: "value"`: as written (`application/graphql`), and with its quotes escaped
 * inside a JSON body's `query` (`name: \"value\"`).
 */
const GRAPHQL_ARGUMENT_RE = /\b([A-Za-z_]\w{0,255})(\s*:\s*")((?:[^"\\\n]|\\.)*)"/g;
const ESCAPED_GRAPHQL_ARGUMENT_RE = /\b([A-Za-z_]\w{0,255})(\s*:\s*\\")((?:[^"\\]|\\\\|\\[^"\\])*)\\"/g;

/** The value of each part of a multipart body whose field is named like a credential, hidden line by line. */
function hideMultipartFields(text: string): string {
  if (!/content-disposition:/i.test(text)) return text;
  let inBody = false;
  let secret = false;
  return text
    .split('\n')
    .map((line) => {
      const bare = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (bare.startsWith('--')) {
        inBody = false;
        secret = false;
        return line;
      }
      if (!inBody) {
        const name = PART_NAME_RE.exec(bare);
        if (name) secret = isSecretName(name[1]!);
        if (!bare) inBody = true;
        return line;
      }
      return secret && bare ? `${HIDDEN_VALUE}${line.slice(bare.length)}` : line;
    })
    .join('\n');
}

/** Each string argument of a GraphQL query named like a credential, hidden. */
function hideGraphqlArguments(text: string): string {
  const hide = (close: string) => (all: string, name: string, before: string) =>
    isSecretName(name) ? `${name}${before}${HIDDEN_VALUE}${close}` : all;
  return text.replace(GRAPHQL_ARGUMENT_RE, hide('"')).replace(ESCAPED_GRAPHQL_ARGUMENT_RE, hide('\\"'));
}

/**
 * Mask token-shaped strings in a body preview, hide its credentials and cap its length. The credentials hidden are
 * those `hideSecretsInText` finds, a form's fields named like one (`mimeType` `application/x-www-form-urlencoded`, or a
 * body that reads as one whatever its type), a multipart part's and a GraphQL query's string argument.
 */
export function maskBodyText(
  text: string,
  capCharsAt: number,
  mimeType?: string,
): { content: string; truncated: boolean } {
  const read = capCharsAt > 0 ? text.slice(0, capCharsAt + BODY_SECRET_MARGIN) : text;
  const masked = hideGraphqlArguments(hideMultipartFields(maskSensitiveText(read)));
  const hidden =
    /x-www-form-urlencoded/i.test(mimeType ?? '') || FORM_FIELDS_RE.test(masked.trim())
      ? hideSecretsInText(`&${masked}`).slice(1)
      : hideSecretsInText(masked);
  if (capCharsAt > 0 && (hidden.length > capCharsAt || read.length < text.length)) {
    return { content: hidden.slice(0, capCharsAt), truncated: true };
  }
  return { content: hidden, truncated: false };
}

function capChars(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

const TRACE_NETWORK_MAX_ENTRIES = 500;
/** Requests starting up to this long before the failing action still count as "during failure". */
const FAILURE_WINDOW_LEAD_MS = 1000;

/** The most messages a WebSocket's entry lists, and the most of one message's text it shows. */
export const TRACE_SOCKET_MAX_MESSAGES = 200;
const MAX_SOCKET_TEXT_CHARS = 500;
/** The most WebSockets whose messages a request list reads, and the largest messages file it reads. */
const MAX_SOCKETS_READ = 20;
const MAX_SOCKET_FILE_BYTES = 2 * 1024 * 1024;
/**
 * How far apart a captured request's start and the trace's may be for the two to be one request: both read the
 * request's wall time from Playwright, so they differ by rounding alone.
 */
const CAPTURED_MATCH_MS = 50;

/** A request the capture fixtures recorded (a `network_requests` row), with what its backend logged. */
export interface CapturedRequestEvidence {
  method: string;
  /** Its address as stored: scheme, host and path (`sanitizeUrl`). */
  url: string | null;
  startTime: number | null;
  serverLogs: unknown;
  serverTraces: unknown;
}

export interface BuildNetworkOptions {
  maxEntries?: number;
  /** The WebSockets' messages, by their messages file (`readSocketMessages`); without it, none is listed. */
  socketMessages?: ReadonlyMap<string, SocketMessages>;
  /** The requests the capture fixtures recorded, whose backend logs and spans join the trace's. */
  captured?: readonly CapturedRequestEvidence[];
  /** The request bodies the trace keeps in a resource, by its name (`readRequestBodies`); without it, none is shown. */
  requestBodies?: ReadonlyMap<string, string>;
}

/** The most request bodies a request list reads from the trace's resources, and the largest one it reads. */
const MAX_REQUEST_BODIES_READ = 100;
const MAX_REQUEST_BODY_FILE_BYTES = 1024 * 1024;

/** The content types of a request body shown as text; a body with none is shown when it reads as text. */
const TEXT_REQUEST_BODY_MIME_RE = /^text\/|json|xml|javascript|graphql|x-www-form-urlencoded|multipart\/form-data/i;

/** How much of a request body is kept: what `maskBodyText` reads of it, and one more character to tell it was cut. */
const KEPT_REQUEST_BODY_CHARS = MAX_POST_DATA_CHARS + BODY_SECRET_MARGIN + 1;

/**
 * The resource a request's body is kept in when the trace holds no text for it inline (`postData._file`, as Playwright
 * 1.65 records every request body; `_sha1` in older traces); null for any other request, or a body of a content type
 * that is not text.
 */
function requestBodyFile(snapshot: TraceResourceSnapshot): string | null {
  const postData = snapshot.request?.postData;
  if (!postData || postData.text) return null;
  if (postData.mimeType && !TEXT_REQUEST_BODY_MIME_RE.test(postData.mimeType)) return null;
  return resourceBodyName(postData);
}

/**
 * The request bodies a request list shows that the trace keeps in a resource (`requestBodyFile`), by resource name:
 * at most `MAX_REQUEST_BODIES_READ`, each one stored no larger than `MAX_REQUEST_BODY_FILE_BYTES` (a larger one is not
 * read) and holding UTF-8 text without a NUL, kept as far as `maskBodyText` reads it (`requestBodyText`). Node-free, so
 * the server and the demo read them alike.
 */
export async function readRequestBodies(
  snapshots: readonly TraceResourceSnapshot[],
  readResource: TraceResourceReader,
): Promise<Map<string, string>> {
  const read = new Map<string, string>();
  const tried = new Set<string>();
  for (const snapshot of snapshots) {
    const name = requestBodyFile(snapshot);
    if (!name || tried.has(name)) continue;
    if (tried.size >= MAX_REQUEST_BODIES_READ) break;
    tried.add(name);
    const bytes = await readResource(name, MAX_REQUEST_BODY_FILE_BYTES);
    if (!bytes || bytes.byteLength > MAX_REQUEST_BODY_FILE_BYTES) continue;
    const text = requestBodyText(bytes);
    if (text) read.set(name, text);
  }
  return read;
}

/**
 * The start of a request body as text, `KEPT_REQUEST_BODY_CHARS` at most; null when it is not UTF-8 or holds a NUL.
 * Only the bytes those characters can take are decoded, so the string kept holds nothing of the rest.
 */
function requestBodyText(bytes: Uint8Array): string | null {
  // A character takes four bytes of UTF-8 at most; one cut short at the end waits for bytes that never come.
  const head = bytes.subarray(0, KEPT_REQUEST_BODY_CHARS * 4);
  if (head.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: head.byteLength < bytes.byteLength });
  } catch {
    return null;
  }
  return text.length > KEPT_REQUEST_BODY_CHARS ? text.slice(0, KEPT_REQUEST_BODY_CHARS) : text;
}

/** A WebSocket's first messages, each at its offset in ms from the socket's start, and how many it exchanged. */
export interface SocketMessages {
  messages: Array<Omit<TraceSocketMessage, 'at'> & { offset: number }>;
  count: number;
}

/** The resource names of the WebSockets' messages files a request list reads, at most `MAX_SOCKETS_READ`. */
export function socketMessageFiles(snapshots: readonly TraceResourceSnapshot[]): string[] {
  const names: string[] = [];
  for (const snapshot of snapshots) {
    if (names.length >= MAX_SOCKETS_READ) break;
    if (snapshot._resourceType !== 'websocket') continue;
    const name = resourceBodyName(snapshot.response?.content);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * The messages of the WebSockets a request list shows (`socketMessageFiles`), by their messages file: each file read
 * only up to `MAX_SOCKET_FILE_BYTES` (a larger one is left out), and kept as its first messages, masked, never whole.
 * Node-free, so the server and the demo read them alike.
 */
export async function readSocketMessages(
  snapshots: readonly TraceResourceSnapshot[],
  readResource: TraceResourceReader,
): Promise<Map<string, SocketMessages>> {
  const read = new Map<string, SocketMessages>();
  const files = new Set(socketMessageFiles(snapshots));
  for (const snapshot of snapshots) {
    const name = snapshot._resourceType === 'websocket' ? resourceBodyName(snapshot.response?.content) : null;
    if (!name || !files.has(name) || read.has(name)) continue;
    const bytes = await readResource(name, MAX_SOCKET_FILE_BYTES);
    if (!bytes || bytes.byteLength > MAX_SOCKET_FILE_BYTES) continue;
    const started = snapshot.startedDateTime ? Date.parse(snapshot.startedDateTime) : Number.NaN;
    read.set(name, socketMessages(new TextDecoder().decode(bytes), started));
  }
  return read;
}

/** A line `name:value` of a text frame: a STOMP frame's `passcode:…`, a block of headers. */
const LABELED_LINE_RE = /^([A-Za-z][\w-]*):([^\r\n]*)$/gm;
/** A JSON field inside a JSON string, its quotes escaped: `"identifier":"{\"token\":\"…\"}"`. */
const ESCAPED_JSON_FIELD_RE = /\\"([\w-]+)\\"(\s*:\s*)\\"((?:[^"\\]|\\(?!"))*)\\"/g;

/** Whether a label in a message names a credential, as a field, a query parameter or a header would. */
function secretLabel(name: string): boolean {
  return (
    isSecretName(name) ||
    SENSITIVE_HEADERS.has(name.toLowerCase()) ||
    SENSITIVE_HEADER_NAME_RE.test(name) ||
    /pass/i.test(name)
  );
}

/**
 * A text message as a request list shows it: cut, a labeled line's value hidden when its label names a credential, a
 * JSON field's inside a JSON string too, then the rest read as a body (`maskBodyText`), a form's fields included.
 */
function maskSocketText(data: string): string {
  const read = data.slice(0, MAX_SOCKET_TEXT_CHARS + BODY_SECRET_MARGIN);
  const labeled = read
    .replace(LABELED_LINE_RE, (line, name: string) => (secretLabel(name) ? `${name}:${HIDDEN_VALUE}` : line))
    .replace(ESCAPED_JSON_FIELD_RE, (field, name: string, colon: string) =>
      secretLabel(name) ? `\\"${name}\\"${colon}\\"${HIDDEN_VALUE}\\"` : field,
    );
  const shown = maskBodyText(labeled, MAX_SOCKET_TEXT_CHARS, 'application/x-www-form-urlencoded');
  return shown.truncated || read.length < data.length
    ? `${shown.content.slice(0, MAX_SOCKET_TEXT_CHARS)}…`
    : shown.content;
}

/** The size in bytes of a binary message, from its base64 text. */
function base64Bytes(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

/**
 * A WebSocket's messages from its messages file (one JSON object a line: `send` or `receive`, its epoch `time`, its
 * `opcode`, 2 for binary, and its `data`), each at its offset from the socket's `startedEpoch`: its first
 * `TRACE_SOCKET_MAX_MESSAGES`, a text masked (`maskSocketText`), a binary one by its size, and the count of them all.
 */
function socketMessages(text: string, startedEpoch: number): SocketMessages {
  const messages: SocketMessages['messages'] = [];
  let count = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let raw: { type?: unknown; time?: unknown; opcode?: unknown; data?: unknown };
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (raw?.type !== 'send' && raw?.type !== 'receive') continue;
    count++;
    if (messages.length >= TRACE_SOCKET_MAX_MESSAGES) continue;
    const offset = typeof raw.time === 'number' && Number.isFinite(startedEpoch) ? raw.time - startedEpoch : 0;
    const data = typeof raw.data === 'string' ? raw.data : '';
    messages.push({
      offset: Math.max(0, offset),
      direction: raw.type === 'send' ? 'sent' : 'received',
      ...(raw.opcode === 2 ? { bytes: base64Bytes(data) } : { text: maskSocketText(data) }),
    });
  }
  return { messages, count };
}

/**
 * Finds the captured request a trace's request is: the same method and address (as stored) and the nearest start
 * within `CAPTURED_MATCH_MS`, each captured request matched once.
 */
function capturedMatcher(
  captured: readonly CapturedRequestEvidence[],
): (method: string, url: string, startedEpoch: number) => CapturedRequestEvidence | null {
  const used = new Set<CapturedRequestEvidence>();
  return (method, url, startedEpoch) => {
    if (!Number.isFinite(startedEpoch)) return null;
    const stored = sanitizeUrl(url);
    let best: CapturedRequestEvidence | null = null;
    let gap = Number.POSITIVE_INFINITY;
    for (const row of captured) {
      if (used.has(row) || row.method !== method || row.url !== stored || row.startTime == null) continue;
      const apart = Math.abs(row.startTime - startedEpoch);
      if (apart <= CAPTURED_MATCH_MS && apart < gap) {
        best = row;
        gap = apart;
      }
    }
    if (best) used.add(best);
    return best;
  };
}

/** What a captured request's backend logged, when it logged anything. */
function capturedEvidence(row: CapturedRequestEvidence | null): Pick<TraceNetworkEntry, 'serverLogs' | 'serverTraces'> {
  if (!row) return {};
  const logs = Array.isArray(row.serverLogs) && row.serverLogs.length ? (row.serverLogs as ServerLogEntry[]) : null;
  const spans =
    Array.isArray(row.serverTraces) && row.serverTraces.length ? (row.serverTraces as ServerSpanEntry[]) : null;
  return { ...(logs ? { serverLogs: logs } : {}), ...(spans ? { serverTraces: spans } : {}) };
}

/** What the test's own route did with a request, as the trace recorded it. */
function routeOutcome(snapshot: TraceResourceSnapshot): TraceNetworkEntry['route'] {
  if (snapshot._wasFulfilled) return 'fulfilled';
  if (snapshot._wasAborted) return 'aborted';
  if (snapshot._wasContinued) return 'continued';
  return undefined;
}

/**
 * Turn raw resource-snapshots into the chronological network-trace response:
 * relative waterfall timeline, timing phases, masked headers, failure-window
 * correlation and body-preview pointers. `_monotonicTime` shares the clock
 * with action start/end times; when any entry lacks it the timeline falls
 * back to `startedDateTime` deltas and failure correlation is skipped (wall
 * clock and monotonic time cannot be mixed).
 */
export function buildTraceNetwork(
  parsed: ParsedTraceData | null,
  snapshots: TraceResourceSnapshot[],
  options: BuildNetworkOptions = {},
): TraceNetworkResponse {
  if (snapshots.length === 0) return { status: 'empty' };

  const monotonic = snapshots.every((s) => typeof s._monotonicTime === 'number');
  const startOf = (s: TraceResourceSnapshot): number => {
    if (monotonic) return s._monotonicTime!;
    const parsedDate = s.startedDateTime ? Date.parse(s.startedDateTime) : Number.NaN;
    return Number.isFinite(parsedDate) ? parsedDate : 0;
  };

  const ordered = snapshots.map((s) => ({ snapshot: s, absStart: startOf(s) })).sort((a, b) => a.absStart - b.absStart);
  const timelineStart = ordered[0]!.absStart;

  const failingAction = parsed?.failingAction ?? null;
  const windowStartAbs = monotonic && failingAction ? failingAction.startTime - FAILURE_WINDOW_LEAD_MS : null;
  const windowEndAbs =
    monotonic && failingAction
      ? (failingAction.endTime ?? (parsed!.traceEndTime > failingAction.startTime ? parsed!.traceEndTime : null))
      : null;

  const maxEntries = options.maxEntries ?? TRACE_NETWORK_MAX_ENTRIES;
  const truncated = ordered.length > maxEntries;
  const kept = ordered.slice(0, maxEntries);

  const matchCaptured = options.captured?.length ? capturedMatcher(options.captured) : null;
  const requests: TraceNetworkEntry[] = kept.map(({ snapshot, absStart }, index) => {
    const request = snapshot.request ?? {};
    const response = snapshot.response ?? {};
    const content = response.content ?? {};
    const start = Math.max(0, absStart - timelineStart);
    const duration = Math.max(0, snapshot.time ?? 0);
    const status = typeof response.status === 'number' ? response.status : 0;
    const failureText = snapshot._failureText ?? response._failureText;
    const inWindow =
      windowStartAbs != null &&
      absStart <= (windowEndAbs ?? Number.POSITIVE_INFINITY) &&
      absStart + duration >= windowStartAbs;

    const isSocket = snapshot._resourceType === 'websocket';
    const bodySha1 = isSocket ? undefined : resourceBodyName(content);
    const bodyFile = requestBodyFile(snapshot);
    const postDataText = request.postData?.text || (bodyFile ? options.requestBodies?.get(bodyFile) : undefined);
    const startedEpoch = snapshot.startedDateTime ? Date.parse(snapshot.startedDateTime) : Number.NaN;
    const messagesFile = isSocket ? resourceBodyName(content) : undefined;
    const socket = messagesFile ? options.socketMessages?.get(messagesFile) : undefined;
    const messagesSkipped = !!messagesFile && !!options.socketMessages && !socket;
    const route = routeOutcome(snapshot);
    const capturedRow = matchCaptured ? matchCaptured(request.method ?? 'GET', request.url ?? '', startedEpoch) : null;

    return {
      index,
      method: request.method ?? 'GET',
      url: maskRequestUrl(request.url ?? ''),
      status,
      statusText: response.statusText || undefined,
      failureText: failureText || undefined,
      resourceType: snapshot._resourceType ?? inferResourceType(content.mimeType),
      mimeType: content.mimeType,
      requestHeaders: maskHeaders(request.headers),
      responseHeaders: maskHeaders(response.headers),
      requestBodySize: nonNegative(request.bodySize),
      responseBodySize: nonNegative(content.size) ?? nonNegative(response.bodySize),
      transferSize: nonNegative(response._transferSize),
      start,
      duration,
      timings: snapshot.timings,
      duringFailure: inWindow,
      failed: status >= 400 || status <= 0,
      bodySha1,
      bodyPreviewable: !!bodySha1,
      requestPostData: postDataText
        ? maskBodyText(postDataText, MAX_POST_DATA_CHARS, request.postData?.mimeType).content
        : null,
      ...(typeof snapshot.pageref === 'string' && snapshot.pageref ? { pageId: snapshot.pageref } : {}),
      ...(snapshot._apiRequestRef ? { api: true } : {}),
      ...(route ? { route } : {}),
      ...(Number.isFinite(startedEpoch) ? { startedDateTime: snapshot.startedDateTime } : {}),
      ...(socket
        ? {
            messages: socket.messages.map(({ offset, ...message }) => ({ ...message, at: start + offset })),
            messageCount: socket.count,
          }
        : {}),
      ...(messagesSkipped ? { messagesSkipped: true } : {}),
      ...capturedEvidence(capturedRow),
    };
  });

  const timelineDuration = requests.reduce(
    (max, r) => Math.max(max, r.start + r.duration, r.messages?.at(-1)?.at ?? 0),
    0,
  );
  const failingWindow =
    windowStartAbs != null
      ? {
          start: Math.max(0, windowStartAbs - timelineStart),
          end: Math.max(0, (windowEndAbs ?? timelineStart + timelineDuration) - timelineStart),
        }
      : null;

  // The trace model's actions read the trace's clock through its wall clock when it has one: the waterfall's zero on
  // that clock lets a view place a request against an action. Wall-clock starts match only a model that has one too.
  const wall = parsed ? wallClockOf(parsed.contexts) : null;
  const origin = monotonic
    ? wall
      ? wall(timelineStart)
      : Math.round(timelineStart)
    : wall
      ? timelineStart
      : undefined;

  return {
    status: 'ok',
    requests,
    timelineDuration,
    failingWindow,
    ...(origin !== undefined ? { origin } : {}),
    truncated,
    totalBeforeCap: ordered.length,
  };
}

function nonNegative(value: number | undefined): number | undefined {
  return typeof value === 'number' && value >= 0 ? value : undefined;
}

export function inferResourceType(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  if (mimeType.includes('html')) return 'document';
  if (mimeType.includes('json')) return 'fetch';
  if (mimeType.includes('css')) return 'stylesheet';
  if (mimeType.includes('javascript')) return 'script';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('font/') || mimeType.includes('font')) return 'font';
  if (mimeType.startsWith('video/') || mimeType.startsWith('audio/')) return 'media';
  return 'other';
}

/**
 * Match a client-requested body id against the resource names the trace's own
 * network stream references (`_sha1` in v8 traces, `_file` in v9) — request
 * bodies can only address resources this trace carries, with or without the
 * stored extension. Returns the stored resource name plus its mimeType, or null.
 */
export function matchNetworkBodySha1(
  snapshots: TraceResourceSnapshot[],
  requested: string,
): { name: string; mimeType?: string } | null {
  for (const snapshot of snapshots) {
    for (const carrier of [snapshot.response?.content, snapshot.request?.postData] as Array<
      { _sha1?: string; _file?: string; mimeType?: string } | undefined
    >) {
      const name = resourceBodyName(carrier);
      if (!name) continue;
      if (name === requested || name.split('.')[0] === requested.split('.')[0]) {
        return { name, mimeType: carrier?.mimeType };
      }
    }
  }
  return null;
}

/** The most frames {@link buildTraceFrames} lists for one trace; past it, an even sample of them. */
export const MAX_TRACE_FRAMES = 1000;

/** The most pages {@link buildTraceFrames} lists: the first ones the trace painted. */
export const MAX_TRACE_FRAME_PAGES = 10;

/**
 * The trace's screencast, page by page, each frame on the wall clock the
 * timeline reads (epoch ms). It lists the first {@link MAX_TRACE_FRAME_PAGES}
 * pages; past {@link MAX_TRACE_FRAMES} frames, each page lists an even sample
 * of its frames, its first and last included, sized by its share of them.
 * Node-free, so the server and the demo produce the same answer.
 */
export function buildTraceFrames(parsed: ParsedTraceData | null): TraceFramesResponse {
  if (!parsed) return { status: 'no-trace', pages: [], total: 0, capped: false, startEpochMs: null };
  const total = parsed.screencastFrames.length;
  const startEpochMs = traceStartEpochMs(parsed);
  const toWall = wallClockOf(parsed.contexts);
  if (!toWall || total === 0) return { status: 'no-frames', pages: [], total, capped: false, startEpochMs };

  const byPage = new Map<string, TraceScreencastFrame[]>();
  for (const frame of parsed.screencastFrames) {
    const frames = byPage.get(frame.pageId);
    if (frames) frames.push(frame);
    else byPage.set(frame.pageId, [frame]);
  }
  const ordered = [...byPage.values()]
    .map((frames) => [...frames].sort((a, b) => a.timestamp - b.timestamp))
    .sort((a, b) => a[0]!.timestamp - b[0]!.timestamp)
    .slice(0, MAX_TRACE_FRAME_PAGES);
  const listed = ordered.reduce((sum, frames) => sum + frames.length, 0);
  const pages: TraceFramePage[] = ordered.map((frames) => {
    const quota = Math.max(2, Math.floor((MAX_TRACE_FRAMES * frames.length) / listed));
    return {
      pageId: frames[0]!.pageId,
      frames: evenSample(frames, quota).map((f) => ({
        epochMs: toWall(f.timestamp),
        name: f.file,
        width: f.width,
        height: f.height,
      })),
    };
  });
  const kept = pages.reduce((sum, page) => sum + page.frames.length, 0);
  return { status: 'ok', pages, total, capped: kept < listed, startEpochMs };
}

/** `count` items (two or more) spread evenly over `items`, its first and last included. */
function evenSample<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!);
}

/** When the test started on the trace's clock: its test runner's header, else its first browser context's. */
function traceStartEpochMs(parsed: ParsedTraceData): number | null {
  const timed = parsed.contexts.filter((c) => typeof c.wallTime === 'number' && Number.isFinite(c.wallTime));
  const header = timed.find((c) => c.origin === 'testRunner') ?? timed[0];
  return header ? Math.round(header.wallTime!) : null;
}

/**
 * Where a screencast frame the trace recorded is stored: a `resources/` body
 * (before Playwright 1.63), or its own `screencast/` entry. Null for a name the
 * trace's events do not list, so no other entry of the archive is reachable.
 */
export function traceFrameSource(
  parsed: ParsedTraceData | null,
  name: string,
): { kind: 'resource'; name: string } | { kind: 'entry'; name: string } | null {
  if (!parsed?.screencastFrames.some((f) => f.file === name)) return null;
  if (name.startsWith('resources/')) return { kind: 'resource', name: name.slice('resources/'.length) };
  if (name.startsWith('screencast/')) return { kind: 'entry', name };
  return null;
}

/** The content type of a JPEG, PNG or WebP image by its first bytes; null for anything else. */
export function traceImageContentType(bytes: Uint8Array): string | null {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => bytes[at + i] === b);
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return null;
}

/** Whether an action carries any aria or screen snapshot (either phase). */
function actionHasSnapshot(a: TraceAction): boolean {
  return !!(a.ariaSnapshotBefore || a.ariaSnapshotAfter || a.screenshotBefore || a.screenshotAfter);
}

/** A snapshot phase a query names: `before`, `action` (the input-time capture) or `after`; null for anything else. */
export function snapshotPhaseOf(value: unknown): TraceSnapshotPhase | null {
  return value === 'before' || value === 'action' || value === 'after' ? value : null;
}

/**
 * The trace-relative file recorded for one action's snapshot phase, or null. `after` is the last capture after the
 * action began, its input-time one when it has no `after` one.
 */
export function resolveSnapshotFile(
  parsed: ParsedTraceData | null,
  callId: string,
  kind: 'aria' | 'screen',
  phase: TraceSnapshotPhase,
): string | null {
  const action = parsed ? capturingAction(parsed.actions, callId) : undefined;
  if (!action) return null;
  const files =
    kind === 'aria'
      ? { before: action.ariaSnapshotBefore, action: action.ariaSnapshotAction, after: action.ariaSnapshotAfter }
      : { before: action.screenshotBefore, action: action.screenshotAction, after: action.screenshotAfter };
  return files[phase] ?? null;
}

/**
 * The snapshotted action the failure belongs to: the failing action itself when
 * it carries a snapshot, else the page-side action it drove (an assertion
 * failure keys the error to a runner step that carries none, while the page
 * call inside it does), otherwise the last snapshotted action. Its callId
 * marks the failing step.
 */
function failureSnapshotCallId(parsed: ParsedTraceData): string | null {
  const snapshotted = parsed.actions.filter(actionHasSnapshot);
  if (snapshotted.length === 0) return null;
  const failing = parsed.failingAction;
  if (failing && snapshotted.some((a) => a.callId === failing.callId)) return failing.callId;
  const pageAction = pageActionOf(parsed, failing);
  if (pageAction && actionHasSnapshot(pageAction)) return pageAction.callId;
  return snapshotted[snapshotted.length - 1]!.callId;
}

/**
 * Build the per-action aria / screen snapshot inventory and the in-execution
 * page diff from a parsed trace. `readAriaText` returns the text form of an
 * `aria/*.json` file (via `ariaJsonToText`). Node-free, so the server and the
 * demo produce the same answer.
 */
export function buildTraceSnapshots(
  parsed: ParsedTraceData | null,
  readAriaText: (file: string) => string | null,
): TraceSnapshotsResponse {
  if (!parsed) return { status: 'no-trace', steps: [], failingCallId: null, hasAria: false, hasScreen: false };

  const failingCallId = failureSnapshotCallId(parsed);
  const steps: TraceSnapshotStep[] = parsed.actions.filter(actionHasSnapshot).map((a, i) => ({
    callId: a.callId,
    index: i,
    title: a.label ?? a.apiName,
    failed: a.callId === failingCallId,
    startTime: a.startTime,
    aria: { before: !!a.ariaSnapshotBefore, after: !!a.ariaSnapshotAfter },
    screen: { before: !!a.screenshotBefore, after: !!a.screenshotAfter },
  }));

  if (steps.length === 0) return { status: 'no-snapshots', steps: [], failingCallId, hasAria: false, hasScreen: false };

  const hasAria = steps.some((s) => s.aria.before || s.aria.after);
  const hasScreen = steps.some((s) => s.screen.before || s.screen.after);
  return {
    status: 'ok',
    steps,
    failingCallId,
    hasAria,
    hasScreen,
    pageDiff: pageDiffToFailure(parsed, failingCallId, readAriaText),
    failingAriaText: failingActionAriaText(parsed, failingCallId, readAriaText),
  };
}

/** Longest failing-step aria tree kept in the response; a larger one is capped. */
const FAILING_ARIA_MAX_CHARS = 20_000;

/**
 * The accessibility tree of the page *at the failing step*, as ARIA text — the
 * failing action's after-phase snapshot when it recorded one, else its
 * before-phase. This is the page state the timeline surfaces on the step that
 * raised the error. Null when the failing step recorded no aria snapshot.
 */
function failingActionAriaText(
  parsed: ParsedTraceData,
  failingCallId: string | null,
  readAriaText: (file: string) => string | null,
): string | null {
  if (!failingCallId) return null;
  const action = capturingAction(parsed.actions, failingCallId);
  const file = action?.ariaSnapshotAfter ?? action?.ariaSnapshotBefore;
  if (!file) return null;
  const text = readAriaText(file);
  if (text == null) return null;
  return text.length > FAILING_ARIA_MAX_CHARS ? `${text.slice(0, FAILING_ARIA_MAX_CHARS)}\n# … (truncated)` : text;
}

/**
 * Diff the page *at the failure* against the last preceding page that differs
 * from it. The failure page is the failing step's latest aria tree; the baseline
 * walks back through the earlier snapshots so the diff isolates the change that
 * led to the failure (the button that got disabled, the row that vanished)
 * rather than every action in between. Null when nothing before it differed.
 */
function pageDiffToFailure(
  parsed: ParsedTraceData,
  failingCallId: string | null,
  readAriaText: (file: string) => string | null,
): TraceSnapshotsResponse['pageDiff'] {
  // Every aria snapshot in trace order — before then after per action.
  const timeline: string[] = [];
  for (const a of parsed.actions) {
    if (a.ariaSnapshotBefore) timeline.push(a.ariaSnapshotBefore);
    if (a.ariaSnapshotAfter) timeline.push(a.ariaSnapshotAfter);
  }
  if (timeline.length < 2) return null;

  const failing = failingCallId ? capturingAction(parsed.actions, failingCallId) : null;
  const failFile = failing?.ariaSnapshotAfter ?? failing?.ariaSnapshotBefore ?? timeline[timeline.length - 1]!;
  const failIndex = timeline.lastIndexOf(failFile);
  const afterText = readAriaText(failFile);
  if (afterText == null) return null;

  for (let i = failIndex - 1; i >= 0; i--) {
    const beforeText = readAriaText(timeline[i]!);
    if (beforeText != null && beforeText !== afterText) {
      const { summary, hunks } = diffAriaSnapshots(beforeText, afterText);
      return { summary, hunks };
    }
  }
  return null;
}

const TEXT_BODY_CAP_CHARS = 100_000;
const IMAGE_BODY_CAP_BYTES = 1_500_000;

const TEXTUAL_MIME_RE = /^text\/|json|xml|javascript|svg|x-www-form-urlencoded/;

/**
 * Classify and render one body resource for preview: JSON pretty-printed and
 * masked, text masked, images as a data URI — everything capped. Node-free so
 * the demo serves previews from ZIP entries with the same code.
 */
export function buildTraceBodyPreview(bytes: Uint8Array, mimeType: string | undefined): TraceBodyResponse {
  const size = bytes.length;
  const mime = mimeType ?? '';

  if (mime.startsWith('image/')) {
    if (size > IMAGE_BODY_CAP_BYTES) return { status: 'too-large', mimeType, size };
    return { status: 'ok', kind: 'image', dataUri: `data:${mime};base64,${bytesToBase64(bytes)}`, mimeType, size };
  }

  if (TEXTUAL_MIME_RE.test(mime)) {
    let text = decodeText(bytes);
    let kind: 'json' | 'text' = 'text';
    if (mime.includes('json')) {
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
        kind = 'json';
      } catch {
        // Not valid JSON after all — fall through as plain text.
      }
    }
    const { content, truncated } = maskBodyText(text, TEXT_BODY_CAP_CHARS, mime);
    return { status: 'ok', kind, content, mimeType, size, truncated };
  }

  return { status: 'unsupported', mimeType, size };
}

/**
 * A screencast frame's image as a `data:` URI, or null for bytes that are no JPEG, PNG or WebP image, or whose URI would
 * be longer than `maxChars`.
 */
export function screencastImageDataUri(bytes: Uint8Array | null, maxChars = Infinity): string | null {
  if (bytes && Math.ceil(bytes.length / 3) * 4 > maxChars) return null;
  const type = bytes ? traceImageContentType(bytes) : null;
  return bytes && type ? `data:${type};base64,${bytesToBase64(bytes)}` : null;
}

/** Bytes as base64, in chunks a call's arguments can hold. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// ---------------------------------------------------------------------------
// AI diagnosis section formatting (shared by the server context builder and
// the demo's diagnosis-context mirror — single source of the markdown)
// ---------------------------------------------------------------------------

/**
 * Render the trace call stack as a diagnosis-context markdown section:
 * in-project frames bold with a `>`-marked source window, dependency frames
 * one-line. Returns null when there is nothing to show.
 */
export function formatTraceCallStackSection(
  result: TraceCallStackResponse,
  maxFrames: number,
): { markdown: string; coverage: { frames: number; framesWithSource: number } } | null {
  if (result.status !== 'ok' || !result.frames?.length || maxFrames <= 0) return null;

  const frames = result.frames.slice(0, maxFrames);
  const failedIndex = Math.max(
    0,
    frames.findIndex((f) => f.inProject),
  );
  const lines: string[] = ['## Full Call Stack (from trace)'];
  const named = result.title ?? result.apiName;
  if (named) {
    lines.push(`Failing action: \`${named}\`${result.errorMessage ? ` — ${result.errorMessage}` : ''}`);
  }
  frames.forEach((frame, i) => {
    const fn = frame.functionName ? ` in \`${frame.functionName}\`` : '';
    if (!frame.inProject) {
      lines.push(`- ${frame.file}:${frame.line}${fn} (dependency)`);
      return;
    }
    lines.push(`- **${frame.file}:${frame.line}**${fn}${i === failedIndex ? ' ← failed here' : ''}`);
    if (frame.source) {
      const code = frame.source.lines.map((text, j) => {
        const n = frame.source!.startLine + j;
        return `${n === frame.line ? '>' : ' '} ${String(n).padStart(4)} | ${text}`;
      });
      lines.push('```', ...code, '```');
    }
  });
  if (result.frames.length > frames.length) {
    lines.push(`- … ${result.frames.length - frames.length} more frames (capped)`);
  }

  return {
    markdown: lines.join('\n'),
    coverage: { frames: frames.length, framesWithSource: frames.filter((f) => f.source).length },
  };
}

/**
 * Pick the requests worth showing the model: failed first, then during the
 * failing action, then slow — chronological within the cap.
 */
export function selectTraceNetworkRequests(
  result: TraceNetworkResponse,
  maxRequests: number,
  slowRequestMs: number,
): TraceNetworkEntry[] {
  if (result.status !== 'ok' || !result.requests?.length || maxRequests <= 0) return [];
  const score = (r: TraceNetworkEntry) =>
    (r.failed ? 4 : 0) + (r.duringFailure ? 2 : 0) + (r.duration >= slowRequestMs ? 1 : 0);
  return [...result.requests]
    .sort((a, b) => score(b) - score(a) || a.start - b.start)
    .slice(0, maxRequests)
    .sort((a, b) => a.start - b.start);
}

/** A masked body excerpt appended to the network section for a failed request. */
export interface TraceNetworkBodyExcerpt {
  label: string;
  content: string;
}

/**
 * Render the trace network activity as a diagnosis-context markdown section.
 * `picked` comes from {@link selectTraceNetworkRequests}; body excerpts are
 * fetched by the caller (server: storage pool, demo: ZIP entries).
 */
export function formatTraceNetworkSection(
  result: TraceNetworkResponse,
  picked: TraceNetworkEntry[],
  bodyExcerpts: TraceNetworkBodyExcerpt[] = [],
): { markdown: string; coverage: { requests: number; failed: number } } | null {
  if (result.status !== 'ok' || !result.requests?.length || picked.length === 0) return null;

  const all = result.requests;
  const failedCount = all.filter((r) => r.failed).length;
  const duringCount = all.filter((r) => r.duringFailure).length;
  const summaryBits = [
    `${all.length} requests recorded`,
    failedCount > 0 ? `${failedCount} failed` : null,
    duringCount > 0 ? `${duringCount} overlapping the failing action` : null,
  ].filter(Boolean);
  const lines: string[] = [
    '## Network Activity (from trace)',
    `${summaryBits.join(', ')}. Showing ${picked.length} (failed / during-failure / slow first, then chronological):`,
  ];
  for (const r of picked) {
    const status = r.status > 0 ? String(r.status) : `failed${r.failureText ? ` (${r.failureText})` : ''}`;
    const meta = [
      `${Math.round(r.duration)}ms`,
      r.responseBodySize != null ? formatByteSize(r.responseBodySize) : null,
      r.mimeType ?? null,
    ]
      .filter(Boolean)
      .join(', ');
    const marks = [r.duringFailure ? 'DURING FAILING ACTION' : null, r.failed ? 'FAILED' : null].filter(Boolean);
    lines.push(`- ${r.method} ${r.url} → ${status} (${meta})${marks.length ? ` [${marks.join(', ')}]` : ''}`);
  }
  for (const excerpt of bodyExcerpts) {
    lines.push('', `${excerpt.label}:`, '```', excerpt.content, '```');
  }

  return {
    markdown: lines.join('\n'),
    coverage: { requests: all.length, failed: failedCount },
  };
}

function formatByteSize(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)} MB`;
  if (n >= 1_000) return `${Math.round(n / 1_000)} KB`;
  return `${n} B`;
}
