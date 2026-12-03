/**
 * The trace model: what a trace holds, read from the trace alone, so a view of it needs no reporter data (an imported
 * trace, a local file, a running test). It lists the actions, pages and events, never a page's document or a body:
 * one action's details are read apart, when the action is selected (`buildTraceActionDetails`). Node-free, so the
 * server and the demo build it from the same parsed trace.
 */
import { snapshotFieldSecrets } from '@piwitests/core/live-inspect';
import {
  CUT_MARK,
  cutText,
  HIDDEN_VALUE,
  hideSecretsInError,
  hideSecretsInLog,
  hideSecretsInOutput,
  hideSecretsInText,
  isSecretLocator,
  isSecretName,
  knownValuesHider,
  namesSecretField,
} from '@piwitests/core/mask';
import { hideStepTextSecrets } from '@piwitests/core/step-analysis';
import type { AttemptCallLogs } from '#shared/attempt-diff';
import { callLogFacts, retryLineIndexes } from '#shared/call-log-facts';
import { stripAnsi } from '#shared/error-parse';
import { wallClockOf } from '#shared/video-actions';
import type {
  TraceActionKind,
  TraceActionResponse,
  TraceAssertion,
  TraceModel,
  TraceModelAction,
  TraceModelEvent,
  TraceSnapshotPhase,
} from '../../types/api';
import { readAssertion, shownStart } from './trace-call-values';
import {
  frameSnapshotMoment,
  SHOWN_CONTEXT_OPTIONS,
  type ParsedTraceData,
  type TraceAction,
  type TracePageEvent,
  type TraceSourceFrame,
} from './trace-events';
import {
  buildTraceCallStack,
  type RawStackFrame,
  type TraceResourceSnapshot,
  type TraceSourceReader,
  type TraceStacksIndex,
} from './trace-insights';

/** What the model needs besides the parsed trace. */
export interface TraceModelInput {
  network: readonly TraceResourceSnapshot[];
  stacks: TraceStacksIndex | null;
  /** Whether the trace embeds any source file, in either layout (`src/` or `resources/src@`). */
  embedsSources: boolean;
  /** The most actions listed: `MAX_MODEL_ACTIONS` by default. */
  maxActions?: number;
}

const RUNNER_KINDS: Record<string, TraceActionKind> = {
  'test.step': 'step',
  hook: 'hook',
  fixture: 'fixture',
  expect: 'expect',
  'test.attach': 'attach',
  'pw:api': 'api',
};

/** What an action is: a runner action by the step category it records as its method, a library call by its method. */
function kindOf(action: TraceAction): TraceActionKind {
  if (action.class === 'Test') return RUNNER_KINDS[action.method ?? ''] ?? 'step';
  return action.method === 'expect' ? 'expect' : 'api';
}

/** The first line of an error, its color codes and secrets removed. */
function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const line = hideSecretsInError(stripAnsi(text)).split('\n')[0]!.trim();
  return line ? cutText(line, 500) : undefined;
}

const PHASES: readonly TraceSnapshotPhase[] = ['before', 'action', 'after'];
/** The most actions and events a model lists, in time order; `counts` gives how many the trace holds. */
export const MAX_MODEL_ACTIONS = 10_000;
export const MAX_MODEL_EVENTS = 2_000;
/**
 * The most of what the test wrote the model lists among its events, its first and last lines half each, and the most
 * of its pages' openings, closings, navigations, dialogs and downloads, alike: the rest of {@link MAX_MODEL_EVENTS} goes
 * to the console messages and page errors, so neither pushes out the other.
 */
const MAX_MODEL_OUTPUT = 500;
const MAX_MODEL_PAGE_EVENTS = 500;

/** An event of the model before it is written: its time, and how to write it, run only for the events the model keeps. */
interface PendingEvent {
  at: number;
  show: () => TraceModelEvent;
}
/** The longest text a model or an action's details shows of one line, event or argument. */
const MAX_TEXT = 2000;

/** A field a trace's `context-options` event should hold as text: other shapes are dropped. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value.slice(0, 200) : undefined;
}

/**
 * The library calls that ran for each runner action the trace holds, by the runner action's id: the calls a test-runner
 * trace records twice, once as the runner's step and once as the browser's call.
 */
function callsOfRunners(actions: readonly TraceAction[]): Map<string, TraceAction[]> {
  const runners = new Set(actions.filter((a) => a.class === 'Test').map((a) => a.callId));
  const calls = new Map<string, TraceAction[]>();
  for (const action of actions) {
    if (action.class === 'Test' || !action.stepId || !runners.has(action.stepId)) continue;
    (calls.get(action.stepId) ?? calls.set(action.stepId, []).get(action.stepId)!).push(action);
  }
  return calls;
}

interface DomMoments {
  phases: Set<TraceSnapshotPhase>;
  pageId?: string;
  /** The page's address at each moment, as its main frame's snapshot recorded it. */
  urls: Partial<Record<TraceSnapshotPhase, string>>;
}

/**
 * The moments each action's page was captured at, the page and its address then, by the id of the action that
 * captured it: an action that records no page (a library call from Playwright 1.65) is placed by its snapshots.
 */
function domMoments(parsed: ParsedTraceData): Map<string, DomMoments> {
  const moments = new Map<string, DomMoments>();
  for (const snapshot of parsed.frameSnapshots) {
    if (snapshot.isMainFrame === false) continue;
    const moment = frameSnapshotMoment(snapshot);
    if (!moment) continue;
    const entry =
      moments.get(moment.callId) ?? moments.set(moment.callId, { phases: new Set(), urls: {} }).get(moment.callId)!;
    entry.phases.add(moment.phase);
    entry.pageId ??= snapshot.pageId;
    if (typeof snapshot.frameUrl === 'string' && snapshot.frameUrl) entry.urls[moment.phase] ??= snapshot.frameUrl;
  }
  return moments;
}

/**
 * The phases at which any of `parts` captured a file of one kind (an accessibility tree, a screenshot): before it, at
 * its input, and after it when an `after` capture of its own exists, apart from the input-time one.
 */
function capturedPhases(parts: readonly TraceAction[], kind: 'aria' | 'screen'): TraceSnapshotPhase[] {
  const files = (a: TraceAction) =>
    kind === 'aria'
      ? { before: a.ariaSnapshotBefore, action: a.ariaSnapshotAction, after: a.ariaSnapshotAfter }
      : { before: a.screenshotBefore, action: a.screenshotAction, after: a.screenshotAfter };
  return PHASES.filter((phase) =>
    parts.some((a) => {
      const f = files(a);
      return phase === 'after' ? !!f.after && f.after !== f.action : !!f[phase];
    }),
  );
}

/**
 * A page's event as the model lists it: a dialog's message and a download's file name and URL with their credentials
 * hidden, a page opened or closed with no text.
 */
function pageEventOf(
  wall: (ms: number) => number,
  hide: (text: string) => string,
): (event: TracePageEvent) => TraceModelEvent {
  return (event) => {
    const at = wall(event.timestamp);
    const page = event.pageId ? { pageId: event.pageId } : {};
    switch (event.kind) {
      case 'page-open':
        return {
          kind: 'page-open',
          at,
          text: '',
          ...page,
          ...(event.openerPageId ? { openerPageId: event.openerPageId } : {}),
        };
      case 'page-close':
        return { kind: 'page-close', at, text: '', ...page };
      case 'dialog':
        return {
          kind: 'dialog',
          at,
          text: hide(shownStart(event.message, MAX_TEXT, hideSecretsInOutput)),
          dialogType: event.dialogType,
          ...page,
        };
      case 'download':
        return {
          kind: 'download',
          at,
          text: hide(shownStart(event.suggestedFilename, MAX_TEXT, hideSecretsInText)),
          url: hide(shownUrl(event.url)),
          ...page,
        };
    }
  };
}

/**
 * An address as the model shows it (a download's, a page's), its credentials hidden: a `data:` address holds the file
 * itself, so only its media type is kept (`data:text/plain;charset=utf-8,…`).
 */
function shownUrl(url: string): string {
  const data = /^\s*data:([^,]{0,100})/i.exec(url);
  if (data) return `data:${data[1]},${CUT_MARK}`;
  return shownStart(url, MAX_TEXT, hideStepTextSecrets);
}

/** A page's navigation: the document request of its main frame, on the trace's wall clock. */
interface PageNavigation {
  pageId: string;
  at: number;
  url: string;
  status: number;
}

/** Whether a document request went to the address a call to `goto` asked for, which may be relative. */
function wentTo(requested: string, target: unknown): boolean {
  if (typeof target !== 'string' || !target) return false;
  try {
    const strip = (u: URL) => u.href.replace(/#.*$/, '');
    return strip(new URL(target, requested)) === strip(new URL(requested));
  } catch {
    return false;
  }
}

/**
 * Each page's navigations, in time order: the document requests of its main frame. A page's main frame is the frame its
 * DOM captures name main, else the frame of a document request to an address the page's `goto` asked for, else the
 * frame of its first document request; a request of another frame is an iframe's. A request recorded without the
 * trace's clock is placed by its date only when the model's times are dates too (`anchored`).
 */
function pageNavigations(
  parsed: ParsedTraceData,
  network: readonly TraceResourceSnapshot[],
  wall: (ms: number) => number,
  anchored: boolean,
): PageNavigation[] {
  const mainFrames = new Map<string, string>();
  for (const snapshot of parsed.frameSnapshots) {
    if (snapshot.isMainFrame && snapshot.pageId && snapshot.frameId && !mainFrames.has(snapshot.pageId)) {
      mainFrames.set(snapshot.pageId, snapshot.frameId);
    }
  }
  const gotos = parsed.actions.filter((a) => a.method === 'goto' && a.pageId);
  const documents = network
    .filter(
      (s) => s._resourceType === 'document' && typeof s.pageref === 'string' && typeof s.request?.url === 'string',
    )
    .map((s) => ({
      pageId: s.pageref!,
      frameId: s._frameref,
      at:
        typeof s._monotonicTime === 'number'
          ? wall(s._monotonicTime)
          : anchored
            ? Date.parse(s.startedDateTime ?? '')
            : Number.NaN,
      url: s.request!.url!,
      status: typeof s.response?.status === 'number' && s.response.status > 0 ? s.response.status : 0,
    }))
    .filter((d) => Number.isFinite(d.at))
    .sort((a, b) => a.at - b.at);
  for (const d of documents) {
    if (!d.frameId || mainFrames.has(d.pageId)) continue;
    if (gotos.some((a) => a.pageId === d.pageId && wentTo(d.url, a.params?.url))) mainFrames.set(d.pageId, d.frameId);
  }
  for (const d of documents) if (d.frameId && !mainFrames.has(d.pageId)) mainFrames.set(d.pageId, d.frameId);
  return documents
    .filter((d) => !d.frameId || d.frameId === mainFrames.get(d.pageId))
    .map(({ pageId, at, url, status }) => ({ pageId, at, url, status }));
}

/** When each try of a call that did not succeed ended (`retryLineIndexes`), in the trace's timebase. */
function retryTimes(action: TraceAction): number[] {
  const { log, logAt } = action;
  if (!log?.length || logAt?.length !== log.length) return [];
  return retryLineIndexes(log, !!action.error?.message).map((i) => logAt[i]!);
}

/** The most retries an action lists, its first and last half each. */
const MAX_RETRY_MOMENTS = 1_000;

/** The first and the last of `items`, `max` in all, half each, in their order. */
function firstAndLast<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const head = Math.ceil(max / 2);
  return [...items.slice(0, head), ...items.slice(items.length - (max - head))];
}

/**
 * Where the test made a call, from the `.stacks` file: the innermost frame of the first of its parts the file holds a
 * stack for. What a library trace, whose `before` events record no stack, has for a location.
 */
function stackLocation(parts: readonly TraceAction[], stacks: TraceStacksIndex | null): TraceSourceFrame | undefined {
  if (!stacks) return undefined;
  for (const part of parts) {
    const frame = stacks.byCallId.get(part.callId)?.[0];
    const file = frame ? stacks.files[frame[0]] : undefined;
    if (frame && file) return { file, line: frame[1], column: frame[2] };
  }
  return undefined;
}

/**
 * The trace model of a parsed trace (`TraceModel`). A runner action and the library calls it ran for are listed as one
 * action, as the trace viewer lists them: the runner's title, kind, times and location, with the calls' page, call
 * log, error, stack and captures. An action that records no location of its own takes its stack's (`stackLocation`).
 * The values the trace's secret fields held are hidden in every text it lists (`traceSecretValues`).
 */
export function buildTraceModel(parsed: ParsedTraceData, input: TraceModelInput): TraceModel {
  const anchoredWall = wallClockOf(parsed.contexts);
  const wall = anchoredWall ?? ((ms: number) => Math.round(ms));
  const callsOf = callsOfRunners(parsed.actions);
  const merged = new Set([...callsOf.values()].flat());
  const moments = domMoments(parsed);
  const stacked = (a: TraceAction) => !!input.stacks?.byCallId.get(a.callId)?.length;
  const hide = knownValuesHider(traceSecretValues(parsed));

  const actions: TraceModelAction[] = parsed.actions
    .filter((action) => !merged.has(action))
    .map((action) => {
      const parts = [action, ...(callsOf.get(action.callId) ?? [])];
      const phases = new Set(parts.flatMap((a) => [...(moments.get(a.callId)?.phases ?? [])]));
      const shown: TraceModelAction = {
        id: action.callId,
        kind: kindOf(action),
        title: hide(action.label ?? action.apiName),
        start: wall(action.startTime),
        has: {
          log: parts.some((a) => !!a.log?.length),
          stack: parts.some((a) => stacked(a) || !!a.inlineStack?.length),
          dom: PHASES.filter((phase) => phases.has(phase)),
          aria: capturedPhases(parts, 'aria'),
          screen: capturedPhases(parts, 'screen'),
        },
      };
      if (action.parentId) shown.parentId = action.parentId;
      const pageId =
        parts.find((a) => a.pageId)?.pageId ?? parts.map((a) => moments.get(a.callId)?.pageId).find(Boolean);
      if (pageId) shown.pageId = pageId;
      const urls: Partial<Record<TraceSnapshotPhase, string>> = {};
      for (const phase of PHASES) {
        const url = parts.map((a) => moments.get(a.callId)?.urls[phase]).find(Boolean);
        if (url) urls[phase] = hide(shownUrl(url));
      }
      if (Object.keys(urls).length) shown.urls = urls;
      if (action.group) shown.group = action.group;
      if (typeof action.endTime === 'number') shown.end = wall(action.endTime);
      const retried = parts.flatMap(retryTimes).sort((a, b) => a - b);
      if (retried.length) shown.retriedAt = firstAndLast(retried, MAX_RETRY_MOMENTS).map(wall);
      const error = firstLine(parts.find((a) => a.error?.message)?.error?.message);
      if (error) shown.error = hide(error);
      const location = action.location ?? stackLocation(parts, input.stacks);
      if (location) shown.location = location;
      const attachments = parts.flatMap((a) => a.attachments ?? []);
      if (attachments.length) shown.attachments = attachments.map((a) => ({ ...a, name: hide(a.name) }));
      const acted = parts.find((a) => a.box || a.point);
      if (acted) {
        const { box, point, inputViewport: viewport } = acted;
        shown.target = { ...(box ? { box } : {}), ...(point ? { point } : {}), ...(viewport ? { viewport } : {}) };
      }
      return shown;
    })
    .sort((a, b) => a.start - b.start);

  const pages = new Map<string, number>();
  const seePage = (id: string | undefined, at: number) => {
    if (id && (!pages.has(id) || at < pages.get(id)!)) pages.set(id, at);
  };
  for (const action of actions) seePage(action.pageId, action.start);
  for (const frame of parsed.screencastFrames) seePage(frame.pageId, wall(frame.timestamp));
  for (const event of parsed.pageEvents) seePage(event.pageId, wall(event.timestamp));
  const navigations = pageNavigations(parsed, input.network, wall, anchoredWall !== null);
  for (const navigation of navigations) seePage(navigation.pageId, navigation.at);
  const openers = new Map<string, string>();
  const closed = new Map<string, number>();
  for (const event of parsed.pageEvents) {
    if (event.kind === 'page-open' && event.openerPageId) openers.set(event.pageId, event.openerPageId);
    if (event.kind === 'page-close') closed.set(event.pageId, wall(event.timestamp));
  }

  const showPage = pageEventOf(wall, hide);
  const consoleSide = parsed.consoleEntries
    .map((entry): PendingEvent => {
      const at = wall(entry.timestamp ?? 0);
      return {
        at,
        show: () => {
          const text = hide(shownStart(stripAnsi(entry.text), MAX_TEXT, hideSecretsInText));
          const page = entry.pageId ? { pageId: entry.pageId } : {};
          return entry.type === 'pageerror'
            ? { kind: 'page-error', at, text, ...page }
            : { kind: 'console', at, text, level: entry.type, ...page };
        },
      };
    })
    .sort((a, b) => a.at - b.at);
  const pageSide = [
    ...parsed.pageEvents.map((event): PendingEvent => ({ at: wall(event.timestamp), show: () => showPage(event) })),
    ...navigations.map((navigation): PendingEvent => ({
      at: navigation.at,
      show: () => ({
        kind: 'navigation',
        at: navigation.at,
        text: hide(shownUrl(navigation.url)),
        pageId: navigation.pageId,
        status: navigation.status,
      }),
    })),
  ].sort((a, b) => a.at - b.at);
  const output = parsed.output.map((entry): PendingEvent => {
    const at = wall(entry.timestamp);
    return {
      at,
      show: () => ({
        kind: entry.stream,
        at,
        text: hide(shownStart(entry.text.trimEnd(), MAX_TEXT, hideSecretsInOutput)),
      }),
    };
  });
  const keptOutput = firstAndLast(output, MAX_MODEL_OUTPUT);
  const keptPageSide = firstAndLast(pageSide, MAX_MODEL_PAGE_EVENTS);
  const events = [
    ...consoleSide.slice(0, MAX_MODEL_EVENTS - keptOutput.length - keptPageSide.length),
    ...keptPageSide,
    ...keptOutput,
  ]
    .sort((a, b) => a.at - b.at)
    .map((event) => event.show());

  const end = wall(parsed.traceEndTime);
  let start = end;
  for (const at of [actions[0]?.start, events[0]?.at, ...pages.values()])
    if (at !== undefined && at < start) start = at;

  const context = parsed.contexts.find((c) => c.origin === 'library') ?? parsed.contexts[0];
  const missing: TraceModel['missing'] = [];
  if (parsed.frameSnapshots.length === 0) missing.push('snapshots');
  const screenshots = parsed.actions.some((a) => a.screenshotBefore || a.screenshotAfter);
  if (parsed.screencastFrames.length === 0 && !screenshots) missing.push('screenshots');
  if (!input.embedsSources) missing.push('sources');
  if (!parsed.actions.some((a) => a.ariaSnapshotBefore || a.ariaSnapshotAfter)) missing.push('aria');

  const model: TraceModel = {
    start,
    end: Math.max(start, end),
    contexts: parsed.contexts.map((c) => {
      const options: Record<string, unknown> = {};
      for (const key of SHOWN_CONTEXT_OPTIONS) if (c.options?.[key] !== undefined) options[key] = c.options[key];
      const origin = text(c.origin);
      const browser = text(c.browserName);
      const platform = text(c.platform);
      const title = text(c.title);
      return {
        ...(origin ? { origin } : {}),
        ...(browser ? { browser } : {}),
        ...(platform ? { platform } : {}),
        ...(title ? { title: hideSecretsInText(title) } : {}),
        options,
      };
    }),
    pages: [...pages]
      .map(([id, firstSeen]) => {
        const page: TraceModel['pages'][number] = { id, firstSeen };
        const context = parsed.pageContexts?.[id];
        if (context !== undefined) page.context = context;
        const opener = openers.get(id);
        if (opener) page.openerId = opener;
        if (closed.has(id)) page.closed = closed.get(id);
        return page;
      })
      .sort((a, b) => a.firstSeen - b.firstSeen),
    actions: actions.slice(0, input.maxActions ?? MAX_MODEL_ACTIONS),
    events,
    errors: parsed.errors
      .slice(0, 100)
      .map((e) => firstLine(e.message))
      .filter((line): line is string => !!line)
      .map(hide),
    counts: {
      actions: actions.length,
      events: consoleSide.length + pageSide.length + output.length,
      requests: input.network.length,
      frames: parsed.screencastFrames.length,
    },
    missing,
  };
  const playwrightVersion = text(context?.playwrightVersion);
  const sdkLanguage = text(context?.sdkLanguage);
  const testIdAttribute = text(context?.testIdAttributeName);
  if (playwrightVersion) model.playwrightVersion = playwrightVersion;
  if (sdkLanguage) model.sdkLanguage = sdkLanguage;
  if (testIdAttribute) model.testIdAttribute = testIdAttribute;
  const testTimeout = parsed.contexts.find((c) => typeof c.testTimeout === 'number')?.testTimeout;
  if (testTimeout !== undefined) model.testTimeout = testTimeout;
  // The parser names the last action of a trace that ended in a timeout: a trace that failed nowhere names none.
  const failing = parsed.failingAction;
  if (failing && (failing.error || parsed.errors.length > 0)) {
    model.failingActionId = merged.has(failing) ? failing.stepId! : failing.callId;
  }
  return model;
}

/** An action id as a trace writes one (`call@13`, `pw:api@44`, `expect@7`): what the action route accepts. */
export function isTraceActionId(id: string): boolean {
  return /^[\w.:-]{1,80}@[\w.:-]{1,80}$/.test(id);
}

/** Library methods whose `value` or `text` argument is the text they type (`Frame.fill`, `Page.keyboardType`). */
const TYPING_METHODS = new Set(['fill', 'type', 'keyboardType', 'keyboardInsertText']);
/** How a runner action that types titles itself: its text is then its `value` argument. */
const TYPING_TITLE = /^(?:Fill|Type|Insert)\b/;
const MAX_PARAM_DEPTH = 4;

/**
 * An argument as an action's details show it, `depth` levels deep at most: the value of a key named like a credential
 * (`password`, `httpCredentials`, `cookies`) hidden whole, as is the value of a pair whose name is one (a header's
 * `{ name, value }`), and the credentials in any text (`hideStepTextSecrets`).
 */
function shownValue(value: unknown, depth: number, key?: string): unknown {
  if (key && isSecretName(key) && value != null && value !== '' && typeof value !== 'boolean') return HIDDEN_VALUE;
  if (typeof value === 'string') return hideStepTextSecrets(value).slice(0, MAX_TEXT);
  if (!value || typeof value !== 'object') return value;
  if (depth >= MAX_PARAM_DEPTH) return '…';
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => shownValue(item, depth + 1));
  const record = value as Record<string, unknown>;
  const secretPair = typeof record.name === 'string' && 'value' in record && isSecretName(record.name);
  return Object.fromEntries(
    Object.entries(record)
      .slice(0, 50)
      .map(([k, v]) => [k, secretPair && k === 'value' ? HIDDEN_VALUE : shownValue(v, depth + 1, k)]),
  );
}

/** Whether an action types text: a library call's fill or typing, or a runner action titled as one. */
function typesText(action: TraceAction): boolean {
  return action.class === 'Test' ? TYPING_TITLE.test(action.title ?? '') : TYPING_METHODS.has(action.method ?? '');
}

/** An action's arguments, the text it typed hidden as its title hides it. */
function shownParams(action: TraceAction): Record<string, unknown> | undefined {
  if (!action.params) return undefined;
  const typing = typesText(action);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(action.params)) {
    out[key] =
      typing && (key === 'value' || key === 'text') && typeof value === 'string'
        ? HIDDEN_VALUE
        : shownValue(value, 1, key);
  }
  return out;
}

/**
 * Whether an action reads a field that holds a secret: its locator names one (`getByLabel('Password')`, a library
 * call's `internal:label="Password"i`), or its call log says so (`namesSecretField`: it resolved to a password field).
 */
function readsSecretField(parts: readonly TraceAction[]): boolean {
  return parts.some(
    (a) =>
      (typeof a.params?.locator === 'string' && isSecretLocator(a.params.locator)) ||
      (typeof a.params?.selector === 'string' && isSecretLocator(a.params.selector)) ||
      (!!a.log?.length && namesSecretField(a.log.join('\n'))),
  );
}

/** The values the trace's secret fields held, by parsed trace: read once, never part of what a view gets. */
const secretValuesOf = new WeakMap<ParsedTraceData, readonly string[]>();

/**
 * The values the trace's fields that hold a secret held, read from its DOM snapshots (`snapshotFieldSecrets`), and the
 * text each fill or typing typed into such a field: what an action's details hide wherever they show them
 * (`knownValuesHider`), so what one call typed or read there shows in no other call's result, assertion or log.
 */
function traceSecretValues(parsed: ParsedTraceData): readonly string[] {
  const known = secretValuesOf.get(parsed);
  if (known) return known;
  const values = new Set<string>();
  for (const snapshot of parsed.frameSnapshots) {
    for (const value of snapshotFieldSecrets(snapshot.html) ?? []) values.add(value);
  }
  for (const action of parsed.actions) {
    const typed = action.params?.value ?? action.params?.text;
    if (typeof typed === 'string' && typed.trim() && typesText(action) && readsSecretField([action])) values.add(typed);
  }
  const out = [...values];
  secretValuesOf.set(parsed, out);
  return out;
}

/** A value of an action's details with `hide` applied to each of its texts. */
function hiddenIn(value: unknown, hide: (text: string) => string): unknown {
  if (typeof value === 'string') return hide(value);
  if (Array.isArray(value)) return value.map((item) => hiddenIn(item, hide));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hiddenIn(item, hide)]));
}

/**
 * A part of a call's result (`"hunter2"`, `{ code: 42 }`) with the trace's secret values hidden in it, and whole when it
 * is a string that is one of them, however short.
 */
function hiddenResult(text: string, hide: (text: string) => string): string {
  const shown = hide(text);
  if (shown === JSON.stringify(HIDDEN_VALUE)) return HIDDEN_VALUE;
  if (shown !== text || !text.startsWith('"')) return shown;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'string' && hide(value) === HIDDEN_VALUE ? HIDDEN_VALUE : shown;
  } catch {
    return shown;
  }
}

/** An assertion's details with `hide` applied to what it shows of the page and the test. */
function hiddenAssertion(assertion: TraceAssertion, hide: (text: string) => string): TraceAssertion {
  const shown = { ...assertion };
  for (const key of ['locator', 'expected', 'received', 'message'] as const) {
    const text = shown[key];
    if (text !== undefined) shown[key] = hide(text);
  }
  return shown;
}

/** An assertion argument that names what it expected (`expected`, a library call's `expectedText`). */
const EXPECTED_PARAM = /^expected/;

/**
 * A call log as an action's details show it: what `hideSecretsInLog` hides (the text a call typed, a secret header's
 * value, a password field's value, the values an assertion on a secret field quotes), then any credential's shape.
 */
function shownLog(lines: readonly string[], secretField: boolean): string[] {
  return hideSecretsInLog(stripAnsi(lines.join('\n')), secretField)
    .split('\n')
    .map((line) => hideSecretsInText(line).slice(0, MAX_TEXT));
}

/** The most lines of a call log an action's details show. */
const MAX_LOG_LINES = 500;

/**
 * When each line of a call log as the details show it was recorded (`shownLog` keeps a line that holds a line break as
 * several), on the wall clock; null when a part records no time for its lines, or the shown lines do not match them.
 */
function shownLogTimes(
  parts: readonly TraceAction[],
  lines: readonly string[],
  shownCount: number,
  wall: (ms: number) => number,
): number[] | null {
  const times: number[] = [];
  for (const part of parts) {
    if (!part.log?.length) continue;
    if (part.logAt?.length !== part.log.length) return null;
    times.push(...part.logAt);
  }
  if (times.length < lines.length) return null;
  const at = lines.flatMap((line, i) => Array<number>(stripAnsi(line).split('\n').length).fill(wall(times[i]!)));
  return at.length === shownCount ? at : null;
}

/** A stacks index holding one action's inline stack alone, which `buildTraceCallStack` reads as a `.stacks` file's. */
function inlineStackIndex(id: string, frames: readonly TraceSourceFrame[]): TraceStacksIndex {
  const files = [...new Set(frames.map((f) => f.file))];
  const raw = frames.map((f): RawStackFrame => [files.indexOf(f.file), f.line, f.column, f.function]);
  return { files, byCallId: new Map([[id, raw]]) };
}

/** What one action's details need besides the parsed trace and its model. */
export interface TraceActionInput {
  stacks: TraceStacksIndex | null;
  readSource: TraceSourceReader;
  /** The test's project-relative spec path: its stack's paths are shown relative to the project. */
  knownTestFilePath?: string | null;
}

/**
 * One action of the model in detail (`TraceActionResponse`): its arguments, call log, error, return value, assertion
 * and stack, a runner action reading those of the library calls that ran for it when it holds none of its
 * own. What a call read from a field that holds a secret, its return value or what it expected, is hidden whole, and
 * the values the trace's secret fields held are hidden wherever they show (`traceSecretValues`).
 */
export async function buildTraceActionDetails(
  parsed: ParsedTraceData,
  model: TraceModel,
  id: string,
  input: TraceActionInput,
): Promise<TraceActionResponse> {
  const shown = model.actions.find((a) => a.id === id);
  const calls = callsOfRunners(parsed.actions).get(id) ?? [];
  const action = parsed.actions.find((a) => a.callId === id && !calls.includes(a));
  if (!action || !shown) return { status: 'no-action' };
  const parts = [action, ...calls];
  const response: TraceActionResponse = { status: 'ok', action: shown };
  const hide = knownValuesHider(traceSecretValues(parsed));
  const secretField = readsSecretField(parts);
  const params = shownParams(parts.find((a) => a.params && Object.keys(a.params).length > 0) ?? action);
  if (params) {
    for (const key of Object.keys(params)) {
      if (secretField && shown.kind === 'expect' && EXPECTED_PARAM.test(key)) params[key] = HIDDEN_VALUE;
    }
    response.params = hiddenIn(params, hide) as Record<string, unknown>;
  }
  const log = parts.flatMap((a) => a.log ?? []);
  if (log.length) {
    const lines = log.slice(0, MAX_LOG_LINES);
    const failed = parts.some((a) => a.error?.message);
    response.log = shownLog(lines, secretField).map(hide);
    response.facts = callLogFacts(response.log, failed);
    if (log.length > lines.length) response.facts.retries = retryLineIndexes(log, failed).length;
    const at = shownLogTimes(parts, lines, response.log.length, wallClockOf(parsed.contexts) ?? Math.round);
    if (at) response.logAt = at;
  }
  const error = parts.find((a) => a.error?.message)?.error?.message;
  if (error) response.error = hide(cutText(hideSecretsInError(stripAnsi(error)), 5000));
  const result = parts.findLast((a) => a.result)?.result;
  if (result) {
    response.returned = Object.fromEntries(
      Object.entries(result).map(([key, text]) => [key, secretField ? HIDDEN_VALUE : hiddenResult(text, hide)]),
    );
  }
  if (shown.kind === 'expect') {
    response.assertion = hiddenAssertion(readAssertion({ parts, error: response.error, secretField }), hide);
  }
  const options = { knownTestFilePath: input.knownTestFilePath, callId: id };
  response.stack = input.stacks
    ? await buildTraceCallStack(parsed, input.stacks, input.readSource, options)
    : { status: 'no-stacks' };
  const inline = parts.find((a) => a.inlineStack?.length)?.inlineStack;
  if (response.stack.status === 'no-stacks' && inline) {
    response.stack = await buildTraceCallStack(parsed, inlineStackIndex(id, inline), input.readSource, options);
  }
  return response;
}

/**
 * What the call log of each action of the model says (`AttemptCallLogs`), in the model's order: the actions with a call
 * log, their typed text hidden, and which of them failed: the failing action, else the last action with an error (a
 * soft assertion has no call log). What the Attempts tab compares between two attempts.
 */
export function traceCallLogs(parsed: ParsedTraceData, model: TraceModel): AttemptCallLogs {
  const callsOf = callsOfRunners(parsed.actions);
  const merged = new Set([...callsOf.values()].flat());
  const byId = new Map(parsed.actions.filter((a) => !merged.has(a)).map((a) => [a.callId, a]));
  const out: AttemptCallLogs = { actions: [] };
  let failing: number | undefined;
  let errored: number | undefined;
  for (const shown of model.actions) {
    if (!shown.has.log) continue;
    const action = byId.get(shown.id);
    if (!action) continue;
    const parts = [action, ...(callsOf.get(shown.id) ?? [])];
    const lines = parts.flatMap((a) => a.log ?? []).slice(0, 500);
    if (shown.id === model.failingActionId) failing = out.actions.length;
    else if (shown.error) errored = out.actions.length;
    const failed = parts.some((a) => a.error?.message);
    out.actions.push({ title: shown.title, facts: callLogFacts(shownLog(lines, readsSecretField(parts)), failed) });
  }
  const index = failing ?? errored;
  if (index !== undefined) out.failingIndex = index;
  return out;
}
