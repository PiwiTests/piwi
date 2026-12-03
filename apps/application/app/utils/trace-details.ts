/**
 * What the trace view's details tabs show of the selection: the span they narrow to, the console of the trace, the
 * facts of a call log and the trace's metadata, as plain values the tabs render.
 */
import { formatDuration, intervalToDuration } from 'date-fns';
import { PAGE_ERROR_TYPE } from '#shared/console-entries';
import type { CallLogFacts } from '#shared/call-log-facts';
import type { TraceModel, TraceModelAction, TraceModelEvent } from '~~/types/api';

/** A span of the trace, in ms on the clock of its actions. */
export interface TraceSpan {
  start: number;
  end: number;
}

/** A span Console and Network narrow to, with the words of its filter and of its empty list. */
export interface TraceScope extends TraceSpan {
  key: 'action' | 'range';
  label: string;
  /** What the tab says when nothing happened in it (`No message during this action.` reads `… during this action`). */
  words: string;
}

/** The span an action ran over: to its end, else to the trace's end for an action the trace never closed. */
export function actionSpan(action: TraceModelAction, traceEnd: number): TraceSpan {
  return { start: action.start, end: Math.max(action.start, action.end ?? traceEnd) };
}

/** The spans the details narrow to: the selected action's, then the range the time axis shows while zoomed. */
export function detailScopes(action: TraceModelAction | null, range: TraceSpan | null, traceEnd: number): TraceScope[] {
  const scopes: TraceScope[] = [];
  if (action)
    scopes.push({
      key: 'action',
      label: 'During this action',
      words: 'during this action',
      ...actionSpan(action, traceEnd),
    });
  if (range) scopes.push({ key: 'range', label: 'In the range shown', words: 'in the range shown', ...range });
  return scopes;
}

/** Whether a moment falls in a span, its ends included. */
export function within(at: number, span: TraceSpan): boolean {
  return at >= span.start && at <= span.end;
}

/** A span of the network list, on its own clock: ms after its first request. */
export interface NetworkWindow extends TraceSpan {
  key: string;
  label: string;
  /** What the list says when no request ran in it. */
  empty: string;
}

/**
 * The scopes on the network list's clock, given its zero on the actions' clock; null when that zero is unknown, so the
 * list keeps its own failure window.
 */
export function networkWindows(scopes: readonly TraceScope[], origin: number | undefined): NetworkWindow[] | null {
  if (origin === undefined) return null;
  return scopes.map((scope) => ({
    key: scope.key,
    label: scope.label,
    empty: `No request ran ${scope.words}.`,
    start: scope.start - origin,
    end: scope.end - origin,
  }));
}

/** Whether a request was in flight at any moment of a span. */
export function requestIn(request: { start: number; duration: number }, span: TraceSpan): boolean {
  return request.start <= span.end && request.start + request.duration >= span.start;
}

/** One line of the trace's console: a page's message or uncaught error, or what the test wrote. */
export interface TraceConsoleEntry {
  type: string;
  text: string;
  timestamp: number;
  /** The page that logged it; absent for what the test wrote. */
  pageId?: string;
}

/** The trace's console, in its order: a message by its level, a page error, and the test's stdout and stderr. */
export function traceConsoleEntries(events: readonly TraceModelEvent[]): TraceConsoleEntry[] {
  const entries: TraceConsoleEntry[] = [];
  for (const event of events) {
    const type =
      event.kind === 'console'
        ? (event.level ?? 'log')
        : event.kind === 'page-error'
          ? PAGE_ERROR_TYPE
          : event.kind === 'stdout' || event.kind === 'stderr'
            ? event.kind
            : null;
    if (type)
      entries.push({ type, text: event.text, timestamp: event.at, ...(event.pageId ? { pageId: event.pageId } : {}) });
  }
  return entries;
}

/** A labeled fact of a call log (`Resolved to`, `<button disabled>Pay now</button>`); `code` values render mono. */
export interface FactRow {
  label: string;
  value: string;
  code?: boolean;
}

/** What a call log says, as the Log tab lists it before the lines: only what it said. */
export function callLogFactRows(facts: CallLogFacts | undefined): FactRow[] {
  if (!facts) return [];
  const rows: FactRow[] = [];
  if (facts.stateLine) rows.push({ label: 'Last state', value: facts.stateLine, code: true });
  if (facts.matched !== undefined) {
    rows.push({ label: 'Matched', value: `${facts.matched} element${facts.matched === 1 ? '' : 's'}` });
  }
  if (facts.resolvedTo) rows.push({ label: 'Resolved to', value: facts.resolvedTo, code: true });
  if (facts.received !== undefined) rows.push({ label: 'Received', value: facts.received, code: true });
  if (facts.interceptedBy) rows.push({ label: 'Pointer events taken by', value: facts.interceptedBy, code: true });
  if (facts.waitedFor.length) rows.push({ label: 'Waited for', value: facts.waitedFor.join(', ') });
  if (facts.retries > 0) rows.push({ label: 'Retries', value: String(facts.retries) });
  return rows;
}

/** The emulation options of a browser context, as the Metadata tab names them, in its order. */
export const CONTEXT_OPTION_LABELS: Record<string, string> = {
  viewport: 'Viewport',
  deviceScaleFactor: 'Device scale factor',
  isMobile: 'Mobile',
  hasTouch: 'Touch',
  locale: 'Locale',
  timezoneId: 'Time zone',
  geolocation: 'Geolocation',
  colorScheme: 'Color scheme',
  reducedMotion: 'Reduced motion',
  forcedColors: 'Forced colors',
  contrast: 'Contrast',
  offline: 'Offline',
  bypassCSP: 'Bypass CSP',
  javaScriptEnabled: 'JavaScript enabled',
  serviceWorkers: 'Service workers',
  userAgent: 'User agent',
};

function optionValue(key: string, value: unknown): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  if (key === 'viewport' && typeof record?.width === 'number' && typeof record.height === 'number') {
    return `${record.width} × ${record.height}`;
  }
  if (key === 'geolocation' && typeof record?.latitude === 'number' && typeof record.longitude === 'number') {
    const accuracy = typeof record.accuracy === 'number' ? ` ± ${record.accuracy} m` : '';
    return `${record.latitude}, ${record.longitude}${accuracy}`;
  }
  return JSON.stringify(value) ?? String(value);
}

/** A context's emulation options as rows, the known ones in their order, then any other by its key. */
export function contextOptionRows(options: Record<string, unknown>): FactRow[] {
  const known = Object.keys(CONTEXT_OPTION_LABELS).filter((key) => options[key] !== undefined && options[key] !== null);
  const other = Object.keys(options).filter((key) => !(key in CONTEXT_OPTION_LABELS) && options[key] != null);
  return [...known, ...other].map((key) => ({
    label: CONTEXT_OPTION_LABELS[key] ?? key,
    value: optionValue(key, options[key]),
    code: key === 'userAgent',
  }));
}

const MISSING_WORDS: Record<TraceModel['missing'][number], string> = {
  snapshots: 'DOM snapshots',
  screenshots: 'screenshots',
  sources: 'sources',
  aria: 'accessibility trees',
};

/** What the trace says of the run that recorded it, as the Metadata tab's first rows. */
export function traceMetadataRows(model: TraceModel): FactRow[] {
  const rows: FactRow[] = [];
  if (model.playwrightVersion) rows.push({ label: 'Playwright', value: model.playwrightVersion });
  if (model.sdkLanguage) rows.push({ label: 'Language', value: model.sdkLanguage });
  const browsers = [...new Set(model.contexts.map((c) => c.browser).filter((b): b is string => !!b))];
  if (browsers.length) rows.push({ label: 'Browser', value: browsers.join(', ') });
  const platforms = [...new Set(model.contexts.map((c) => c.platform).filter((p): p is string => !!p))];
  if (platforms.length) rows.push({ label: 'Platform', value: platforms.join(', ') });
  if (model.testTimeout !== undefined) {
    const timeout =
      model.testTimeout === 0
        ? 'none'
        : formatDuration(intervalToDuration({ start: 0, end: model.testTimeout })) || `${model.testTimeout} ms`;
    rows.push({ label: 'Test timeout', value: timeout });
  }
  if (model.testIdAttribute) rows.push({ label: 'Test id attribute', value: model.testIdAttribute, code: true });
  const { actions, events, requests, frames } = model.counts;
  rows.push({
    label: 'Recorded',
    value: `${actions} action${actions === 1 ? '' : 's'}, ${events} event${events === 1 ? '' : 's'}, ${requests} request${requests === 1 ? '' : 's'}, ${frames} screencast frame${frames === 1 ? '' : 's'}`,
  });
  if (model.missing.length) {
    rows.push({ label: 'Recorded without', value: model.missing.map((part) => MISSING_WORDS[part]).join(', ') });
  }
  return rows;
}

/**
 * The view states that narrow the trace view's Console and Network lists: the page (`TraceActionDetails`), the span of
 * the console (`TraceActionDetails`), and the span and the type of the requests (`TraceNetworkList`). A mark that opens
 * a list shows it whole: each of these back to `all`, and the request list's text filter (`TRACE_LIST_SEARCH`) empty.
 */
export const TRACE_LIST_FILTERS = [
  'trace-details-page',
  'trace-console-scope',
  'trace-network-filter',
  'trace-network-type',
] as const;
export const TRACE_LIST_SEARCH = 'trace-network-search';
