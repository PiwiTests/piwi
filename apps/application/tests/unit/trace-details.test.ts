import { describe, expect, it } from 'vitest';
import { SHOWN_CONTEXT_OPTIONS } from '../../server/utils/trace-events';
import { callLogFacts } from '#shared/call-log-facts';
import { PAGE_ERROR_TYPE } from '#shared/console-entries';
import type { TraceModel, TraceModelAction } from '../../types/api';
import {
  CONTEXT_OPTION_LABELS,
  actionSpan,
  callLogFactRows,
  contextOptionRows,
  detailScopes,
  networkWindows,
  requestIn,
  traceConsoleEntries,
  traceMetadataRows,
  within,
} from '../../app/utils/trace-details';

const action = (over: Partial<TraceModelAction> = {}): TraceModelAction => ({
  id: 'call@1',
  kind: 'api',
  title: 'Click',
  start: 1_000,
  end: 1_400,
  has: { log: true, stack: true, dom: [], aria: [], screen: [] },
  ...over,
});

describe('the span the details narrow to', () => {
  it('is the action’s, to the trace’s end for an action never closed', () => {
    expect(actionSpan(action(), 9_000)).toEqual({ start: 1_000, end: 1_400 });
    expect(actionSpan(action({ end: undefined }), 9_000)).toEqual({ start: 1_000, end: 9_000 });
  });

  it('offers the action, then the range the axis shows', () => {
    expect(detailScopes(action(), null, 9_000).map((s) => s.key)).toEqual(['action']);
    const scopes = detailScopes(action(), { start: 0, end: 500 }, 9_000);
    expect(scopes.map((s) => [s.key, s.label, s.start, s.end])).toEqual([
      ['action', 'During this action', 1_000, 1_400],
      ['range', 'In the range shown', 0, 500],
    ]);
    expect(detailScopes(null, null, 9_000)).toEqual([]);
  });

  it('places the scopes on the network list’s clock, or none when its zero is unknown', () => {
    const scopes = detailScopes(action(), null, 9_000);
    expect(networkWindows(scopes, 900)).toEqual([
      { key: 'action', label: 'During this action', empty: 'No request ran during this action.', start: 100, end: 500 },
    ]);
    expect(networkWindows(scopes, undefined)).toBeNull();
  });

  it('counts a moment and a request in flight at either end', () => {
    const span = { start: 100, end: 500 };
    expect([99, 100, 500, 501].map((at) => within(at, span))).toEqual([false, true, true, false]);
    expect(requestIn({ start: 0, duration: 100 }, span)).toBe(true);
    expect(requestIn({ start: 500, duration: 10 }, span)).toBe(true);
    expect(requestIn({ start: 0, duration: 99 }, span)).toBe(false);
    expect(requestIn({ start: 501, duration: 10 }, span)).toBe(false);
  });
});

describe('traceConsoleEntries', () => {
  it('keeps the messages, the page errors and what the test wrote, in order', () => {
    const entries = traceConsoleEntries([
      { kind: 'console', at: 1, text: 'ready', level: 'warning' },
      { kind: 'page-open', at: 2, text: '' },
      { kind: 'page-error', at: 3, text: 'TypeError: x is undefined' },
      { kind: 'stdout', at: 4, text: 'seeded 3 users' },
      { kind: 'dialog', at: 5, text: 'Leave?', dialogType: 'confirm' },
      { kind: 'console', at: 6, text: 'plain' },
    ]);
    expect(entries).toEqual([
      { type: 'warning', text: 'ready', timestamp: 1 },
      { type: PAGE_ERROR_TYPE, text: 'TypeError: x is undefined', timestamp: 3 },
      { type: 'stdout', text: 'seeded 3 users', timestamp: 4 },
      { type: 'log', text: 'plain', timestamp: 6 },
    ]);
  });
});

describe('callLogFactRows', () => {
  it('lists what the log says, and nothing it did not', () => {
    const facts = callLogFacts(
      [
        "waiting for getByRole('button', { name: 'Pay now' })",
        '  - locator resolved to <button disabled>Pay now</button>',
        'attempting click action',
        '  - waiting for element to be visible, enabled and stable',
        '  - element is not enabled',
        'retrying click action',
        '  - element is not enabled',
      ],
      true,
    );
    const rows = callLogFactRows(facts);
    expect(rows.map((r) => r.label)).toContain('Resolved to');
    expect(rows.find((r) => r.label === 'Resolved to')!.value).toBe('<button disabled>Pay now</button>');
    expect(rows.find((r) => r.label === 'Retries')!.value).toBe('1');
    expect(callLogFactRows(undefined)).toEqual([]);
    expect(callLogFactRows({ failed: false, retries: 0, waitedFor: [] })).toEqual([]);
  });
});

describe('the trace’s metadata', () => {
  it('names every emulation option the model gives', () => {
    expect(Object.keys(CONTEXT_OPTION_LABELS)).toEqual([...SHOWN_CONTEXT_OPTIONS]);
  });

  it('reads an option as a person would', () => {
    const rows = contextOptionRows({
      userAgent: 'Mozilla/5.0',
      viewport: { width: 1280, height: 720 },
      isMobile: false,
      geolocation: { latitude: 48.85, longitude: 2.35, accuracy: 10 },
      locale: 'fr-FR',
      somethingNew: { a: 1 },
      colorScheme: null,
    });
    expect(rows.map((r) => [r.label, r.value])).toEqual([
      ['Viewport', '1280 × 720'],
      ['Mobile', 'No'],
      ['Locale', 'fr-FR'],
      ['Geolocation', '48.85, 2.35 ± 10 m'],
      ['User agent', 'Mozilla/5.0'],
      ['somethingNew', '{"a":1}'],
    ]);
  });

  it('says what recorded the trace and what it holds', () => {
    const model = {
      playwrightVersion: '1.65.0',
      sdkLanguage: 'javascript',
      testTimeout: 30_000,
      contexts: [{ options: {} }, { browser: 'chromium', platform: 'linux', options: {} }],
      counts: { actions: 1, events: 2, requests: 3, frames: 0 },
      missing: ['sources'],
    } as unknown as TraceModel;
    expect(traceMetadataRows(model).map((r) => [r.label, r.value])).toEqual([
      ['Playwright', '1.65.0'],
      ['Language', 'javascript'],
      ['Browser', 'chromium'],
      ['Platform', 'linux'],
      ['Test timeout', '30 seconds'],
      ['Recorded', '1 action, 2 events, 3 requests, 0 screencast frames'],
      ['Recorded without', 'sources'],
    ]);
    const timeout = (testTimeout: number) =>
      traceMetadataRows({ ...model, testTimeout }).find((r) => r.label === 'Test timeout')?.value;
    expect(timeout(300_000)).toBe('5 minutes');
    expect(timeout(90_000)).toBe('1 minute 30 seconds');
    expect(timeout(3_600_000)).toBe('1 hour');
    expect(timeout(0)).toBe('none');
  });
});
