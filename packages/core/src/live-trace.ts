/**
 * The trace view of a worker's running test on the instance's live view: the lines of the test's own trace a worker
 * posts while a viewer has Inspect open on it, from which the instance builds the trace view's model, each action's
 * details and the requests, as it builds a stored trace's.
 *
 * - **What goes.** Every line of the attempt's `.trace` files but what the trace view reads from elsewhere: a DOM
 *   snapshot goes without its page (its frame, its address, its moment: the page is Inspect's), and a screencast frame,
 *   an ARIA snapshot or a screenshot goes not at all (their files stay on the worker). Every line of each `.network`
 *   file goes: the requests, their bodies named, never sent.
 * - **What is hidden** (`LiveTraceCleaner`). Every string a line holds, its keys aside, goes through the snapshots'
 *   hider (`liveStringHider`), an address as an address: the attempt's secrets, the values its secret fields held as
 *   its snapshots show them, the text each call typed, a card number, and the credentials a text or an address holds.
 *   The text a call types, a header or a cookie named like a credential, and every cookie's value go as
 *   `HIDDEN_VALUE`. The instance's builders hide what a stored trace's hide on top.
 * - **How it goes.** In order, per file (`LiveTraceFile`), complete lines alone, `MAX_LIVE_TRACE_DATA` bytes of them at
 *   most in a message, each message saying how many bytes of that file's lines went before it (`from`), so the
 *   instance keeps a file only while its lines arrive whole and in order, a message it already holds taken again as it
 *   is. Each message names the worker's stream of lines (`stream`), larger for each Inspect it opens: the instance
 *   starts over on a larger one and lets a smaller one go. `MAX_LIVE_TRACE_BYTES` at most of an attempt's lines; past
 *   them, why none comes (`refused`).
 */
import { liveStringHider, snapshotFieldSecrets, type StringHider } from './live-inspect';
import { HIDDEN_VALUE, isSecretName } from './mask';

/** The most bytes of lines one message carries. */
export const MAX_LIVE_TRACE_DATA = 1024 * 1024;
/** The most bytes of an attempt's lines a worker posts, its files together. */
export const MAX_LIVE_TRACE_BYTES = 16 * 1024 * 1024;
/** The most bytes of one line a worker posts: a longer one is passed over. */
export const MAX_LIVE_TRACE_LINE = 256 * 1024;

const MAX_REFUSAL = 300;

/**
 * One file of an attempt's trace, as its messages name it: the attempt's own (`trace`, `network`) or a context's
 * recording (`recording<N>.trace`, `recording<N>.network`), from the name the runner gives it beside the attempt's.
 */
export type LiveTraceFile = string;

const FILE_RE = /^(?:recording\d{1,3}\.)?(?:trace|network)$/;

/** Whether `value` names a file of an attempt's trace as a message names it. */
export function isLiveTraceFile(value: unknown): value is LiveTraceFile {
  return typeof value === 'string' && FILE_RE.test(value);
}

/** Whether a file of an attempt's trace holds its requests (`.network`) rather than its actions. */
export function isLiveNetworkFile(file: LiveTraceFile): boolean {
  return file.endsWith('network');
}

/**
 * The name a message gives a file of an attempt's trace, from its name on disk and the attempt's base name: null for
 * one that is not the attempt's.
 */
export function liveTraceFileOf(fileName: string, base: string): LiveTraceFile | null {
  if (!fileName.startsWith(base)) return null;
  const rest = fileName.slice(base.length);
  const match = /^(?:-(recording\d{1,3}))?\.(trace|network)$/.exec(rest);
  if (!match) return null;
  return match[1] ? `${match[1]}.${match[2]}` : match[2]!;
}

/** The kinds of a `.trace` line that never go: the trace view reads them from Inspect, or not at all. */
const LEFT_OUT = new Set(['screencast-frame', 'aria-snapshot', 'screenshot']);

const SNAPSHOT_LINE = '{"type":"frame-snapshot"';

/** The library calls that type text (`params.value` or `params.text`). */
export const TRACE_TYPING_METHODS: ReadonlySet<string> = new Set([
  'fill',
  'type',
  'keyboardType',
  'keyboardInsertText',
]);
/** The title of a runner step that types text. */
export const TRACE_TYPING_TITLE = /^(?:Fill|Type|Insert)\b/;

/** The most values the lines teach a cleaner: past them, what a call types is hidden in its own line alone. */
export const MAX_LEARNED_TRACE_VALUES = 256;

/** The keys whose values name what a line is, which the instance reads it by: never a secret, never hidden. */
const NAMING_KEYS = new Set([
  'type',
  'class',
  'method',
  'apiName',
  'callId',
  'stepId',
  'parentId',
  'pageId',
  'frameId',
  'phase',
  'snapshotName',
  'sha1',
  '_sha1',
  'version',
]);

/** Whether a key of a line holds an address. */
function holdsAddress(key: string): boolean {
  return key === 'url' || key.endsWith('Url') || key.endsWith('URL');
}

/** Whether a `{ name, value }` pair is a header or a cookie whose value is a credential. */
function secretPair(record: Record<string, unknown>, cookie: boolean): boolean {
  return typeof record.value === 'string' && (cookie || (typeof record.name === 'string' && isSecretName(record.name)));
}

/**
 * The lines of one attempt's trace as they go (`line`): what each hides, from the secrets the attempt's pages hold
 * (`know`) and what the lines teach it, the values its secret fields held and the text its calls typed, which every
 * later line hides too.
 */
export class LiveTraceCleaner {
  private secrets: readonly string[] = [];
  private readonly learned = new Set<string>();
  private hide: StringHider = liveStringHider([]);

  /** The attempt's secrets, as read from its pages now. */
  know(secrets: readonly string[]): void {
    this.secrets = secrets;
    this.rebuild();
  }

  /**
   * One line of the attempt's trace as it goes: a DOM snapshot without its page, and null for a line that does not go
   * (not JSON, a kind left out, or past `MAX_LIVE_TRACE_LINE` bytes as it goes).
   */
  line(line: string): string | null {
    if (!line.trim() || (line.length > MAX_LIVE_TRACE_LINE && !line.startsWith(SNAPSHOT_LINE))) return null;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return null;
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
    const record = event as Record<string, unknown>;
    if (typeof record.type !== 'string' || LEFT_OUT.has(record.type)) return null;
    let shown: Record<string, unknown> = record;
    if (record.type === 'frame-snapshot') {
      const snapshot = record.snapshot;
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
      const { html, resourceOverrides: _overrides, ...kept } = snapshot as Record<string, unknown>;
      this.learn(snapshotFieldSecrets(html) ?? []);
      shown = { ...record, snapshot: kept };
    }
    if (record.type === 'before') shown = this.withoutTyped(record);
    const out = JSON.stringify(this.hidden(shown, '', false, 0));
    return new TextEncoder().encode(out).length > MAX_LIVE_TRACE_LINE ? null : out;
  }

  /** A `before` line with the text its call types hidden, and learned. */
  private withoutTyped(record: Record<string, unknown>): Record<string, unknown> {
    const params = record.params;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return record;
    const typing =
      record.class === 'Test'
        ? typeof record.title === 'string' && TRACE_TYPING_TITLE.test(record.title)
        : typeof record.method === 'string' && TRACE_TYPING_METHODS.has(record.method);
    if (!typing) return record;
    const out = { ...(params as Record<string, unknown>) };
    for (const key of ['value', 'text'] as const) {
      const typed = out[key];
      if (typeof typed !== 'string' || !typed) continue;
      this.learn([typed]);
      out[key] = HIDDEN_VALUE;
    }
    return { ...record, params: out };
  }

  private learn(values: readonly string[]): void {
    let grew = false;
    for (const value of values) {
      if (this.learned.size >= MAX_LEARNED_TRACE_VALUES) break;
      if (!value.trim() || this.learned.has(value)) continue;
      this.learned.add(value);
      grew = true;
    }
    if (grew) this.rebuild();
  }

  private rebuild(): void {
    this.hide = liveStringHider([...this.secrets, ...this.learned]);
  }

  /**
   * `value` with each string hidden: an address as an address, a credential's pair whole, what names the line as it is;
   * too deep, an empty object.
   */
  private hidden(value: unknown, key: string, cookies: boolean, depth: number): unknown {
    if (typeof value === 'string') {
      if (NAMING_KEYS.has(key)) return value;
      return holdsAddress(key) ? this.hide.url(value) : this.hide.text(value);
    }
    if (depth > 32) return {};
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((one) => this.hidden(one, key, cookies, depth + 1));
    const record = value as Record<string, unknown>;
    const secret = secretPair(record, cookies);
    const out: Record<string, unknown> = {};
    for (const [name, one] of Object.entries(record)) {
      out[name] = secret && name === 'value' ? HIDDEN_VALUE : this.hidden(one, name, name === 'cookies', depth + 1);
    }
    return out;
  }
}

/** Where a message's lines go: the worker's stream of lines, the file, and how many bytes of its lines went before. */
export interface LiveTraceLinesAt {
  stream: number;
  file: LiveTraceFile;
  from: number;
}

/** The header of a message of an attempt's trace lines (`LIVE_FRAME_TYPE`); the lines are its data, as UTF-8. */
export function liveTraceLinesHeader<Id extends object>(
  id: Id,
  at: LiveTraceLinesAt,
  test: string | null,
): Record<string, unknown> {
  return { type: 'trace-lines', ...id, stream: at.stream, file: at.file, from: at.from, test };
}

/** The header of why a worker's stream of lines sends no more of its test's trace, a message without data. */
export function liveTraceRefusalHeader<Id extends object>(
  id: Id,
  stream: number,
  refused: string,
  test: string | null,
): Record<string, unknown> {
  return { type: 'trace-lines', ...id, stream, refused, test };
}

/** What a message of trace lines carries, as the instance reads it; why not, as a sentence. */
export type LiveTraceLinesRead = { at: LiveTraceLinesAt; text: string } | { stream: number; refused: string } | string;

/**
 * The fields and data of a message of trace lines, checked: its stream, its file, its `from`, and its data whole lines
 * of text.
 */
export function readLiveTraceLines(header: Record<string, unknown>, data: Uint8Array | null): LiveTraceLinesRead {
  const stream = header.stream;
  if (typeof stream !== 'number' || !Number.isSafeInteger(stream) || stream < 0) {
    return 'Trace lines name the stream of lines they belong to.';
  }
  if (typeof header.refused === 'string' && header.refused.trim())
    return { stream, refused: header.refused.slice(0, MAX_REFUSAL) };
  if (!isLiveTraceFile(header.file)) return 'Trace lines name the file of the attempt they come from.';
  const from = header.from;
  if (typeof from !== 'number' || !Number.isInteger(from) || from < 0 || from > MAX_LIVE_TRACE_BYTES) {
    return `Trace lines say how many bytes of their file went before them, ${MAX_LIVE_TRACE_BYTES} at most.`;
  }
  if (!data || data.length === 0 || data.length > MAX_LIVE_TRACE_DATA) {
    return `Trace lines are ${MAX_LIVE_TRACE_DATA / 1024} KB of text at most.`;
  }
  if (data[data.length - 1] !== 0x0a) return 'Trace lines end with a whole line.';
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return 'Trace lines are UTF-8 text.';
  }
  return { at: { stream, file: header.file, from }, text };
}
