/**
 * What a trace action returned and what an assertion checked, as an action's details show them. A call's return value
 * is written the way the trace viewer prints it (`"Evidence"`, `{ price: 42 }`, `<Page>`), from the protocol's result
 * and Playwright's serialized values (`{ s: 'Evidence' }`, `{ o: [{ k: 'price', v: { n: 42 } }] }`), with its secrets
 * hidden. Node-free: the server and the demo read a trace with it.
 */
import {
  CUT_MARK,
  HIDDEN_VALUE,
  hideSecretsInOutput,
  hideSecretsInText,
  isSecretName,
  maskAriaSnapshot,
} from '@piwitests/core/mask';
import { hideStepTextSecrets } from '@piwitests/core/step-analysis';
import { parsePlaywrightError } from '#shared/error-parse';
import type { TraceAssertion } from '../../types/api';

/** The longest text one part of a return value is written as. */
const MAX_SHOWN = 2000;
/** The most values one return value is read through: a page's content or a large object is cut, never read whole. */
const MAX_NODES = 500;
const MAX_DEPTH = 8;
const MAX_ITEMS = 50;
/**
 * How far past the length it keeps a text is read before its secrets are hidden: a secret that the cut would split is
 * then hidden whole. The last of these characters of a text read only in part are dropped, since a secret the read
 * split there may be too short left to be known.
 */
const MASK_MARGIN = 256;

/** The keys of Playwright's serialized value, each marking one kind of value; `id` numbers an object others refer to. */
const SERIALIZED_KINDS = new Set(['n', 's', 'b', 'v', 'd', 'u', 'bi', 'e', 'r', 'ta', 'a', 'o', 'h', 'ref', 'fn']);
/** A channel object the protocol names in a result (`<Page>`, `<Response>`, `<ElementHandle>`). */
const CHANNEL = /^<[A-Z]\w{0,40}>$/;
/** The result keys whose string is the page's own text, never a channel object (`textContent`, `allInnerTexts`). */
const TEXT_KEYS = new Set(['value', 'values']);
/** The calls that return an ARIA snapshot, whose text shows the value of each field. */
const ARIA_SNAPSHOT_METHOD = /ariaSnapshot|snapshotForAI/i;

/** How one return value is being read: what is left of its budget, and the objects met so far. */
interface Reading {
  nodes: number;
  /** Whether its strings are ARIA snapshots, whose fields' values `maskAriaSnapshot` hides. */
  aria: boolean;
  /** The objects and arrays met, by the `id` Playwright gives them, which a `ref` names again. */
  seen: Map<number, Record<string, unknown>>;
  /** The ids of the objects being written: a `ref` to one of them is a cycle. */
  open: Set<number>;
}

/** A reading of a value with its whole budget. */
function newReading(aria = false): Reading {
  return { nodes: MAX_NODES, aria, seen: new Map(), open: new Set() };
}

/**
 * The start of `text`, at most `max` characters, with what `hide` hides in it: it reads {@link MASK_MARGIN} characters
 * more, so a secret the cut splits is hidden whole, then drops those of a text read only in part. Ends with
 * {@link CUT_MARK} when the text was cut.
 */
export function shownStart(text: string, max: number, hide: (text: string) => string): string {
  if (text.length <= max + MASK_MARGIN) {
    const shown = hide(text);
    return shown.length <= max ? shown : `${shown.slice(0, max - 1)}${CUT_MARK}`;
  }
  const shown = hide(text.slice(0, max + MASK_MARGIN));
  return `${shown.slice(0, Math.min(max - 1, Math.max(0, shown.length - MASK_MARGIN)))}${CUT_MARK}`;
}

/** The kind of a serialized value (`s`, `o`, …), or undefined for a plain value of the protocol. */
function serializedKind(value: Record<string, unknown>): string | undefined {
  const keys = Object.keys(value).filter((key) => key !== 'id');
  return keys.length === 1 && SERIALIZED_KINDS.has(keys[0]!) ? keys[0] : undefined;
}

/** A string as the details quote it, its credentials hidden, and the values of its fields for an ARIA snapshot. */
function quoted(text: string, reading?: Reading): string {
  const hide = reading?.aria
    ? (shown: string) => hideSecretsInOutput(maskAriaSnapshot(shown))
    : (shown: string) => hideSecretsInOutput(shown);
  return JSON.stringify(shownStart(text, MAX_SHOWN, hide));
}

/** A string, plain or serialized, or undefined for any other value: what a `{ name, value }` pair names. */
function stringOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const s = (value as { s?: unknown }).s;
    if (typeof s === 'string' && serializedKind(value as Record<string, unknown>) === 's') return s;
  }
  return undefined;
}

/** Whether a value holds nothing a secret could be: absent, empty or a flag. */
function holdsNothing(value: unknown): boolean {
  if (value == null || value === '' || typeof value === 'boolean') return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const kind = serializedKind(record);
  return kind === 'b' || (kind === 'v' && (record.v === 'undefined' || record.v === 'null')) || record.s === '';
}

/** An object's key as the details write it: one that looks like a credential is hidden. */
function shownKey(key: string): string {
  return hideSecretsInText(key.slice(0, MAX_SHOWN));
}

/** Entries as an object literal, the value of a key named like a credential and of a pair naming one hidden. */
function shownEntries(entries: ReadonlyArray<[string, unknown]>, depth: number, reading: Reading): string {
  const pairName = stringOf(entries.find(([key]) => key === 'name')?.[1]);
  const secretPair = pairName !== undefined && isSecretName(pairName);
  const parts: string[] = [];
  for (const [key, value] of entries.slice(0, MAX_ITEMS)) {
    if (reading.nodes <= 0) {
      parts.push(CUT_MARK);
      break;
    }
    const hidden = secretPair && key === 'value' && !holdsNothing(value);
    parts.push(`${shownKey(key)}: ${hidden ? HIDDEN_VALUE : shownValue(value, depth + 1, reading, key)}`);
  }
  if (entries.length > MAX_ITEMS && parts.at(-1) !== CUT_MARK) parts.push(CUT_MARK);
  return parts.length ? `{ ${parts.join(', ')} }` : '{}';
}

/** Items as an array literal, `key` being the name the array is given. */
function shownItems(items: readonly unknown[], depth: number, reading: Reading, key?: string): string {
  const parts: string[] = [];
  for (const item of items.slice(0, MAX_ITEMS)) {
    if (reading.nodes <= 0) {
      parts.push(CUT_MARK);
      break;
    }
    parts.push(shownValue(item, depth + 1, reading, key, true));
  }
  if (items.length > MAX_ITEMS && parts.at(-1) !== CUT_MARK) parts.push(CUT_MARK);
  return `[${parts.join(', ')}]`;
}

/** An object or an array of a serialized value, numbered by `id` so a `ref` can name it again. */
function shownComposite(record: Record<string, unknown>, kind: 'a' | 'o', depth: number, reading: Reading): string {
  const id = typeof record.id === 'number' ? record.id : undefined;
  if (id !== undefined) {
    reading.seen.set(id, record);
    reading.open.add(id);
  }
  const inner = record[kind];
  let shown: string;
  if (!Array.isArray(inner)) shown = CUT_MARK;
  else if (kind === 'a') shown = shownItems(inner, depth, reading);
  else {
    const entries = inner
      .filter((entry): entry is { k: unknown; v: unknown } => !!entry && typeof entry === 'object')
      .map((entry): [string, unknown] => [String(entry.k), entry.v]);
    shown = shownEntries(entries, depth, reading);
  }
  if (id !== undefined) reading.open.delete(id);
  return shown;
}

/** A serialized value of the given kind. */
function shownSerialized(kind: string, record: Record<string, unknown>, depth: number, reading: Reading): string {
  const inner = record[kind];
  switch (kind) {
    case 's':
      return quoted(String(inner), reading);
    case 'n':
    case 'b':
    case 'v':
    case 'd':
      return String(inner);
    case 'u':
      return shownStart(String(inner), MAX_SHOWN, hideStepTextSecrets);
    case 'bi':
      return `${String(inner)}n`;
    case 'e': {
      const error = (inner ?? {}) as { n?: unknown; m?: unknown };
      const name = typeof error.n === 'string' && error.n ? error.n : 'Error';
      const message = String(error.m ?? '').slice(0, MAX_SHOWN + MASK_MARGIN);
      return shownStart(`${name}: ${message.split('\n')[0]!}`, MAX_SHOWN, hideSecretsInOutput);
    }
    case 'r': {
      const regexp = (inner ?? {}) as { p?: unknown; f?: unknown };
      return shownStart(`/${String(regexp.p ?? '')}/${String(regexp.f ?? '')}`, MAX_SHOWN, hideSecretsInOutput);
    }
    case 'ta':
      return '<TypedArray>';
    case 'h':
      return '<JSHandle>';
    case 'fn':
      return `[Function${typeof inner === 'string' && /^[\w$]{1,100}$/.test(inner) ? `: ${inner}` : ''}]`;
    case 'ref': {
      if (typeof inner !== 'number' || reading.open.has(inner)) return '[Circular]';
      const earlier = reading.seen.get(inner);
      if (!earlier) return CUT_MARK;
      return shownComposite(earlier, Array.isArray(earlier.a) ? 'a' : 'o', depth, reading);
    }
    case 'a':
    case 'o':
      return shownComposite(record, kind, depth, reading);
    default:
      return CUT_MARK;
  }
}

/**
 * One value of a call's result as text, `key` being the name it is given; `item` says it is an item of an array of
 * that name.
 */
function shownValue(value: unknown, depth: number, reading: Reading, key?: string, item = false): string {
  if (!item && key && isSecretName(key) && !holdsNothing(value)) return HIDDEN_VALUE;
  if (--reading.nodes < 0) return CUT_MARK;
  if (typeof value === 'string') {
    return CHANNEL.test(value) && !(key && TEXT_KEYS.has(key)) ? value : quoted(value, reading);
  }
  if (value === null || typeof value !== 'object') return String(value);
  if (depth >= MAX_DEPTH) return CUT_MARK;
  if (Array.isArray(value)) return shownItems(value, depth, reading, key);
  const record = value as Record<string, unknown>;
  const kind = serializedKind(record);
  if (kind) return shownSerialized(kind, record, depth, reading);
  return shownEntries(Object.entries(record), depth, reading);
}

/**
 * A call's result as the `result` of its `after` event holds it (`{ value: { s: 'Evidence' } }`, `{ page: '<Page>' }`),
 * each part written as the trace viewer prints it, credentials hidden, at most {@link MAX_NODES} values read: what the
 * parser keeps of it. The fields' values of an ARIA snapshot a call returns (`method`) are hidden as
 * `maskAriaSnapshot` hides them. Undefined for a call that returned nothing.
 */
export function readCallResult(result: unknown, method?: string): Record<string, string> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const reading = newReading(!!method && ARIA_SNAPSHOT_METHOD.test(method));
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(result as Record<string, unknown>).slice(0, MAX_ITEMS)) {
    const text = shownValue(value, 0, reading, key);
    out[shownKey(key)] = text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}${CUT_MARK}` : text;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * How a runner titles an assertion: `Expect "toHaveText"`, `Expect "soft not toBe"`, and with what its matcher's
 * arguments add to the title (`Expect "toHaveScreenshot(checkout.png)"`).
 */
const EXPECT_TITLE = /^Expect "((?:poll |soft |not )*)(\w+)(?:\((?:[^"\\]|\\.)*\))?"/;
/** How an older trace names an assertion: `expect.toHaveText`, `expect.soft.not.toBeVisible`, `expect.toHaveScreenshot(x.png)`. */
const EXPECT_API_NAME = /^expect\.((?:poll\.|soft\.|not\.)*)(\w+)(?:\(.*\))?$/;
/**
 * What a runner records as `expected` for an argument that is no primitive: the name of its type, or a list of them for
 * an array (`[Object, Object]`), which says nothing.
 */
const TYPE_NAME = /^(?:Object|Array|\[(?:(?:Object|Array)(?:, (?:Object|Array))*)?\])$/;
/** The matchers whose name is not the camel case of the expression their library call carries (`to.have.url`). */
const EXPRESSION_MATCHERS: Record<string, string> = {
  'to.have.url': 'toHaveURL',
  'to.have.css': 'toHaveCSS',
  'to.have.attribute.value': 'toHaveAttribute',
  'to.match.aria': 'toMatchAriaSnapshot',
};

/** The matcher an assertion's library call names by its expression (`to.be.enabled`: `toBeEnabled`). */
function expressionMatcher(expression: unknown): string | undefined {
  if (typeof expression !== 'string' || !/^to(?:\.[a-z]+){1,6}$/.test(expression)) return undefined;
  return (
    EXPRESSION_MATCHERS[expression] ??
    expression
      .split('.')
      .map((word, at) => (at ? `${word[0]!.toUpperCase()}${word.slice(1)}` : word))
      .join('')
  );
}

/** What an assertion's library call names as its expected value, as text. */
function libraryExpected(params: Record<string, unknown>): string | undefined {
  const texts = params.expectedText;
  if (Array.isArray(texts) && texts.length > 0) {
    const shown = texts.slice(0, 10).map((item) => {
      const expected = (item ?? {}) as { string?: unknown; regexSource?: unknown; regexFlags?: unknown };
      if (typeof expected.string === 'string') return quoted(expected.string);
      if (typeof expected.regexSource === 'string') {
        return shownStart(
          `/${expected.regexSource}/${String(expected.regexFlags ?? '')}`,
          MAX_SHOWN,
          hideSecretsInOutput,
        );
      }
      return CUT_MARK;
    });
    return shown.length === 1 ? shown[0] : `[${shown.join(', ')}]`;
  }
  if (typeof params.expectedNumber === 'number') return String(params.expectedNumber);
  const value = (params.expectedValue as { value?: unknown } | undefined)?.value;
  if (value && typeof value === 'object' && !holdsNothing(value)) {
    return shownValue(value, 0, newReading());
  }
  return undefined;
}

/** One action of a trace as an assertion reads it: its title, method and arguments, and its error once hidden. */
interface AssertionParts {
  /** The runner's action first, then the library calls that ran for it. */
  parts: ReadonlyArray<{
    class?: string;
    apiName?: string;
    title?: string;
    params?: Record<string, unknown>;
  }>;
  /** The action's error, its secrets hidden (`hideSecretsInError`). */
  error?: string;
  /** Whether its locator names a field that holds a secret: what it expected and received is then hidden. */
  secretField: boolean;
}

/**
 * An assertion's details (`TraceAssertion`): its matcher, whether it was negated, the element it read, what it
 * expected and, when it failed, what it received and its timeout, from the runner's title and arguments, the library
 * call's and the error Playwright wrote.
 */
export function readAssertion({ parts, error, secretField }: AssertionParts): TraceAssertion {
  const parsed = error ? parsePlaywrightError(error) : null;
  const runner = parts.find((part) => part.class === 'Test');
  const library = parts.find((part) => part.class !== 'Test');
  const titled = parts.map((part) => EXPECT_TITLE.exec(part.title ?? '')).find(Boolean);
  const named = parts.map((part) => EXPECT_API_NAME.exec(part.apiName ?? '')).find(Boolean);
  const assertion: TraceAssertion = {
    negated:
      !!titled?.[1]?.includes('not ') ||
      !!named?.[1]?.includes('not.') ||
      library?.params?.isNot === true ||
      parsed?.negated === true,
  };
  const matcher = titled?.[2] ?? named?.[2] ?? parsed?.assertion ?? expressionMatcher(library?.params?.expression);
  if (matcher) assertion.matcher = matcher;
  const locator = typeof runner?.params?.locator === 'string' ? runner.params.locator : parsed?.locator;
  if (locator) assertion.locator = hideStepTextSecrets(locator).slice(0, MAX_SHOWN);
  const runnerExpected = runner?.params?.expected;
  const expected =
    parsed?.expected ??
    (typeof runnerExpected === 'string' && !TYPE_NAME.test(runnerExpected)
      ? shownStart(runnerExpected, MAX_SHOWN, hideStepTextSecrets)
      : undefined) ??
    (library?.params ? libraryExpected(library.params) : undefined);
  if (expected) assertion.expected = secretField ? HIDDEN_VALUE : expected.slice(0, MAX_SHOWN);
  if (parsed?.received) assertion.received = secretField ? HIDDEN_VALUE : parsed.received.slice(0, MAX_SHOWN);
  const timeout = parsed?.timeoutMs ?? library?.params?.timeout;
  if (error && typeof timeout === 'number') assertion.timeoutMs = timeout;
  const title = runner?.title ?? library?.title;
  const message = parsed?.customMessage ?? (title && !titled ? title : undefined);
  if (message) assertion.message = shownStart(message, MAX_SHOWN, hideStepTextSecrets);
  return assertion;
}
