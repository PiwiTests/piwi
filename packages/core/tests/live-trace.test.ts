import { describe, expect, test } from 'vitest';
import {
  MAX_LEARNED_TRACE_VALUES,
  MAX_LIVE_TRACE_DATA,
  MAX_LIVE_TRACE_LINE,
  isLiveTraceFile,
  liveTraceFileOf,
  LiveTraceCleaner,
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
    const cleaner = new LiveTraceCleaner();
    cleaner.know(['hunter2-long']);
    const said = cleaner.line(JSON.stringify({ type: 'log', callId: 'call@0', message: 'hunter2-long typed' }))!;
    expect(said).not.toContain('hunter2-long');

    const log = cleaner.line(
      JSON.stringify({ type: 'log', callId: 'call@1', message: 'navigating to "https://u:pw@shop.test/?token=abc"' }),
    )!;
    expect(log).not.toContain('u:pw');

    const card = cleaner.line(JSON.stringify({ type: 'input', callId: 'call@2', text: '4242 4242 4242 4242' }));
    expect(card).not.toContain('4242 4242');

    const snapshot = cleaner.line(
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
    )!;
    expect(JSON.parse(snapshot).snapshot).toEqual({
      callId: 'call@1',
      phase: 'after',
      pageId: 'page@1',
      frameUrl: 'https://shop.test/',
    });

    for (const type of ['screencast-frame', 'aria-snapshot', 'screenshot']) {
      expect(cleaner.line(JSON.stringify({ type, callId: 'call@1' })), type).toBeNull();
    }
    expect(cleaner.line('not json')).toBeNull();
    expect(cleaner.line(JSON.stringify({ type: 'log', message: 'x'.repeat(MAX_LIVE_TRACE_LINE) }))).toBeNull();
  });

  test('hide what a call typed, a credential’s header or cookie, and what a secret field held, in every later line', () => {
    const cleaner = new LiveTraceCleaner();
    const fill = JSON.parse(
      cleaner.line(
        JSON.stringify({
          type: 'before',
          callId: 'call@1',
          class: 'Frame',
          method: 'fill',
          params: { selector: '#pw', value: 'S3cr3t!pass' },
        }),
      )!,
    );
    expect(fill.params).toEqual({ selector: '#pw', value: '<hidden>' });
    expect(cleaner.line(JSON.stringify({ type: 'log', callId: 'call@2', message: 'got "S3cr3t!pass"' }))).not.toContain(
      'S3cr3t!pass',
    );

    const step = JSON.parse(
      cleaner.line(
        JSON.stringify({
          type: 'before',
          callId: 'step@3',
          class: 'Test',
          title: 'Fill "x"',
          params: { value: 'pin' },
        }),
      )!,
    );
    expect(step.params.value).toBe('<hidden>');

    const request = cleaner.line(
      JSON.stringify({
        type: 'resource-snapshot',
        snapshot: {
          request: {
            url: 'https://shop.test/api?access_token=abc123',
            headers: [
              { name: 'Cookie', value: 'connect.sid=s%3Aabcdef' },
              { name: 'Authorization', value: 'Bearer xyz123' },
              { name: 'Accept', value: 'text/html' },
            ],
            cookies: [{ name: 'theme', value: 'dark-but-private' }],
          },
        },
      }),
    )!;
    expect(request).not.toMatch(/abcdef|xyz123|abc123|dark-but-private/);
    expect(request).toContain('text/html');

    cleaner.line(
      JSON.stringify({
        type: 'frame-snapshot',
        snapshot: {
          callId: 'call@4',
          phase: 'before',
          html: ['HTML', {}, ['BODY', {}, ['INPUT', { type: 'password', __playwright_value_: 'prefilled-pw' }]]],
        },
      }),
    );
    expect(
      cleaner.line(JSON.stringify({ type: 'after', callId: 'call@5', result: { value: 'prefilled-pw' } })),
    ).not.toContain('prefilled-pw');
  });

  test('keep what names a line, whatever a call typed, and learn a bounded number of values', () => {
    const cleaner = new LiveTraceCleaner();
    for (const typed of ['Test', 'before', 'GET', 'fill']) {
      cleaner.line(JSON.stringify({ type: 'before', callId: 'call@1', method: 'fill', params: { value: typed } }));
    }
    const step = JSON.parse(
      cleaner.line(
        JSON.stringify({ type: 'before', callId: 'step@2', class: 'Test', method: 'fill', title: 'Click' }),
      )!,
    );
    expect(step).toMatchObject({ type: 'before', class: 'Test', method: 'fill', callId: 'step@2' });
    const request = JSON.parse(
      cleaner.line(JSON.stringify({ type: 'resource-snapshot', snapshot: { request: { method: 'GET' } } }))!,
    );
    expect(request.snapshot.request.method).toBe('GET');

    for (let n = 0; n < MAX_LEARNED_TRACE_VALUES + 10; n++) {
      cleaner.line(
        JSON.stringify({
          type: 'before',
          callId: `call@${n + 9}`,
          method: 'fill',
          params: { value: `typed-${n}-long` },
        }),
      );
    }
    const last = `typed-${MAX_LEARNED_TRACE_VALUES + 5}-long`;
    expect(cleaner.line(JSON.stringify({ type: 'log', message: `${last} shown` }))).toContain(last);
  });

  test('reach the instance in order, whole lines of UTF-8 text in their file, or say why no more come', () => {
    const lines = `${JSON.stringify({ type: 'before', callId: 'call@1' })}\n`;
    const message = encodeLiveMessage(
      liveTraceLinesHeader(ID, { stream: 7, file: 'trace', from: 120 }, 'pays'),
      text(lines),
    );
    const decoded = decodeLiveMessage(message, LIVE_WORKER_POST_LIMITS);
    if (typeof decoded === 'string') throw new Error(decoded);
    expect(readLiveWorkerPost(decoded)).toEqual({
      type: 'trace-lines',
      ...ID,
      at: { stream: 7, file: 'trace', from: 120 },
      text: lines,
      test: 'pays',
    });

    const refused = decodeLiveMessage(
      encodeLiveMessage(liveTraceRefusalHeader(ID, 7, 'The trace is over 16 MB so far.', 'pays')),
      LIVE_WORKER_POST_LIMITS,
    );
    if (typeof refused === 'string') throw new Error(refused);
    expect(readLiveWorkerPost(refused)).toMatchObject({
      type: 'trace-lines',
      stream: 7,
      refused: 'The trace is over 16 MB so far.',
    });

    expect(readLiveTraceLines({ file: 'trace', from: 0 }, text('{}\n'))).toBe(
      'Trace lines name the stream of lines they belong to.',
    );

    expect(readLiveTraceLines({ stream: 1, file: '../x', from: 0 }, text('{}\n'))).toBe(
      'Trace lines name the file of the attempt they come from.',
    );
    expect(readLiveTraceLines({ stream: 1, file: 'trace', from: -1 }, text('{}\n'))).toMatch(/bytes of their file/);
    expect(readLiveTraceLines({ stream: 1, file: 'trace', from: 0 }, text('{}'))).toBe(
      'Trace lines end with a whole line.',
    );
    expect(readLiveTraceLines({ stream: 1, file: 'trace', from: 0 }, new Uint8Array([0xff, 0x0a]))).toBe(
      'Trace lines are UTF-8 text.',
    );
    expect(readLiveTraceLines({ stream: 1, file: 'trace', from: 0 }, new Uint8Array(MAX_LIVE_TRACE_DATA + 1))).toMatch(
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
