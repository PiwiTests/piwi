import { describe, expect, test } from 'vitest';
import {
  MAX_LIVE_TRACE_DATA,
  MAX_LIVE_TRACE_LINE,
  isLiveTraceFile,
  liveTraceFileOf,
  liveTraceHider,
  liveTraceLine,
  liveTraceLinesHeader,
  liveTraceRefusalHeader,
  readLiveTraceLines,
} from '../src/live-trace';
import {
  LIVE_WORKER_POST_LIMITS,
  decodeLiveMessage,
  encodeLiveMessage,
  parseInstanceToWorker,
  readLiveWorkerPost,
} from '../src/live-view';

const ID = { shard: null, worker: 1, slot: 0 };
const text = (value: string) => new TextEncoder().encode(value);

describe('the lines of a running test’s trace', () => {
  test('name the attempt’s own files and its contexts’ recordings, nothing else', () => {
    expect(liveTraceFileOf('abc-retry0.trace', 'abc-retry0')).toBe('trace');
    expect(liveTraceFileOf('abc-retry0.network', 'abc-retry0')).toBe('network');
    expect(liveTraceFileOf('abc-retry0-recording2.trace', 'abc-retry0')).toBe('recording2.trace');
    expect(liveTraceFileOf('abc-retry1.trace', 'abc-retry0')).toBeNull();
    expect(liveTraceFileOf('abc-retry0.stacks', 'abc-retry0')).toBeNull();
    expect(isLiveTraceFile('recording12.network')).toBe(true);
    expect(isLiveTraceFile('../trace')).toBe(false);
  });

  test('go with every string hidden, a snapshot without its page, and leave out what Inspect or no one shows', () => {
    const secrets = ['hunter2'];
    const none = liveTraceHider([]);
    const fill = liveTraceLine(
      JSON.stringify({ type: 'before', callId: 'call@1', method: 'fill', params: { value: 'hunter2' } }),
      liveTraceHider(secrets),
    )!;
    expect(fill).not.toContain('hunter2');
    expect(JSON.parse(fill)).toMatchObject({ type: 'before', callId: 'call@1', method: 'fill' });

    const log = liveTraceLine(
      JSON.stringify({ type: 'log', callId: 'call@1', message: 'navigating to "https://u:pw@shop.test/?token=abc"' }),
      none,
    )!;
    expect(log).not.toContain('u:pw');

    const card = liveTraceLine(JSON.stringify({ type: 'input', callId: 'call@2', text: '4242 4242 4242 4242' }), none);
    expect(card).not.toContain('4242 4242');

    const snapshot = liveTraceLine(
      JSON.stringify({
        type: 'frame-snapshot',
        snapshot: {
          callId: 'call@1',
          phase: 'after',
          pageId: 'page@1',
          frameUrl: 'https://shop.test/',
          html: ['HTML'],
        },
      }),
      none,
    )!;
    expect(JSON.parse(snapshot).snapshot).toEqual({
      callId: 'call@1',
      phase: 'after',
      pageId: 'page@1',
      frameUrl: 'https://shop.test/',
    });

    for (const type of ['screencast-frame', 'aria-snapshot', 'screenshot']) {
      expect(liveTraceLine(JSON.stringify({ type, callId: 'call@1' }), none), type).toBeNull();
    }
    expect(liveTraceLine('not json', none)).toBeNull();
    expect(liveTraceLine(JSON.stringify({ type: 'log', message: 'x'.repeat(MAX_LIVE_TRACE_LINE) }), none)).toBeNull();
  });

  test('reach the instance in order, whole lines of UTF-8 text in their file, or say why no more come', () => {
    const lines = `${JSON.stringify({ type: 'before', callId: 'call@1' })}\n`;
    const message = encodeLiveMessage(liveTraceLinesHeader(ID, { file: 'trace', from: 120 }, 'pays'), text(lines));
    const decoded = decodeLiveMessage(message, LIVE_WORKER_POST_LIMITS);
    if (typeof decoded === 'string') throw new Error(decoded);
    expect(readLiveWorkerPost(decoded)).toEqual({
      type: 'trace-lines',
      ...ID,
      at: { file: 'trace', from: 120 },
      text: lines,
      test: 'pays',
    });

    const refused = decodeLiveMessage(
      encodeLiveMessage(liveTraceRefusalHeader(ID, 'The trace is over 16 MB so far.', 'pays')),
      LIVE_WORKER_POST_LIMITS,
    );
    if (typeof refused === 'string') throw new Error(refused);
    expect(readLiveWorkerPost(refused)).toMatchObject({
      type: 'trace-lines',
      refused: 'The trace is over 16 MB so far.',
    });

    expect(readLiveTraceLines({ file: '../x', from: 0 }, text('{}\n'))).toBe(
      'Trace lines name the file of the attempt they come from.',
    );
    expect(readLiveTraceLines({ file: 'trace', from: -1 }, text('{}\n'))).toMatch(/bytes of their file/);
    expect(readLiveTraceLines({ file: 'trace', from: 0 }, text('{}'))).toBe('Trace lines end with a whole line.');
    expect(readLiveTraceLines({ file: 'trace', from: 0 }, new Uint8Array([0xff, 0x0a]))).toBe(
      'Trace lines are UTF-8 text.',
    );
    expect(readLiveTraceLines({ file: 'trace', from: 0 }, new Uint8Array(MAX_LIVE_TRACE_DATA + 1))).toMatch(
      /KB of text/,
    );
  });

  test('are asked only with Inspect, and only by an instance that says it takes them', () => {
    const view = { type: 'view', width: 640, height: 400, fps: 4, full: true };
    expect(parseInstanceToWorker(JSON.stringify({ ...view, inspect: true, trace: true }))).toMatchObject({
      trace: true,
    });
    expect(parseInstanceToWorker(JSON.stringify({ ...view, inspect: false, trace: true }))).toMatchObject({
      trace: false,
    });
    expect(parseInstanceToWorker(JSON.stringify({ ...view, inspect: true }))).toMatchObject({ trace: false });
  });
});
