import { describe, expect, it, vi } from 'vitest';
import type { TraceModelAction, TraceModelResponse } from '~~/types/api';
import { storedTraceSource, type StoredTraceSourceOptions } from '~/utils/trace-source';

function action(
  id: string,
  dom: TraceModelAction['has']['dom'],
  captures: Partial<Pick<TraceModelAction['has'], 'aria' | 'screen'>> = {},
): TraceModelAction {
  const has = { log: false, stack: false, dom, aria: [], screen: [], ...captures };
  return { id, kind: 'api', title: id, start: 0, has };
}

const MODEL: TraceModelResponse = {
  status: 'ok',
  model: {
    start: 0,
    end: 1,
    contexts: [],
    pages: [],
    actions: [
      action('call@1', ['before', 'after']),
      action('call@2', ['action'], { screen: ['before', 'action'], aria: ['action'] }),
      action('call@3', []),
    ],
    events: [],
    errors: [],
    counts: { actions: 3, events: 0, requests: 0, frames: 0 },
    missing: [],
  },
};

/** A fetch that answers each route from `answers` and records every call. */
function fakeFetch(answers: Record<string, unknown>) {
  const calls: Array<{ path: string; query?: Record<string, string>; responseType?: 'text' }> = [];
  const fetch = vi.fn(async (path: string, options?: { query?: Record<string, string>; responseType?: 'text' }) => {
    calls.push({
      path,
      query: options?.query,
      ...(options?.responseType ? { responseType: options.responseType } : {}),
    });
    const route = path.slice(path.lastIndexOf('/') + 1);
    if (!(route in answers)) throw new Error(`no answer for ${route}`);
    return answers[route];
  }) as unknown as StoredTraceSourceOptions['fetch'];
  return { fetch, calls };
}

describe('storedTraceSource', () => {
  it('reads each part from its route of the execution', async () => {
    const { fetch, calls } = fakeFetch({
      'trace-model': MODEL,
      'trace-action': { status: 'ok' },
      'trace-frames': { status: 'ok', pages: [], total: 0, capped: false },
      'trace-network': { status: 'ok' },
      'trace-network-body': { status: 'ok' },
    });
    const source = storedTraceSource(7, { fetch, baseURL: '/' });
    await source.model();
    await source.action('call@1');
    await source.frames();
    await source.network();
    await source.body('abc');
    expect(calls).toEqual([
      { path: '/api/test-run-cases/7/trace-model', query: undefined },
      { path: '/api/test-run-cases/7/trace-action', query: { action: 'call@1' } },
      { path: '/api/test-run-cases/7/trace-frames', query: undefined },
      { path: '/api/test-run-cases/7/trace-network', query: undefined },
      { path: '/api/test-run-cases/7/trace-network-body', query: { sha1: 'abc' } },
    ]);
  });

  it('reads the model once, and again after a read that failed', async () => {
    let fail = true;
    const fetch = vi.fn(async () => {
      if (fail) {
        fail = false;
        throw new Error('offline');
      }
      return MODEL;
    }) as unknown as StoredTraceSourceOptions['fetch'];
    const source = storedTraceSource(7, { fetch, baseURL: '/' });
    await expect(source.model()).rejects.toThrow('offline');
    expect(await source.model()).toBe(MODEL);
    await source.model();
    await source.snapshotDocument('call@1', 'before');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('serves a captured snapshot exactly from the read-only frame route, under the base path', async () => {
    const { fetch } = fakeFetch({ 'trace-model': MODEL });
    const source = storedTraceSource(7, { fetch, baseURL: '/piwi/' });
    expect(await source.snapshotDocument('call@1', 'before')).toEqual({
      url: '/piwi/api/test-run-cases/7/dom-snapshot-frame?mode=readonly&callId=call%401&phase=before&exact=1',
    });
    expect(await source.snapshotDocument('call@1', 'after')).toEqual({
      url: '/piwi/api/test-run-cases/7/dom-snapshot-frame?mode=readonly&callId=call%401&phase=after&exact=1',
    });
    expect(await source.snapshotDocument('call@2', 'action')).toEqual({
      url: '/piwi/api/test-run-cases/7/dom-snapshot-frame?mode=readonly&callId=call%402&phase=action&exact=1',
    });
    expect(source.image('page@1-1.jpeg')).toBe('/piwi/api/test-run-cases/7/trace-frame?name=page%401-1.jpeg');
  });

  it('answers null for a moment the trace did not capture, without asking for the page', async () => {
    const { fetch, calls } = fakeFetch({ 'trace-model': MODEL });
    const source = storedTraceSource(7, { fetch, baseURL: '/', demo: true });
    expect(await source.snapshotDocument('call@2', 'before')).toBeNull();
    // A capture at the action's input is not its page after it.
    expect(await source.snapshotDocument('call@2', 'after')).toBeNull();
    expect(await source.snapshotDocument('call@3', 'after')).toBeNull();
    expect(await source.snapshotDocument('call@9', 'after')).toBeNull();
    expect(calls.map((c) => c.path)).toEqual(['/api/test-run-cases/7/trace-model']);
  });

  it('serves a screenshot and an accessibility tree only at a moment the trace captured', async () => {
    const tree = JSON.stringify([{ role: 'button', name: 'Pay' }]);
    const { fetch, calls } = fakeFetch({ 'trace-model': MODEL, 'trace-snapshot': tree });
    const source = storedTraceSource(7, { fetch, baseURL: '/demo/' });
    expect(await source.screenshot('call@2', 'action')).toBe(
      '/demo/api/test-run-cases/7/trace-snapshot?callId=call%402&kind=screen&phase=action',
    );
    expect(await source.screenshot('call@2', 'after')).toBeNull();
    expect(await source.screenshot('call@1', 'before')).toBeNull();
    expect(await source.ariaTree('call@2', 'action')).toBe('- button "Pay"');
    expect(await source.ariaTree('call@2', 'before')).toBeNull();
    expect(calls.slice(1)).toEqual([
      {
        path: '/api/test-run-cases/7/trace-snapshot',
        query: { callId: 'call@2', kind: 'aria', phase: 'action' },
        responseType: 'text',
      },
    ]);
  });

  it('reads an empty accessibility tree as empty, and one it cannot read as none', async () => {
    const empty = storedTraceSource(7, {
      fetch: fakeFetch({ 'trace-model': MODEL, 'trace-snapshot': '[]' }).fetch,
      baseURL: '/',
    });
    expect(await empty.ariaTree('call@2', 'action')).toBe('');
    const broken = storedTraceSource(7, {
      fetch: fakeFetch({ 'trace-model': MODEL, 'trace-snapshot': '{' }).fetch,
      baseURL: '/',
    });
    expect(await broken.ariaTree('call@2', 'action')).toBeNull();
  });

  it('answers null for every moment of an execution with no trace', async () => {
    const { fetch } = fakeFetch({ 'trace-model': { status: 'no-trace' } });
    const source = storedTraceSource(7, { fetch, baseURL: '/' });
    expect(await source.snapshotDocument('call@1', 'before')).toBeNull();
  });

  it('builds the document in the demo, from the trace DOM of that moment alone, with its policy inline', async () => {
    const page = '<html><body><p>Cart</p></body></html>';
    const dom = fakeFetch({ 'trace-model': MODEL, 'dom-snapshot': { status: 'ok', html: page, source: 'dom' } });
    const demo = storedTraceSource(7, { fetch: dom.fetch, baseURL: '/demo/', demo: true });
    const document = await demo.snapshotDocument('call@1', 'after');
    const html = document && 'html' in document ? document.html : '';
    expect(html).toContain('<p>Cart</p>');
    expect(html).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-/);
    expect(dom.calls[1]).toEqual({
      path: '/api/test-run-cases/7/dom-snapshot',
      query: { callId: 'call@1', phase: 'after', exact: '1' },
    });

    const none = fakeFetch({ 'trace-model': MODEL, 'dom-snapshot': { status: 'no-snapshot' } });
    const missing = storedTraceSource(7, { fetch: none.fetch, baseURL: '/demo/', demo: true });
    expect(await missing.snapshotDocument('call@1', 'before')).toBeNull();

    const aria = fakeFetch({ 'trace-model': MODEL, 'dom-snapshot': { status: 'ok', html: page, source: 'aria' } });
    const fromAria = storedTraceSource(7, { fetch: aria.fetch, baseURL: '/demo/', demo: true });
    expect(await fromAria.snapshotDocument('call@1', 'after')).toBeNull();
  });
});
