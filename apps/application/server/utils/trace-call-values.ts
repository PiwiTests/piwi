/**
 * What a trace action returned and what an assertion checked, as an action's details show them. A call's return value
 * is written the way the trace viewer prints it (`"Evidence"`, `{ price: 42 }`, `<Page>`), from the protocol's result
 * and Playwright's serialized values (`{ s: 'Evidence' }`, `{ o: [{ k: 'price', v: { n: 42 } }] }`), with its secrets
 * hidden. Node-free: the server and the demo read a trace with it.
 */
import { HIDDEN_VALUE, hideSecretsInError, hideSecretsInOutput, isSecretName } from '@piwitests/core/mask';
import { hideStepTextSecrets } from '@piwitests/core/step-analysis';
import { parsePlaywrightError } from '#shared/error-parse';
import type { TraceAssertion } from '../../types/api';

/** The longest text one part of a return value is written as. */
const MAX_SHOWN = 2000;
/** The most values one return value is read through: a page's content or a large object is cut, never read whole. */
const MAX_NODES = 500;
const MAX_DEPTH = 8;
const MAX_ITEMS = 50;
const CUT = '…';

/** The keys of Playwright's serialized value, each marking one kind of value; `id` numbers an object others refer to. */
const SERIALIZED_KINDS = new Set(['n', 's', 'b', 'v', 'd', 'u', 'bi', 'e', 'r', 'ta', 'a', 'o', 'h', 'ref']);
/** A channel object the protocol names in a result (`<Page>`, `<Response>`, `<ElementHandle>`). */
const CHANNEL = /^<[A-Z]\w{0,40}>$/;

interface Budget {
  nodes: number;
}

/** The kind of a serialized value (`s`, `o`, …), or undefined for a plain value of the protocol. */
function serializedKind(value: Record<string, unknown>): string | undefined {
  const keys = Object.keys(value).filter((key) => key !== 'id');
  return keys.length === 1 && SERIALIZED_KINDS.has(keys[0]!) ? keys[0] : undefined;
}

/** A string as the details quote it, its credentials hidden. */
function quoted(text: string): string {
  return JSON.stringify(hideSecretsInOutput(text.slice(0, MAX_SHOWN)));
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

/** Entries as an object literal, the value of a key named like a credential and of a pair naming one hidden. */
function shownEntries(entries: ReadonlyArray<[string, unknown]>, depth: number, budget: Budget): string {
  const pairName = stringOf(entries.find(([key]) => key === 'name')?.[1]);
  const secretPair = pairName !== undefined && isSecretName(pairName);
  const parts: string[] = [];
  for (const [key, value] of entries.slice(0, MAX_ITEMS)) {
    if (budget.nodes <= 0) {
      parts.push(CUT);
      break;
    }
    const hidden = secretPair && key === 'value' && !holdsNothing(value);
    parts.push(`${key}: ${hidden ? HIDDEN_VALUE : shownValue(value, depth + 1, budget, key)}`);
  }
  if (entries.length > MAX_ITEMS && parts.at(-1) !== CUT) parts.push(CUT);
  return parts.length ? `{ ${parts.join(', ')} }` : '{}';
}

/** Items as an array literal. */
function shownItems(items: readonly unknown[], depth: number, budget: Budget): string {
  const parts: string[] = [];
  for (const item of items.slice(0, MAX_ITEMS)) {
    if (budget.nodes <= 0) {
      parts.push(CUT);
      break;
    }
    parts.push(shownValue(item, depth + 1, budget));
  }
  if (items.length > MAX_ITEMS && parts.at(-1) !== CUT) parts.push(CUT);
  return `[${parts.join(', ')}]`;
}

/** A serialized value of the given kind. */
function shownSerialized(kind: string, inner: unknown, depth: number, budget: Budget): string {
  switch (kind) {
    case 's':
      return quoted(String(inner));
    case 'n':
    case 'b':
    case 'v':
    case 'd':
      return String(inner);
    case 'u':
      return hideStepTextSecrets(String(inner)).slice(0, MAX_SHOWN);
    case 'bi':
      return `${String(inner)}n`;
    case 'e': {
      const error = (inner ?? {}) as { n?: unknown; m?: unknown };
      const line = `${typeof error.n === 'string' && error.n ? error.n : 'Error'}: ${String(error.m ?? '')}`;
      return hideSecretsInError(line.split('\n')[0]!).slice(0, MAX_SHOWN);
    }
    case 'r': {
      const regexp = (inner ?? {}) as { p?: unknown; f?: unknown };
      return hideSecretsInOutput(`/${String(regexp.p ?? '')}/${String(regexp.f ?? '')}`).slice(0, MAX_SHOWN);
    }
    case 'ta':
      return '<TypedArray>';
    case 'h':
      return '<JSHandle>';
    case 'ref':
      return '[Circular]';
    case 'a':
      return Array.isArray(inner) ? shownItems(inner, depth, budget) : CUT;
    case 'o': {
      if (!Array.isArray(inner)) return CUT;
      const entries = inner
        .filter((entry): entry is { k: unknown; v: unknown } => !!entry && typeof entry === 'object')
        .map((entry): [string, unknown] => [String(entry.k), entry.v]);
      return shownEntries(entries, depth, budget);
    }
    default:
      return CUT;
  }
}

/** One value of a call's result as text, `key` being the name it is given. */
function shownValue(value: unknown, depth: number, budget: Budget, key?: string): string {
  if (key && isSecretName(key) && !holdsNothing(value)) return HIDDEN_VALUE;
  if (--budget.nodes < 0) return CUT;
  if (typeof value === 'string') return CHANNEL.test(value) ? value : quoted(value);
  if (value === null || typeof value !== 'object') return String(value);
  if (depth >= MAX_DEPTH) return CUT;
  if (Array.isArray(value)) return shownItems(value, depth, budget);
  const record = value as Record<string, unknown>;
  const kind = serializedKind(record);
  if (kind) return shownSerialized(kind, record[kind], depth, budget);
  return shownEntries(Object.entries(record), depth, budget);
}

/**
 * A call's result as the `result` of its `after` event holds it (`{ value: { s: 'Evidence' } }`, `{ page: '<Page>' }`),
 * each part written as the trace viewer prints it, credentials hidden, at most {@link MAX_NODES} values read: what the
 * parser keeps of it. Undefined for a call that returned nothing.
 */
export function readCallResult(result: unknown): Record<string, string> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const budget: Budget = { nodes: MAX_NODES };
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(result as Record<string, unknown>).slice(0, MAX_ITEMS)) {
    const text = shownValue(value, 0, budget, key);
    out[key] = text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}${CUT}` : text;
  }
  return Object.keys(out).length ? out : undefined;
}

/** How a runner titles an assertion: `Expect "toHaveText"`, `Expect "soft not toBe"`. */
const EXPECT_TITLE = /^Expect "((?:poll |soft |not )*)(\w+)"/;
/** How an older trace names an assertion: `expect.toHaveText`, `expect.not.toBeVisible`. */
const EXPECT_API_NAME = /^expect\.(not\.)?(\w+)$/;
/** What a runner records as `expected` for an argument that is no primitive: the name of its type, which says nothing. */
const TYPE_NAME = /^(?:Object|Array)$/;

/** What an assertion's library call names as its expected value, as text. */
function libraryExpected(params: Record<string, unknown>): string | undefined {
  const texts = params.expectedText;
  if (Array.isArray(texts) && texts.length > 0) {
    const shown = texts.slice(0, 10).map((item) => {
      const expected = (item ?? {}) as { string?: unknown; regexSource?: unknown; regexFlags?: unknown };
      if (typeof expected.string === 'string') return quoted(expected.string);
      if (typeof expected.regexSource === 'string') {
        return hideSecretsInOutput(`/${expected.regexSource}/${String(expected.regexFlags ?? '')}`);
      }
      return CUT;
    });
    return shown.length === 1 ? shown[0] : `[${shown.join(', ')}]`;
  }
  if (typeof params.expectedNumber === 'number') return String(params.expectedNumber);
  const value = (params.expectedValue as { value?: unknown } | undefined)?.value;
  if (value && typeof value === 'object' && !holdsNothing(value)) {
    return shownValue(value, 0, { nodes: MAX_NODES });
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
      !!titled?.[1]?.includes('not ') || !!named?.[1] || library?.params?.isNot === true || parsed?.negated === true,
  };
  const matcher = titled?.[2] ?? named?.[2] ?? parsed?.assertion;
  if (matcher) assertion.matcher = matcher;
  const locator = typeof runner?.params?.locator === 'string' ? runner.params.locator : parsed?.locator;
  if (locator) assertion.locator = hideStepTextSecrets(locator).slice(0, MAX_SHOWN);
  const runnerExpected = runner?.params?.expected;
  const expected =
    parsed?.expected ??
    (typeof runnerExpected === 'string' && !TYPE_NAME.test(runnerExpected)
      ? hideStepTextSecrets(runnerExpected)
      : undefined) ??
    (library?.params ? libraryExpected(library.params) : undefined);
  if (expected) assertion.expected = secretField ? HIDDEN_VALUE : expected.slice(0, MAX_SHOWN);
  if (parsed?.received) assertion.received = secretField ? HIDDEN_VALUE : parsed.received.slice(0, MAX_SHOWN);
  const timeout = parsed?.timeoutMs ?? library?.params?.timeout;
  if (error && typeof timeout === 'number') assertion.timeoutMs = timeout;
  const title = runner?.title ?? library?.title;
  const message = parsed?.customMessage ?? (title && !titled ? title : undefined);
  if (message) assertion.message = hideStepTextSecrets(message).slice(0, MAX_SHOWN);
  return assertion;
}
