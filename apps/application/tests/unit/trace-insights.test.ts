import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { HIDDEN_VALUE } from '@piwitests/core/mask';
import {
  buildTraceBodyPreview,
  buildTraceCallStack,
  buildTraceNetwork,
  buildTraceSnapshots,
  maskBodyText,
  maskHeaders,
  matchNetworkBodySha1,
  parseNetworkTexts,
  parseStacksTexts,
  readRequestBodies,
  readSocketMessages,
  sha1Hex,
  socketMessageFiles,
  TRACE_SOCKET_MAX_MESSAGES,
  traceSourceReader,
  type TraceResourceReader,
  type TraceResourceSnapshot,
  type TraceSourceReader,
} from '../../server/utils/trace-insights';
import { parseTraceTexts, type ParsedTraceData, type TraceAction } from '../../server/utils/trace-events';
import { openTraceArchive } from '../../server/utils/trace-archive';
import { parseZipSync } from '../utils/zip';

function makeAction(overrides: Partial<TraceAction> = {}): TraceAction {
  return { callId: 'call@1', apiName: 'locator.click', startTime: 1000, ...overrides };
}

function makeParsed(overrides: Partial<ParsedTraceData> = {}): ParsedTraceData {
  const failingAction = 'failingAction' in overrides ? (overrides.failingAction ?? null) : makeAction();
  return {
    actions: failingAction ? [failingAction] : [],
    consoleEntries: [],
    networkRequests: [],
    frameSnapshots: [],
    screencastFrames: [],
    failingAction,
    failingActionIndex: failingAction ? 0 : -1,
    contexts: [],
    errors: [],
    output: [],
    pageEvents: [],
    eventCount: 0,
    timeoutFallback: false,
    traceEndTime: 0,
    ...overrides,
  };
}

/** A reader over an in-memory resources/ map. */
function mapReader(entries: Record<string, string>): TraceResourceReader {
  return async (name) => {
    const value = entries[name];
    return value === undefined ? null : new TextEncoder().encode(value);
  };
}

/** The source reader of an archive holding these `src/` entries and these `resources/` files. */
function sourceReader(srcEntries: Record<string, string>, resources: Record<string, string> = {}): TraceSourceReader {
  return traceSourceReader(Object.keys(srcEntries), mapReader(srcEntries), mapReader(resources));
}

describe('parseStacksTexts', () => {
  test('parses the modern format with numeric call ids into call@N keys', () => {
    const text = JSON.stringify({
      files: ['/home/ci/app/tests/checkout.spec.ts'],
      stacks: [
        [6, [[0, 125, 40, 'main']]],
        [
          18,
          [
            [0, 105, 6, 'runScenario'],
            [0, 127, 3, 'async main'],
          ],
        ],
      ],
    });
    const index = parseStacksTexts([text]);
    expect(index).not.toBeNull();
    expect(index!.files).toEqual(['/home/ci/app/tests/checkout.spec.ts']);
    expect(index!.byCallId.get('call@18')).toEqual([
      [0, 105, 6, 'runScenario'],
      [0, 127, 3, 'async main'],
    ]);
  });

  test('accepts string call ids and merges multiple documents with file-index offsets', () => {
    const a = JSON.stringify({ files: ['/a.ts'], stacks: [['call@1', [[0, 10, 1, 'fnA']]]] });
    const b = JSON.stringify({ files: ['/b.ts'], stacks: [[2, [[0, 20, 1, 'fnB']]]] });
    const index = parseStacksTexts([a, b]);
    expect(index!.files).toEqual(['/a.ts', '/b.ts']);
    expect(index!.byCallId.get('call@1')).toEqual([[0, 10, 1, 'fnA']]);
    // Second document's file index 0 is offset to point at /b.ts.
    expect(index!.byCallId.get('call@2')).toEqual([[1, 20, 1, 'fnB']]);
  });

  test('tolerates garbage without throwing and returns null when nothing parsed', () => {
    expect(parseStacksTexts(['not json', JSON.stringify({ nope: true }), JSON.stringify([1, 2])])).toBeNull();
    expect(parseStacksTexts([])).toBeNull();
  });
});

describe('sha1Hex', () => {
  test('produces the standard hex digest', async () => {
    expect(await sha1Hex('abc')).toBe('a9993e364706816aba3e25717850c26c9cd0d89d');
  });
});

describe('buildTraceCallStack', () => {
  const specAbs = '/home/ci/repo/tests/checkout.spec.ts';
  const helperAbs = '/home/ci/repo/helpers/pay.ts';
  const depAbs = '/home/ci/repo/node_modules/lib/index.js';

  async function makeStacks() {
    return {
      files: [helperAbs, specAbs, depAbs],
      byCallId: new Map([
        [
          'call@2',
          [
            [0, 3, 5, 'payWithCard'] as [number, number, number, string?],
            [2, 1, 1, 'libCall'] as [number, number, number, string?],
            [1, 12, 9, 'checkout test'] as [number, number, number, string?],
          ],
        ],
      ]),
    };
  }

  const helperSource = Array.from({ length: 30 }, (_, i) => `helper line ${i + 1}`).join('\n');
  const specSource = Array.from({ length: 30 }, (_, i) => `spec line ${i + 1}`).join('\n');

  test('resolves source windows, project-relative paths and in-project flags', async () => {
    const parsed = makeParsed({
      failingAction: makeAction({ callId: 'call@2', apiName: 'Frame.click', error: { message: 'boom' } }),
    });
    const reader = sourceReader(
      {},
      {
        [`src@${await sha1Hex(helperAbs)}.txt`]: helperSource,
        [`src@${await sha1Hex(specAbs)}.txt`]: specSource,
      },
    );
    const result = await buildTraceCallStack(parsed, await makeStacks(), reader, {
      knownTestFilePath: 'tests/checkout.spec.ts',
      contextLines: 2,
    });

    expect(result.status).toBe('ok');
    expect(result.apiName).toBe('Frame.click');
    expect(result.errorMessage).toBe('boom');
    expect(result.hasSources).toBe(true);
    expect(result.frames).toHaveLength(3);

    const [helper, dep, spec] = result.frames!;
    expect(helper).toMatchObject({ file: 'helpers/pay.ts', line: 3, inProject: true, functionName: 'payWithCard' });
    expect(helper!.source).toEqual({
      startLine: 1,
      lines: ['helper line 1', 'helper line 2', 'helper line 3', 'helper line 4', 'helper line 5'],
      totalLines: 30,
    });
    expect(dep).toMatchObject({ file: 'node_modules/lib/index.js', inProject: false, source: null });
    expect(spec).toMatchObject({ file: 'tests/checkout.spec.ts', line: 12, inProject: true });
    expect(spec!.source?.startLine).toBe(10);
    expect(spec!.source?.lines).toHaveLength(5);
  });

  test('reads the src/<sha1>.<ext> sources of a Playwright 1.63+ trace, whatever their extension', async () => {
    const parsed = makeParsed({ failingAction: makeAction({ callId: 'call@2' }) });
    const reader = sourceReader({
      [`src/${await sha1Hex(helperAbs)}.ts`]: helperSource,
      [`src/${await sha1Hex(specAbs)}.mjs`]: specSource,
    });
    const result = await buildTraceCallStack(parsed, await makeStacks(), reader, {
      knownTestFilePath: 'tests/checkout.spec.ts',
      contextLines: 2,
    });

    expect(result.hasSources).toBe(true);
    const [helper, dep, spec] = result.frames!;
    expect(helper!.source?.lines).toContain('helper line 3');
    expect(dep!.source).toBeNull();
    expect(spec!.source?.lines).toContain('spec line 12');
  });

  test('a source reader tries src/ first, then resources/src@<sha1>.txt, and never another hash', async () => {
    const hash = await sha1Hex(specAbs);
    const other = await sha1Hex(helperAbs);
    const read = async (reader: TraceSourceReader, sha1: string) => {
      const bytes = await reader(sha1);
      return bytes ? new TextDecoder().decode(bytes) : null;
    };

    const both = sourceReader({ [`src/${hash}.js`]: 'from src' }, { [`src@${hash}.txt`]: 'from resources' });
    expect(await read(both, hash)).toBe('from src');
    expect(await read(sourceReader({}, { [`src@${hash}.txt`]: 'from resources' }), hash)).toBe('from resources');
    // A name that only starts with the hash's characters is another file.
    expect(await read(sourceReader({ [`src/${hash}0.js`]: 'x', [`src/${other}.js`]: 'y' }), hash)).toBeNull();
    // A trace in the src/ layout holds no src@ resource: a file it lacks is not looked for there.
    expect(await read(sourceReader({ [`src/${other}.js`]: 'y' }, { [`src@${hash}.txt`]: 'pooled' }), hash)).toBeNull();
  });

  test('degrades to source: null frames when the trace has no embedded sources', async () => {
    const parsed = makeParsed({ failingAction: makeAction({ callId: 'call@2' }) });
    const result = await buildTraceCallStack(parsed, await makeStacks(), sourceReader({}), {
      knownTestFilePath: 'tests/checkout.spec.ts',
    });
    expect(result.status).toBe('ok');
    expect(result.hasSources).toBe(false);
    expect(result.frames!.every((f) => f.source === null)).toBe(true);
  });

  test('falls back to the nearest preceding action with a stack and reports its apiName', async () => {
    const first = makeAction({ callId: 'call@2', apiName: 'Frame.goto' });
    const failing = makeAction({ callId: 'call@9', apiName: 'Frame.click', error: { message: 'x' } });
    const parsed = makeParsed({ actions: [first, failing], failingAction: failing, failingActionIndex: 1 });
    const result = await buildTraceCallStack(parsed, await makeStacks(), sourceReader({}), {});
    expect(result.status).toBe('ok');
    expect(result.apiName).toBe('Frame.goto');
  });

  test('returns no-stacks when the index is missing or no action has a stack', async () => {
    const parsed = makeParsed({ failingAction: makeAction({ callId: 'call@404' }) });
    expect((await buildTraceCallStack(parsed, null, sourceReader({}), {})).status).toBe('no-stacks');
    const emptyIndex = { files: [], byCallId: new Map() };
    expect((await buildTraceCallStack(parsed, emptyIndex, sourceReader({}), {})).status).toBe('no-stacks');
  });

  test('normalizes Windows paths for display and root inference', async () => {
    const winSpec = String.raw`C:\ci\repo\tests\login.spec.ts`;
    const stacks = {
      files: [winSpec],
      byCallId: new Map([['call@1', [[0, 5, 1, 'test'] as [number, number, number, string?]]]]),
    };
    const parsed = makeParsed({ failingAction: makeAction({ callId: 'call@1' }) });
    const result = await buildTraceCallStack(parsed, stacks, sourceReader({}), {
      knownTestFilePath: 'tests/login.spec.ts',
    });
    expect(result.frames![0]).toMatchObject({ file: 'tests/login.spec.ts', inProject: true });
  });
});

describe('maskHeaders / maskBodyText', () => {
  test('masks sensitive header names and token-shaped values, keeps ordinary headers', () => {
    const masked = maskHeaders([
      { name: 'Authorization', value: 'Bearer abc123' },
      { name: 'Cookie', value: 'session=xyz' },
      { name: 'X-Custom-Token', value: 'v' },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Trace', value: 'eyJabcdefghij.abcde.abcde' },
    ]);
    expect(masked).toEqual([
      { name: 'Authorization', value: '[masked]' },
      { name: 'Cookie', value: '[masked]' },
      { name: 'X-Custom-Token', value: '[masked]' },
      { name: 'Content-Type', value: 'application/json' },
      { name: 'X-Trace', value: '[masked-token]' },
    ]);
  });

  test('masks JWTs, long hex and data URIs inside bodies and honors the cap', () => {
    const body = `token=eyJabcdefghij.abcde.abcde hex=${'a'.repeat(40)} data:image/png;base64,AAAA rest`;
    const { content, truncated } = maskBodyText(body, 10_000);
    expect(truncated).toBe(false);
    expect(content).toContain('[masked-token]');
    expect(content).toContain('[masked-hex]');
    expect(content).toContain('data:[masked]');
    expect(maskBodyText('x'.repeat(20), 10)).toEqual({ content: 'x'.repeat(10), truncated: true });
  });

  test("hides the credentials a header's address, a form's fields and a JSON body hold, as the trace model does", () => {
    const headers = maskHeaders([
      { name: 'Referer', value: 'https://app.test/callback?code=4f2Kq9xLmN7pR3sT&state=ok' },
      { name: 'Location', value: 'https://admin:hunter2@app.test/home' },
    ]);
    expect(headers.map((h) => h.value)).toEqual([
      `https://app.test/callback?code=${HIDDEN_VALUE}&state=ok`,
      `https://admin:${HIDDEN_VALUE}@app.test/home`,
    ]);
    const form = maskBodyText('password=hunter2&user=ada', 2000, 'application/x-www-form-urlencoded').content;
    expect(form).toBe(`password=${HIDDEN_VALUE}&user=ada`);
    const json = maskBodyText(JSON.stringify({ access_token: 'opaque-secret-value', user: 'ada' }, null, 2), 2000);
    expect(json.content).not.toContain('opaque-secret-value');
    expect(json.content).toContain('"user": "ada"');
  });

  test('hides a credential the cap cuts, none of it shown', () => {
    const body = `${'x'.repeat(95)}&token=sk_live_${'a1B2c3D4'.repeat(4)}`;
    const { content, truncated } = maskBodyText(body, 105);
    expect(truncated).toBe(true);
    expect(content).not.toContain('sk_live');
  });

  test("hides a form's fields named like a credential whatever the body's content type", () => {
    expect(maskBodyText('password=hunter2&user=ada', 2000, 'text/plain').content).toBe(
      `password=${HIDDEN_VALUE}&user=ada`,
    );
    expect(maskBodyText('password=hunter2&user=ada', 2000).content).toBe(`password=${HIDDEN_VALUE}&user=ada`);
    expect(maskBodyText('Just a sentence = with words', 2000, 'text/plain').content).toBe(
      'Just a sentence = with words',
    );
  });

  test('hides the value of a multipart part named like a credential, and keeps the others', () => {
    const body = [
      '--B',
      'Content-Disposition: form-data; name="user"',
      '',
      'ada',
      '--B',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      '--B--',
    ].join('\r\n');
    const { content } = maskBodyText(body, 2000, 'multipart/form-data; boundary=B');
    expect(content).not.toContain('hunter2');
    expect(content).toContain(`name="password"\r\n\r\n${HIDDEN_VALUE}\r\n--B--`);
    expect(content).toContain('name="user"\r\n\r\nada\r\n');
  });

  test("hides a GraphQL query's string argument named like a credential, in a JSON body and as written", () => {
    const json = JSON.stringify({ query: 'mutation { login(user: "ada", password: "hunter2") { token } }' });
    const masked = maskBodyText(json, 2000, 'application/json').content;
    expect(masked).not.toContain('hunter2');
    expect(masked).toContain(`password: \\"${HIDDEN_VALUE}\\"`);
    expect(masked).toContain('user: \\"ada\\"');
    const plain = maskBodyText('mutation { login(user: "ada", apiKey: "k-123") }', 2000, 'application/graphql');
    expect(plain.content).toBe(`mutation { login(user: "ada", apiKey: "${HIDDEN_VALUE}") }`);
  });
});

describe('buildTraceNetwork', () => {
  function snapshot(overrides: Partial<TraceResourceSnapshot> = {}): TraceResourceSnapshot {
    return {
      startedDateTime: '2026-07-11T15:50:59.282Z',
      time: 20,
      request: { method: 'GET', url: 'https://x.test/page', headers: [], bodySize: 0 },
      response: { status: 200, statusText: 'OK', headers: [], content: { size: 100, mimeType: 'text/html' } },
      timings: { dns: -1, connect: -1, ssl: -1, send: 0, wait: 3, receive: 17 },
      _monotonicTime: 1000,
      ...overrides,
    };
  }

  test("hides a request address's password and the query values named or shaped like credentials", () => {
    const parsed = makeParsed({});
    const url = 'https://ada:hunter2@app.test/login?token=abc123def456ghi&password=secret1&page=2';
    const [request] = buildTraceNetwork(parsed, [snapshot({ request: { method: 'GET', url, headers: [] } })]).requests!;
    expect(request!.url).toBe(
      `https://ada:${HIDDEN_VALUE}@app.test/login?token=${HIDDEN_VALUE}&password=${HIDDEN_VALUE}&page=2`,
    );
  });

  test('builds a relative timeline and flags requests overlapping the failing window', () => {
    const failing = makeAction({ callId: 'call@9', startTime: 2500, endTime: 3000, error: { message: 'boom' } });
    const parsed = makeParsed({ failingAction: failing });
    const result = buildTraceNetwork(parsed, [
      snapshot({ _monotonicTime: 1000 }),
      snapshot({
        _monotonicTime: 2600,
        time: 300,
        request: { method: 'POST', url: 'https://x.test/api/payments', headers: [] },
        response: {
          status: 500,
          statusText: 'Server Error',
          headers: [],
          content: { size: 20, mimeType: 'application/json', _sha1: 'a'.repeat(40) + '.json' },
        },
      }),
    ]);

    expect(result.status).toBe('ok');
    expect(result.requests).toHaveLength(2);
    const [first, second] = result.requests!;
    expect(first).toMatchObject({ start: 0, duration: 20, duringFailure: false, failed: false });
    expect(second).toMatchObject({
      start: 1600,
      duration: 300,
      duringFailure: true,
      failed: true,
      status: 500,
      bodyPreviewable: true,
    });
    expect(result.failingWindow).toEqual({ start: 500, end: 2000 });
    expect(result.timelineDuration).toBe(1900);
    // No wall clock: the model reads the trace's own clock, and so does the zero.
    expect(result.origin).toBe(1000);
  });

  test('places its zero on the wall clock the trace model reads', () => {
    const contexts = [
      { origin: 'library', wallTime: 1_780_000_000_000, monotonicTime: 500 },
    ] as ParsedTraceData['contexts'];
    const result = buildTraceNetwork(makeParsed({ contexts }), [snapshot({ _monotonicTime: 1000 })]);
    expect(result.origin).toBe(1_780_000_000_500);
    // Wall-clock starts match a model on the wall clock, never one on the trace's own.
    const dated = [snapshot({ _monotonicTime: undefined, startedDateTime: '2026-07-11T15:50:59.000Z' })];
    expect(buildTraceNetwork(makeParsed({ contexts }), dated).origin).toBe(Date.parse('2026-07-11T15:50:59.000Z'));
    expect(buildTraceNetwork(makeParsed(), dated).origin).toBeUndefined();
  });

  test('falls back to startedDateTime deltas (no failure correlation) when monotonic time is missing', () => {
    const parsed = makeParsed({ failingAction: makeAction({ startTime: 100, endTime: 200 }) });
    const result = buildTraceNetwork(parsed, [
      snapshot({ _monotonicTime: undefined, startedDateTime: '2026-07-11T15:50:59.000Z' }),
      snapshot({ _monotonicTime: undefined, startedDateTime: '2026-07-11T15:51:00.500Z' }),
    ]);
    expect(result.requests![0]!.start).toBe(0);
    expect(result.requests![1]!.start).toBe(1500);
    expect(result.failingWindow).toBeNull();
    expect(result.requests!.every((r) => !r.duringFailure)).toBe(true);
  });

  test('marks aborted requests (status 0) as failed and carries the failure text', () => {
    const result = buildTraceNetwork(null, [
      snapshot({ response: { status: 0, headers: [] }, _failureText: 'net::ERR_ABORTED' }),
    ]);
    expect(result.requests![0]).toMatchObject({ status: 0, failed: true, failureText: 'net::ERR_ABORTED' });
  });

  test('caps entries, reports truncation and masks headers + tokens in URLs', () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      snapshot({
        _monotonicTime: 1000 + i,
        request: {
          method: 'GET',
          url: `https://x.test/${i}?jwt=eyJabcdefghij.abcde.abcde`,
          headers: [{ name: 'Authorization', value: 'Bearer secret' }],
        },
      }),
    );
    const result = buildTraceNetwork(null, many, { maxEntries: 3 });
    expect(result.requests).toHaveLength(3);
    expect(result.truncated).toBe(true);
    expect(result.totalBeforeCap).toBe(5);
    expect(result.requests![0]!.url).toBe(`https://x.test/0?jwt=${HIDDEN_VALUE}`);
    expect(result.requests![0]!.requestHeaders).toEqual([{ name: 'Authorization', value: '[masked]' }]);
  });

  test('resolves the response body of a v9 trace whose ref is `_file: resources/<name>`', () => {
    // Playwright 1.63 writes `content._file = "resources/<sha1>.<ext>"` instead
    // of the older `content._sha1`. The stored file name (what the pool / ZIP is
    // keyed on) is that value with its `resources/` prefix stripped.
    const hash = 'f'.repeat(40);
    const result = buildTraceNetwork(null, [
      snapshot({
        response: {
          status: 200,
          headers: [],
          content: { size: 20, mimeType: 'application/json', _file: `resources/${hash}.json` },
        },
      }),
    ]);
    expect(result.requests![0]).toMatchObject({
      bodySha1: `${hash}.json`,
      bodyPreviewable: true,
    });
  });

  test('returns empty for a trace without network entries', () => {
    expect(buildTraceNetwork(null, []).status).toBe('empty');
  });
});

describe("a Playwright 1.65 trace's routes, API client and WebSocket", () => {
  const entries = parseZipSync(readFileSync(join(__dirname, '../fixtures/trace-evidence-1.65.zip')));
  const textsOf = (suffix: string) =>
    entries.filter((e) => !e.name.includes('/') && e.name.endsWith(suffix)).map((e) => e.data.toString('utf8'));
  const reader: TraceResourceReader = async (name) => entries.find((e) => e.name === `resources/${name}`)?.data ?? null;

  async function network() {
    const snapshots = parseNetworkTexts(textsOf('.network'));
    const socketMessages = await readSocketMessages(snapshots, reader);
    const requestBodies = await readRequestBodies(snapshots, reader);
    return buildTraceNetwork(parseTraceTexts(textsOf('.trace')), snapshots, { socketMessages, requestBodies });
  }

  test("shows the API client's request body the trace keeps in a resource", async () => {
    const items = (await network()).requests!.find((r) => new URL(r.url).pathname === '/api/items')!;
    expect(items.requestPostData).toBe('{"item":3}');
    const withoutBodies = buildTraceNetwork(null, parseNetworkTexts(textsOf('.network')));
    expect(withoutBodies.requests!.find((r) => new URL(r.url).pathname === '/api/items')!.requestPostData).toBeNull();
  });

  test("tells what the test's routes did with each request, and marks the API client's", async () => {
    const { requests } = await network();
    const byPath = (path: string) => requests!.find((r) => new URL(r.url).pathname === path)!;
    expect(byPath('/api/price').route).toBe('fulfilled');
    expect(byPath('/api/blocked').route).toBe('aborted');
    expect(byPath('/api/stock').route).toBe('continued');
    expect(byPath('/api/items')).toMatchObject({ api: true, method: 'POST' });
    expect(byPath('/api/items').pageId).toBeUndefined();
    expect(byPath('/api/price').api).toBeUndefined();
    expect(byPath('/api/price').startedDateTime).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  test("lists a WebSocket's messages on the waterfall's clock, and offers no body for it", async () => {
    const { requests, timelineDuration } = await network();
    const socket = requests!.find((r) => r.resourceType === 'websocket')!;
    expect(socket).toMatchObject({ status: 101, messageCount: 1, bodyPreviewable: false });
    expect(socket.messages).toEqual([{ at: expect.any(Number), direction: 'received', text: 'welcome' }]);
    expect(socket.messages![0]!.at).toBeGreaterThanOrEqual(socket.start);
    expect(timelineDuration).toBeGreaterThanOrEqual(socket.messages![0]!.at);
  });
});

describe('request bodies kept in a resource', () => {
  const post = (postData: NonNullable<TraceResourceSnapshot['request']>['postData']): TraceResourceSnapshot => ({
    startedDateTime: '2026-07-11T15:51:00.000Z',
    time: 1,
    request: { method: 'POST', url: 'https://x.test/api/login', headers: [], postData },
    response: { status: 200, headers: [], content: { size: 0, mimeType: 'application/json' } },
  });
  const files: Record<string, Uint8Array> = {
    'login.json': new TextEncoder().encode('{"user":"ada","password":"hunter2"}'),
    'upload.bin': new Uint8Array([0xff, 0xfe, 0x00, 0x81]),
    'nul.txt': new TextEncoder().encode('a\u0000b'),
  };
  const asked: Array<[string, number | undefined]> = [];
  const reader: TraceResourceReader = async (name, maxBytes) => {
    asked.push([name, maxBytes]);
    return files[name] ?? null;
  };

  test('reads a body from its resource, its credentials hidden as an inline body’s are', async () => {
    const snapshots = [post({ mimeType: 'application/json', text: '', _file: 'resources/login.json' })];
    const requestBodies = await readRequestBodies(snapshots, reader);
    const [entry] = buildTraceNetwork(null, snapshots, { requestBodies }).requests!;
    expect(entry!.requestPostData).toContain('"user":"ada"');
    expect(entry!.requestPostData).not.toContain('hunter2');
    expect(asked.at(-1)).toEqual(['login.json', 1024 * 1024]);
  });

  test('keeps a body the trace holds inline, reading no resource for it, and leaves out one that is not text', async () => {
    asked.length = 0;
    const snapshots = [
      post({ mimeType: 'application/json', text: '{"inline":true}', _file: 'resources/login.json' }),
      post({ mimeType: 'application/octet-stream', text: '', _file: 'resources/login.json' }),
      post({ text: '', _file: 'resources/upload.bin' }),
      post({ text: '', _sha1: 'nul.txt' }),
    ];
    const requestBodies = await readRequestBodies(snapshots, reader);
    expect(asked.map(([name]) => name)).toEqual(['upload.bin', 'nul.txt']);
    const requests = buildTraceNetwork(null, snapshots, { requestBodies }).requests!;
    expect(requests.map((r) => r.requestPostData)).toEqual(['{"inline":true}', null, null, null]);
  });

  test('keeps only the start of a long body, as far as the list shows it', async () => {
    const long = new TextEncoder().encode(`{"note":"${'é'.repeat(500_000)}"}`);
    const bodies = await readRequestBodies(
      [post({ mimeType: 'application/json', text: '', _file: 'long.json' })],
      async () => long,
    );
    expect(bodies.get('long.json')!.length).toBeLessThanOrEqual(4001);
    expect(bodies.get('long.json')).toMatch(/^\{"note":"é+$/);
  });

  test("a trace archive reads no resource whose inflated size is over the bound, by its directory's size", async () => {
    const read: string[] = [];
    const archive = await openTraceArchive({
      entryNames: ['resources/big.json', 'resources/small.json'],
      entrySize: (name) => (name === 'resources/big.json' ? 5_000_000 : 10),
      readEntry: async (name) => {
        read.push(name);
        return new TextEncoder().encode('{"a":1}');
      },
    });
    expect(await archive.readResource('big.json', 1024)).toBeNull();
    expect(await archive.readResource('small.json', 1024)).not.toBeNull();
    expect(read).toEqual(['resources/small.json']);
  });
});

describe('WebSocket messages', () => {
  const socket: TraceResourceSnapshot = {
    startedDateTime: '2026-07-11T15:51:00.000Z',
    time: 0,
    _resourceType: 'websocket',
    request: { method: 'GET', url: 'wss://x.test/live', headers: [] },
    response: { status: 101, headers: [], content: { size: -1, mimeType: 'x-unknown', _file: 'resources/ws.jsonl' } },
    _monotonicTime: 1000,
  };
  const epoch = Date.parse(socket.startedDateTime!);

  async function messagesOf(lines: unknown[]) {
    const text = lines.map((line) => JSON.stringify(line)).join('\n');
    const socketMessages = await readSocketMessages([socket], mapReader({ 'ws.jsonl': text }));
    return buildTraceNetwork(null, [socket], { socketMessages }).requests![0]!;
  }

  test('reads only the WebSockets, by their messages file', () => {
    const page: TraceResourceSnapshot = { ...socket, _resourceType: 'fetch' };
    expect(socketMessageFiles([socket, page])).toEqual(['ws.jsonl']);
  });

  test("places each message at its offset from the socket's start, hides credentials and sizes a binary one", async () => {
    const entry = await messagesOf([
      { type: 'send', time: epoch + 50, opcode: 1, data: '{"token":"abcdefghijklmnopqrstuvwxyz012345"}' },
      { type: 'receive', time: epoch + 80, opcode: 2, data: 'AAAAAA==' },
    ]);
    expect(entry.messages).toEqual([
      { at: 50, direction: 'sent', text: `{"token":"${HIDDEN_VALUE}"}` },
      { at: 80, direction: 'received', bytes: 4 },
    ]);
  });

  test('keeps the first messages and counts them all', async () => {
    const lines = Array.from({ length: TRACE_SOCKET_MAX_MESSAGES + 5 }, (_, i) => ({
      type: 'receive',
      time: epoch + i,
      opcode: 1,
      data: `tick ${i}`,
    }));
    const entry = await messagesOf(lines);
    expect(entry.messages).toHaveLength(TRACE_SOCKET_MAX_MESSAGES);
    expect(entry.messageCount).toBe(TRACE_SOCKET_MAX_MESSAGES + 5);
    expect(entry.messages![0]!.text).toBe('tick 0');
  });

  test('hides the credentials a STOMP frame, a form or a JSON string inside JSON carries', async () => {
    const entry = await messagesOf([
      { type: 'send', time: epoch, opcode: 1, data: 'CONNECT\nlogin:admin\npasscode:Sup3rS3cret!\n\n\u0000' },
      { type: 'send', time: epoch, opcode: 1, data: 'password=hunter2&room=1' },
      { type: 'send', time: epoch, opcode: 1, data: '{"identifier":"{\\"token\\":\\"short-secret\\"}"}' },
    ]);
    const [stomp, form, nested] = entry.messages!.map((m) => m.text!);
    expect(stomp).toContain(`passcode:${HIDDEN_VALUE}`);
    expect(stomp).toContain('login:admin');
    expect(form).toBe(`password=${HIDDEN_VALUE}&room=1`);
    expect(nested).not.toContain('short-secret');
    expect(nested).toContain(HIDDEN_VALUE);
  });

  test("leaves a socket's messages out, and says so, when its file is over the size read", async () => {
    const big = Array.from({ length: 30_000 }, (_, i) =>
      JSON.stringify({ type: 'receive', time: epoch + i, opcode: 1, data: 'x'.repeat(80) + i }),
    ).join('\n');
    const socketMessages = await readSocketMessages([socket], mapReader({ 'ws.jsonl': big }));
    const entry = buildTraceNetwork(null, [socket], { socketMessages }).requests![0]!;
    expect(entry).toMatchObject({ messagesSkipped: true });
    expect(entry.messages).toBeUndefined();
    // A list built without reading messages marks none skipped.
    expect(buildTraceNetwork(null, [socket]).requests![0]!.messagesSkipped).toBeUndefined();
  });

  test('cuts a long message', async () => {
    const entry = await messagesOf([{ type: 'receive', time: epoch, opcode: 1, data: 'x'.repeat(2_000) }]);
    expect(entry.messages![0]!.text!.length).toBeLessThan(600);
    expect(entry.messages![0]!.text!.endsWith('…')).toBe(true);
  });
});

describe('the backend evidence of a captured request', () => {
  const request = (url: string, startedDateTime: string, method = 'GET'): TraceResourceSnapshot => ({
    startedDateTime,
    time: 10,
    request: { method, url, headers: [] },
    response: { status: 200, headers: [], content: { size: 2, mimeType: 'application/json' } },
    _monotonicTime: Date.parse(startedDateTime),
  });
  const logs = [{ level: 'error', message: 'db down', timestamp: 1 }];

  test('joins by method, stored address and nearest start, each captured request once', () => {
    const at = Date.parse('2026-07-11T15:51:00.000Z');
    const result = buildTraceNetwork(
      null,
      [
        request('https://x.test/api/a?id=1', '2026-07-11T15:51:00.000Z'),
        request('https://x.test/api/a?id=2', '2026-07-11T15:51:01.000Z'),
        request('https://x.test/api/a', '2026-07-11T15:51:00.000Z', 'POST'),
        request('https://x.test/api/b', '2026-07-11T15:51:10.000Z'),
      ],
      {
        captured: [
          { method: 'GET', url: 'https://x.test/api/a', startTime: at + 990, serverLogs: logs, serverTraces: null },
          { method: 'GET', url: 'https://x.test/api/a', startTime: at + 5, serverLogs: null, serverTraces: [{}] },
          { method: 'GET', url: 'https://x.test/api/b', startTime: at, serverLogs: logs, serverTraces: null },
        ],
      },
    );
    const find = (url: string, method = 'GET') => result.requests!.find((r) => r.url === url && r.method === method)!;
    const [first, second, post, far] = [
      find('https://x.test/api/a?id=1'),
      find('https://x.test/api/a?id=2'),
      find('https://x.test/api/a', 'POST'),
      find('https://x.test/api/b'),
    ];
    expect(first!.serverTraces).toHaveLength(1);
    expect(first!.serverLogs).toBeUndefined();
    expect(second!.serverLogs).toEqual(logs);
    expect(post!.serverLogs).toBeUndefined();
    expect(far!.serverLogs).toBeUndefined();
  });
});

describe('matchNetworkBodySha1', () => {
  const hash = 'b'.repeat(40);
  const snapshots: TraceResourceSnapshot[] = [
    { response: { content: { _sha1: `${hash}.json`, mimeType: 'application/json' } } },
  ];

  test('matches with and without the stored extension, rejects unknown hashes', () => {
    expect(matchNetworkBodySha1(snapshots, `${hash}.json`)).toEqual({
      name: `${hash}.json`,
      mimeType: 'application/json',
    });
    expect(matchNetworkBodySha1(snapshots, hash)).toEqual({ name: `${hash}.json`, mimeType: 'application/json' });
    expect(matchNetworkBodySha1(snapshots, 'c'.repeat(40))).toBeNull();
  });

  test('matches a v9 `_file` ref by its bare name (prefix stripped), for response and request bodies', () => {
    const respHash = 'd'.repeat(40);
    const reqHash = 'e'.repeat(40);
    const v9: TraceResourceSnapshot[] = [
      {
        request: { method: 'POST', url: 'https://x.test/api', postData: { _file: `resources/${reqHash}.dat` } },
        response: { content: { _file: `resources/${respHash}.json`, mimeType: 'application/json' } },
      },
    ];
    // The `resources/` prefix is stripped, so the returned name matches the
    // stored spelling; both the exact ref and the bare hash resolve.
    expect(matchNetworkBodySha1(v9, `${respHash}.json`)).toEqual({
      name: `${respHash}.json`,
      mimeType: 'application/json',
    });
    expect(matchNetworkBodySha1(v9, respHash)).toEqual({ name: `${respHash}.json`, mimeType: 'application/json' });
    expect(matchNetworkBodySha1(v9, `${reqHash}.dat`)).toMatchObject({ name: `${reqHash}.dat` });
    expect(matchNetworkBodySha1(v9, 'a'.repeat(40))).toBeNull();
  });
});

describe('buildTraceBodyPreview', () => {
  test('pretty-prints and masks JSON bodies', () => {
    const bytes = new TextEncoder().encode('{"ok":true,"token":"eyJabcdefghij.abcde.abcde"}');
    const result = buildTraceBodyPreview(bytes, 'application/json');
    expect(result.status).toBe('ok');
    expect(result.kind).toBe('json');
    expect(result.content).toContain('"ok": true');
    expect(result.content).toContain(`"token": "${HIDDEN_VALUE}"`);
    expect(result.content).not.toContain('eyJ');
  });

  test('serves images as data URIs and rejects oversized ones', () => {
    const image = buildTraceBodyPreview(new Uint8Array([1, 2, 3]), 'image/png');
    expect(image).toMatchObject({ status: 'ok', kind: 'image', size: 3 });
    expect(image.dataUri).toMatch(/^data:image\/png;base64,/);

    const huge = buildTraceBodyPreview(new Uint8Array(1_500_001), 'image/png');
    expect(huge.status).toBe('too-large');
  });

  test('reports unsupported for opaque binary types', () => {
    expect(buildTraceBodyPreview(new Uint8Array([0, 1]), 'application/octet-stream').status).toBe('unsupported');
  });
});

/** The failing action's call stack of a whole trace archive, its sources read as the server reads them. */
async function callStackOfArchive(entries: ReturnType<typeof parseZipSync>) {
  const textsOf = (suffix: string) =>
    entries.filter((e) => e.name.endsWith(suffix)).map((e) => e.data.toString('utf8'));
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  const reader = traceSourceReader(
    entries.filter((e) => e.name.startsWith('src/')).map((e) => e.name),
    async (name) => byName.get(name) ?? null,
    async (name) => byName.get(`resources/${name}`) ?? null,
  );
  return buildTraceCallStack(parseTraceTexts(textsOf('.trace')), parseStacksTexts(textsOf('.stacks')), reader, {});
}

describe('a Playwright 1.63 trace with its sources under src/', () => {
  test("reads the spec's source for the failing action's frames", async () => {
    const entries = parseZipSync(readFileSync(join(__dirname, '../fixtures/trace-aria-screen-1.63.zip')));
    expect(entries.some((e) => e.name.startsWith('src/'))).toBe(true);

    const result = await callStackOfArchive(entries);
    expect(result.status).toBe('ok');
    expect(result.hasSources).toBe(true);
    const frame = result.frames!.find((f) => f.source)!;
    expect(frame.line).toBeGreaterThanOrEqual(frame.source!.startLine);
    expect(frame.source!.lines.join('\n')).toContain('Cancel');
  });
});

describe('committed demo trace integration', () => {
  const zipPath = join(__dirname, '../../public/demo/traces/checkout-pay-timeout.zip');
  const entries = parseZipSync(readFileSync(zipPath));

  test('parses the real network stream including the stuck quote request', () => {
    const texts = entries.filter((e) => e.name.endsWith('.network')).map((e) => e.data.toString('utf8'));
    const snapshots = parseNetworkTexts(texts);
    expect(snapshots.length).toBeGreaterThanOrEqual(2);
    const result = buildTraceNetwork(null, snapshots);
    expect(result.status).toBe('ok');
    // The Pay button stays disabled because /api/quote never resolves — that's
    // the story: a request the browser gave up on, not an HTTP error response.
    const quote = result.requests!.find((r) => r.url.endsWith('/api/quote'));
    expect(quote).toMatchObject({ method: 'GET', status: -1, failed: true, bodyPreviewable: false });
  });

  test('parses the real stacks index and correlates it with the failing action', () => {
    const stacksTexts = entries.filter((e) => e.name.endsWith('.stacks')).map((e) => e.data.toString('utf8'));
    const index = parseStacksTexts(stacksTexts);
    expect(index).not.toBeNull();

    const traceTexts = entries.filter((e) => e.name.endsWith('.trace')).map((e) => e.data.toString('utf8'));
    const parsed = parseTraceTexts(traceTexts);
    expect(parsed.failingAction).not.toBeNull();
    expect(parsed.failingAction!.apiName).toBe('Frame.click');
    expect(index!.byCallId.has(parsed.failingAction!.callId)).toBe(true);
  });

  test('resolves real embedded sources via the src@{sha1(path)} convention', async () => {
    // The committed trace is recorded with sources: true, so this exercises the
    // production sha1(absolute path) → resources/src@{sha1}.txt mapping end to end.
    const result = await callStackOfArchive(entries);
    expect(result.status).toBe('ok');
    expect(result.hasSources).toBe(true);
    const withSource = result.frames!.find((f) => f.source);
    expect(withSource).toBeTruthy();
    expect(withSource!.source!.lines.length).toBeGreaterThan(0);
    // The window really covers the failing line of the recorded scenario script.
    expect(withSource!.line).toBeGreaterThanOrEqual(withSource!.source!.startLine);
  });
});

describe('buildTraceSnapshots — a runner action', () => {
  test('marks the page call the failing runner action drove, not a later teardown call', () => {
    const events = [
      { type: 'before', callId: 'expect@5', class: 'Test', method: 'expect', startTime: 100 },
      {
        type: 'after',
        callId: 'expect@5',
        endTime: 400,
        error: { message: 'Error: expect(locator).toBeVisible() failed' },
      },
      { type: 'error', message: 'Error: expect(locator).toBeVisible() failed' },
      { type: 'before', callId: 'call@3', class: 'Frame', method: 'expect', startTime: 101 },
      { type: 'aria-snapshot', callId: 'call@3', phase: 'after', file: 'aria/call@3-after.json' },
      { type: 'after', callId: 'call@3', endTime: 399, error: { message: 'Expect failed' } },
      { type: 'before', callId: 'call@7', class: 'Frame', method: 'expect', startTime: 501 },
      { type: 'aria-snapshot', callId: 'call@7', phase: 'after', file: 'aria/call@7-after.json' },
      { type: 'after', callId: 'call@7', endTime: 699, error: { message: 'Expect failed' } },
    ];
    const parsed = parseTraceTexts([events.map((e) => JSON.stringify(e)).join('\n')]);
    const res = buildTraceSnapshots(parsed, (file) => `- text: ${file}`);
    expect(res.failingCallId).toBe('call@3');
    expect(res.failingAriaText).toBe('- text: aria/call@3-after.json');
  });
});
