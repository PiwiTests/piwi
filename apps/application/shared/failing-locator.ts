import { parsePlaywrightError, type ParsedPlaywrightError } from '#shared/error-parse';
import { locatorCallValues, parseLeafLocatorCall, type LocatorCall } from '#shared/locator-chain';

/** What the failing locator's leaf call targets, read with the shared locator parser. */
export interface FailingLocatorTarget {
  /** The leaf locating method (`getByRole`, `getByText`, `getByTestId`, `locator`, …). */
  method: string;
  /** The `getByRole` role. */
  role: string | null;
  /** The name or text the leaf was built around: the `getByRole` `name` option or the first argument of a text method. */
  name: string | null;
  /** That name when the test gave a regex (`name: /save/i`); `name` is null then. */
  namePattern: RegExp | null;
  /** The `getByTestId` test id. */
  testId: string | null;
  /** True for `{ exact: true }`. */
  exact: boolean;
}

/** Methods whose first argument is the text the element is found by. */
const TEXT_METHODS: ReadonlySet<string> = new Set([
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByAltText',
  'getByTitle',
]);

function leafCall(parsed: Pick<ParsedPlaywrightError, 'locator' | 'leafLocator'>): LocatorCall | null {
  for (const expr of [parsed.locator, parsed.leafLocator]) {
    const call = expr ? parseLeafLocatorCall(expr) : null;
    if (call) return call;
  }
  return null;
}

function regexOf(call: LocatorCall, key: 'name' | null): RegExp | null {
  const options = call.args.find((a) => a.type === 'object');
  const arg =
    key === null
      ? call.args[0]
      : options?.type === 'object'
        ? options.entries.find(([k]) => k === key)?.[1]
        : undefined;
  if (arg?.type !== 'regex') return null;
  try {
    return new RegExp(arg.source, arg.flags);
  } catch {
    return null;
  }
}

/**
 * The failing locator's target, from a Playwright error's text or from an
 * already parsed error: the leaf locating call of `locator` (or of
 * `leafLocator` when the chain does not parse), read by
 * `@piwitests/core/locator-chain`. Null when the error names no locator.
 */
export function failingLocatorTarget(
  error: string | null | undefined | Pick<ParsedPlaywrightError, 'locator' | 'leafLocator'>,
): FailingLocatorTarget | null {
  if (error == null) return null;
  const parsed = typeof error === 'string' ? parsePlaywrightError(error) : error;
  const call = leafCall(parsed);
  if (!call) return null;

  const values = locatorCallValues(call);
  const first = typeof values[0] === 'string' ? values[0] : null;
  const options = values.find((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) ?? {};
  const isRole = call.method === 'getByRole';
  const isText = TEXT_METHODS.has(call.method);

  const name = isRole ? (typeof options.name === 'string' ? options.name : null) : isText ? first : null;
  const namePattern = name === null ? (isRole ? regexOf(call, 'name') : isText ? regexOf(call, null) : null) : null;
  return {
    method: call.method,
    role: isRole ? first : null,
    name,
    namePattern,
    testId: call.method === 'getByTestId' ? first : null,
    exact: options.exact === true,
  };
}
