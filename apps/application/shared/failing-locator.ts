import { parsePlaywrightError, type ParsedPlaywrightError } from '#shared/error-parse';
import { locatorCallValues, parseLeafLocatorCall, type LocatorArg, type LocatorCall } from '#shared/locator-chain';

/** What the failing locator's leaf call targets, read with the shared locator parser. */
export interface FailingLocatorTarget {
  /** The leaf locating method (`getByRole`, `getByText`, `getByTestId`, `locator`, …). */
  method: string;
  /** The `getByRole` role. */
  role: string | null;
  /**
   * The name or text the leaf was built around: the `getByRole` `name` option or the first argument of a text
   * method. Null when the test gave a regex (`name: /save/i`).
   */
  name: string | null;
  /** That name when the test gave it as a regex. */
  nameRegex: { source: string; flags: string } | null;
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

/** The argument holding the name: the `getByRole` `name` option, or the first argument of a text method. */
function nameArg(call: LocatorCall): LocatorArg | undefined {
  if (TEXT_METHODS.has(call.method)) return call.args[0];
  if (call.method !== 'getByRole') return undefined;
  const options = call.args[1];
  return options?.type === 'object' ? options.entries.find(([key]) => key === 'name')?.[1] : undefined;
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
  const arg = nameArg(call);
  return {
    method: call.method,
    role: isRole ? first : null,
    name,
    nameRegex: arg?.type === 'regex' ? { source: arg.source, flags: arg.flags } : null,
    testId: call.method === 'getByTestId' ? first : null,
    exact: options.exact === true,
  };
}
