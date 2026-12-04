import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { HIDDEN_VALUE } from '@piwitests/core/mask';
import {
  capturingAction,
  parseTraceTexts,
  SHOWN_CONTEXT_OPTIONS,
  traceFileRank,
} from '../../server/utils/trace-events';
import {
  buildTraceNetwork,
  parseNetworkTexts,
  parseStacksTexts,
  resolveSnapshotFile,
  traceSourceReader,
  type TraceResourceSnapshot,
} from '../../server/utils/trace-insights';
import {
  buildTraceActionDetails,
  buildTraceModel,
  isTraceActionId,
  MAX_MODEL_EVENTS,
  traceCallLogs,
} from '../../server/utils/trace-model';
import { parseZipSync } from '../utils/zip';
import { pageUrlAt } from '../../app/utils/trace-pages';

/** A recorded fixture, read as the server reads a stored trace: its model and what one action's details need. */
function load(fixture: string) {
  const entries = parseZipSync(readFileSync(join(__dirname, '../fixtures', fixture)));
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  const texts = (suffix: string) =>
    entries
      .filter((e) => !e.name.includes('/') && e.name.endsWith(suffix))
      .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
      .map((e) => e.data.toString('utf8'));
  const parsed = parseTraceTexts(texts('.trace'));
  const stacks = parseStacksTexts(texts('.stacks'));
  const network = parseNetworkTexts(texts('.network'));
  const model = buildTraceModel(parsed, {
    network,
    stacks,
    embedsSources: entries.some((e) => e.name.startsWith('src/') || e.name.startsWith('resources/src@')),
  });
  const readSource = traceSourceReader(
    entries.filter((e) => e.name.startsWith('src/')).map((e) => e.name),
    async (name) => byName.get(name) ?? null,
    async (name) => byName.get(`resources/${name}`) ?? null,
  );
  const details = (id: string) =>
    buildTraceActionDetails(parsed, model, id, { stacks, readSource, knownTestFilePath: 'evidence.spec.mjs' });
  const byTitle = (title: string) => model.actions.find((a) => a.title === title)!;
  return { parsed, network, model, details, byTitle, callLogs: () => traceCallLogs(parsed, model) };
}

const PROTOCOL_NAME = /^(?:Frame|Page|BrowserContext|Route|Dialog|WebSocketRoute|APIRequestContext|Test)\./;

describe('the trace model of a Playwright 1.65 test-runner trace', () => {
  const { model, details, byTitle, callLogs } = load('trace-evidence-1.65.zip');
  const CONFIRM = "Click getByRole('button', { name: 'Confirm' })";
  const FILL = `Fill "${HIDDEN_VALUE}" getByLabel('Email')`;

  test('lists each action once, a library call inside the runner action it ran for', () => {
    const ids = model.actions.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(model.actions.filter((a) => a.title === CONFIRM)).toHaveLength(1);
    expect(model.actions.map((a) => a.title).filter((title) => PROTOCOL_NAME.test(title))).toEqual([]);
  });

  test("an action carries its library call's page, call log, stack and captures", () => {
    const click = byTitle(CONFIRM);
    expect(click.kind).toBe('api');
    expect(click.pageId).toBe(model.pages[0]!.id);
    expect(click.location?.file).toContain('evidence.spec.mjs');
    expect(click.has).toEqual({
      log: true,
      stack: true,
      dom: ['before', 'action', 'after'],
      aria: ['before', 'action', 'after'],
      screen: ['before', 'action', 'after'],
    });
    expect(click.end).toBeGreaterThanOrEqual(click.start);
  });

  test("tells the test's own steps, hooks, fixtures, assertions and attachments apart", () => {
    expect(byTitle('Before Hooks').kind).toBe('hook');
    expect(byTitle('Fixture "page"').kind).toBe('fixture');
    expect(byTitle('fill the form').kind).toBe('step');
    expect(byTitle(FILL).parentId).toBe(byTitle('fill the form').id);
    expect(byTitle('Attach "form-state"').kind).toBe('attach');
    expect(byTitle('Expect "toHaveText" locator(\'#answer\')').kind).toBe('expect');
  });

  test('names the failing action, its first error line, the events and what the trace was recorded with', () => {
    const failing = model.actions.find((a) => a.id === model.failingActionId)!;
    expect(failing.error).toBeTruthy();
    expect(model.errors.some((e) => e.includes('toBeEnabled'))).toBe(true);
    expect(model.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'console', level: 'log', text: 'the page loaded' }),
        expect.objectContaining({ kind: 'page-error', text: expect.stringContaining('Uncaught in the page') }),
      ]),
    );
    expect(model.playwrightVersion).toMatch(/^1\.65\./);
    expect(model.sdkLanguage).toBe('javascript');
    expect(model.testTimeout).toBe(30_000);
    expect(model.missing).toEqual([]);
    expect(model.counts.requests).toBeGreaterThanOrEqual(8);
    expect(model.start).toBeLessThanOrEqual(model.actions[0]!.start);
    expect(model.end).toBeGreaterThan(model.start);
  });

  test("lists what the test wrote, the page's dialog and download, and the popup it opened and closed", () => {
    const of = (kind: string) => model.events.filter((e) => e.kind === kind);
    expect(of('stdout')).toEqual([expect.objectContaining({ text: 'stdout: the test starts' })]);
    expect(of('stderr')).toEqual([expect.objectContaining({ text: 'stderr: a warning the test wrote' })]);
    expect(of('dialog')).toEqual([expect.objectContaining({ dialogType: 'confirm', text: 'Pay now?' })]);
    expect(of('download')).toEqual([
      expect.objectContaining({ text: 'report.txt', url: expect.stringMatching(/\/report\.txt$/) }),
    ]);
    const main = model.pages[0]!;
    const popup = model.pages.find((p) => p.openerId === main.id)!;
    expect(popup.closed).toBeGreaterThan(popup.firstSeen);
    expect(of('page-open')).toContainEqual(expect.objectContaining({ pageId: popup.id, openerPageId: main.id }));
    expect(of('page-close')).toEqual([expect.objectContaining({ pageId: popup.id, at: popup.closed })]);
    expect(model.events.map((e) => e.at)).toEqual([...model.events.map((e) => e.at)].sort((a, b) => a - b));
  });

  test("keeps a context's emulation options only", () => {
    const options = model.contexts.flatMap((c) => Object.keys(c.options));
    expect(options).toContain('viewport');
    expect(options.filter((key) => !(SHOWN_CONTEXT_OPTIONS as readonly string[]).includes(key))).toEqual([]);
  });

  test('never holds the text a fill typed', () => {
    expect(JSON.stringify(model)).not.toContain('a@b.test');
  });

  test("an action's details: its arguments and call log with the typed text hidden", async () => {
    const fill = await details(byTitle(FILL).id);
    expect(fill.status).toBe('ok');
    expect(fill.params).toEqual(expect.objectContaining({ value: HIDDEN_VALUE }));
    expect(fill.log).toContain(`  fill("${HIDDEN_VALUE}")`);
    expect(JSON.stringify([fill.action, fill.params, fill.log])).not.toContain('a@b.test');
  });

  test("the failing assertion's details: its whole error and its stack with the test's source", async () => {
    const enabled = await details(byTitle("Expect \"toBeEnabled\" getByRole('button', { name: 'Pay now' })").id);
    expect(enabled.error).toContain('toBeEnabled');
    expect(enabled.log?.length).toBeGreaterThan(0);
    expect(enabled.stack?.status).toBe('ok');
    const top = enabled.stack!.frames![0]!;
    expect(top.file).toContain('evidence.spec.mjs');
    expect(top.source?.lines.join('\n')).toContain('toBeEnabled');
  });

  test("the action details read what the call log says, and so do the attempts' call logs", async () => {
    const title = "Expect \"toBeEnabled\" getByRole('button', { name: 'Pay now' })";
    const enabled = await details(byTitle(title).id);
    expect(enabled.facts).toMatchObject({
      failed: true,
      received: '"disabled"',
      resolvedTo: '<button disabled>Pay now</button>',
    });
    expect(enabled.facts!.retries).toBeGreaterThan(0);
    const answer = await details(byTitle('Expect "toHaveText" locator(\'#answer\')').id);
    expect(answer.facts).toMatchObject({ failed: false });
    expect(answer.facts?.state).toBeUndefined();

    const logs = callLogs();
    expect(logs.actions.every((a) => model.actions.some((m) => m.title === a.title && m.has.log))).toBe(true);
    // The failing action is a soft assertion with no call log: the last action with an error stands for it.
    expect(logs.actions[logs.failingIndex!]!.title).toBe(title);
    expect(logs.actions.find((a) => a.title === title)?.facts).toEqual(enabled.facts);
    expect(JSON.stringify(logs)).not.toContain('a@b.test');
  });

  test("an action's details: what its call returned and an assertion's details; the model, what it attached", async () => {
    const evaluates = model.actions.filter((a) => a.title === 'Evaluate');
    const returned = await Promise.all(evaluates.map(async (a) => (await details(a.id)).returned?.value));
    expect(returned).toContain('{ price: 42 }');
    expect((await details(model.actions.find((a) => a.title === 'Create page')!.id)).returned).toEqual({
      page: '<Page>',
    });

    expect((await details(byTitle('the mocked price').id)).assertion).toEqual({
      matcher: 'toBe',
      negated: false,
      expected: '41',
      received: '42',
      message: 'the mocked price',
    });
    const enabled = await details(byTitle("Expect \"toBeEnabled\" getByRole('button', { name: 'Pay now' })").id);
    expect(enabled.assertion).toMatchObject({ matcher: 'toBeEnabled', expected: 'enabled', received: 'disabled' });
    expect(enabled.assertion?.timeoutMs).toBe(500);
    expect((await details(byTitle(CONFIRM).id)).assertion).toBeUndefined();

    expect(byTitle('Attach "form-state"').attachments).toEqual([
      { name: 'form-state', contentType: 'text/plain', sha1: 'c3b0c04f6922bcd08e18859670facf5fd71a6b6b' },
    ]);
    expect(model.actions.filter((a) => a.attachments).map((a) => a.title)).toEqual([
      'Attach "form-state"',
      'Attach "error-context"',
      'Attach "error-context"',
    ]);
  });

  test('an id the model does not list has no details', async () => {
    expect((await details('nope@1')).status).toBe('no-action');
  });

  test("each action's address at the moments it captured its page, and each page's context", () => {
    const click = byTitle(CONFIRM);
    expect(click.urls?.before).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(click.urls?.after).toBe(click.urls?.before);
    // The popup was opened by the test's page, in the same browser context.
    const [page, popup] = model.pages;
    expect(popup?.openerId).toBe(page!.id);
    expect(page?.context).toBeDefined();
    expect(popup?.context).toBe(page!.context);
    expect(model.contexts[page!.context!]?.origin).toBe('library');
  });
});

describe('the trace model of a Playwright 1.63 test-runner trace', () => {
  const { parsed, model } = load('trace-aria-screen-1.63.zip');

  test('lists a runner action under its own id, with the captures of the call that ran for it', () => {
    const ids = model.actions.map((a) => a.id);
    expect(ids).toContain('pw:api@44');
    expect(ids).not.toContain('call@13');
    const fill = model.actions.find((a) => a.id === 'pw:api@44')!;
    expect(fill.has.dom).toEqual(['before', 'action', 'after']);
    expect(fill.has.screen).toEqual(['before', 'action', 'after']);
    expect(fill.has.log).toBe(true);
    expect(model.failingActionId).toBe('pw:api@46');
  });

  test("keeps where an action acted at its input: the box of its element, a click's point, its context's viewport", () => {
    const fill = model.actions.find((a) => a.id === 'pw:api@44')!;
    const viewport = { width: 1280, height: 720 };
    expect(fill.target).toEqual({ box: { x: 102.203125, y: 79.875, width: 185, height: 21 }, viewport });
    const click = model.actions.find((a) => a.target?.point)!;
    expect(click.target).toEqual({
      box: { x: 8, y: 100.875, width: 67.125, height: 21 },
      point: { x: 41.56, y: 111.37 },
      viewport,
    });
    expect(model.actions.filter((a) => a.target)).toHaveLength(2);
  });

  test("the runner action's id opens the captures of its call", () => {
    expect(resolveSnapshotFile(parsed, 'pw:api@44', 'screen', 'before')).toBe(
      resolveSnapshotFile(parsed, 'call@13', 'screen', 'before'),
    );
    expect(resolveSnapshotFile(parsed, 'pw:api@44', 'screen', 'before')).toMatch(/^screenshots\//);
  });

  test('keeps the capture taken at an input apart from the one after the action', () => {
    expect(resolveSnapshotFile(parsed, 'pw:api@44', 'screen', 'action')).toBe('screenshots/call@13-action.png');
    expect(resolveSnapshotFile(parsed, 'pw:api@44', 'screen', 'after')).toBe('screenshots/call@13-after.png');
  });
});

describe('the trace model of a library trace (Playwright 1.60)', () => {
  const { model, details } = load('trace-live-state-1.60.zip');

  test('lists each library call, and says what the trace was recorded without', () => {
    expect(model.actions.every((a) => a.kind === 'api')).toBe(true);
    expect(model.testIdAttribute).toBe('data-testid');
    expect(model.missing).toEqual(['screenshots', 'sources', 'aria']);
  });

  test("a fill's details hide the text it typed", async () => {
    const fill = model.actions.find((a) => a.title === "Fill locator('#pw'): typed text")!;
    const shown = await details(fill.id);
    expect(shown.params).toEqual(expect.objectContaining({ value: HIDDEN_VALUE }));
    expect(shown.log?.some((line) => line.includes(HIDDEN_VALUE))).toBe(true);
    expect(shown.stack?.status).toBe('ok');
    expect(shown.stack?.hasSources).toBe(false);
  });

  test('gives each call the place the test made it, from the `.stacks` file', async () => {
    expect(model.actions.every((a) => a.location?.file.endsWith('record-live-state-traces.mjs'))).toBe(true);
    const click = model.actions.find((a) => a.title === "Click locator('#missing')")!;
    const top = (await details(click.id)).stack!.frames![0]!;
    expect(click.location).toMatchObject({ line: top.line, column: top.column });
  });
});

describe('how many actions the model lists', () => {
  test('lists at most `maxActions`, the earliest first, and counts them all', () => {
    const entries = parseZipSync(readFileSync(join(__dirname, '../fixtures', 'trace-live-state-1.60.zip')));
    const texts = (suffix: string) =>
      entries
        .filter((e) => !e.name.includes('/') && e.name.endsWith(suffix))
        .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
        .map((e) => e.data.toString('utf8'));
    const parsed = parseTraceTexts(texts('.trace'));
    const input = { network: [], stacks: parseStacksTexts(texts('.stacks')), embedsSources: false };
    const all = buildTraceModel(parsed, { ...input, maxActions: Infinity });
    const two = buildTraceModel(parsed, { ...input, maxActions: 2 });
    expect(all.actions.length).toBeGreaterThan(2);
    expect(two.actions).toEqual(all.actions.slice(0, 2));
    expect(two.counts.actions).toBe(all.counts.actions);
  });
});

describe('where an action acted, from its input event', () => {
  test('keeps a box and a point made of finite numbers, a box of no negative size', () => {
    const click = (id: string, input: Record<string, unknown>) => [
      { type: 'before', callId: id, startTime: 1, class: 'Frame', method: 'click', params: {}, pageId: 'page@1' },
      { type: 'input', callId: id, ...input },
      { type: 'after', callId: id, endTime: 2 },
    ];
    const lines = [
      { type: 'context-options', origin: 'library', browserName: 'chromium', wallTime: 1000, monotonicTime: 0 },
      ...click('call@1', { point: { x: 5, y: 6 }, box: { x: 1, y: 2, width: 30, height: 10 } }),
      ...click('call@2', { point: { x: 'a', y: 6 }, box: { x: 1, y: 2, width: -30, height: 10 } }),
      ...click('call@3', { box: { x: 1, y: 2, width: 30 } }),
      {
        type: 'context-options',
        origin: 'library',
        browserName: 'chromium',
        wallTime: 1000,
        monotonicTime: 0,
        options: { viewport: { width: 640, height: 360 } },
      },
      ...click('call@4', { box: { x: 4, y: 4, width: 8, height: 8 } }),
    ];
    // JSON cannot carry Infinity; a number too large for a double parses to it.
    const text = lines
      .map((l) => JSON.stringify(l))
      .join('\n')
      .replace('"x":5,', '"x":1e999,');
    const model = buildTraceModel(parseTraceTexts([text]), { network: [], stacks: null, embedsSources: false });
    const target = (id: string) => model.actions.find((a) => a.id === id)?.target;
    expect(target('call@1')).toEqual({ box: { x: 1, y: 2, width: 30, height: 10 } });
    expect(target('call@2')).toBeUndefined();
    expect(target('call@3')).toBeUndefined();
    // A context's viewport goes with the actions recorded after its options.
    expect(target('call@4')).toEqual({
      box: { x: 4, y: 4, width: 8, height: 8 },
      viewport: { width: 640, height: 360 },
    });
  });
});

describe("an action's call log", () => {
  test('hides the value of a secret request header and a typed text', async () => {
    const lines = [
      { type: 'context-options', origin: 'library', browserName: 'chromium', wallTime: 1000, monotonicTime: 0 },
      { type: 'before', callId: 'call@1', startTime: 1, class: 'APIRequestContext', method: 'fetch', params: {} },
      { type: 'log', callId: 'call@1', message: '→ GET https://api.test/items' },
      { type: 'log', callId: 'call@1', message: '  authorization: Bearer s3cr3t-token-value' },
      { type: 'log', callId: 'call@1', message: '  accept: application/json' },
      { type: 'after', callId: 'call@1', endTime: 2 },
    ];
    const parsed = parseTraceTexts([lines.map((e) => JSON.stringify(e)).join('\n')]);
    const model = buildTraceModel(parsed, { network: [], stacks: null, embedsSources: false });
    const shown = await buildTraceActionDetails(parsed, model, 'call@1', {
      stacks: null,
      readSource: async () => null,
    });
    expect(shown.log).toContain('  accept: application/json');
    expect(JSON.stringify(shown.log)).not.toContain('s3cr3t-token-value');
    expect(shown.log?.some((line) => line.startsWith('  authorization: '))).toBe(true);
  });
});

describe('isTraceActionId', () => {
  test.each(['call@13', 'pw:api@44', 'pper@129', 'attach@d7eab6b8d8f9f861fcd53b31593a25e5', 'expect@7'])(
    'accepts %s',
    (id) => expect(isTraceActionId(id)).toBe(true),
  );
  test.each(['', 'call', 'call@', '@1', 'a b@1', '../x@1', 'x@1/2', `${'a'.repeat(81)}@1`])('refuses %j', (id) =>
    expect(isTraceActionId(id)).toBe(false),
  );
});

/** A library trace made of these events, read as the server reads one, and one action's details. */
function synthetic(events: object[], options: { stacks?: string } = {}) {
  const parsed = parseTraceTexts([
    [
      { type: 'context-options', origin: 'library', browserName: 'chromium', wallTime: 1000, monotonicTime: 0 },
      ...events,
    ]
      .map((e) => JSON.stringify(e))
      .join('\n'),
  ]);
  const stacks = options.stacks ? parseStacksTexts([options.stacks]) : null;
  const model = buildTraceModel(parsed, { network: [], stacks, embedsSources: false });
  const details = (id: string) => buildTraceActionDetails(parsed, model, id, { stacks, readSource: async () => null });
  return { parsed, model, details };
}

const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
const call = (callId: string, method: string, params: object, extra: object[] = [], after: object = {}) => [
  { type: 'before', callId, startTime: 1, class: 'Frame', method, params },
  ...extra.map((e) => ({ callId, ...e })),
  { type: 'after', callId, endTime: 2, ...after },
];

describe("what an action's details hide", () => {
  test('the text a typing typed and a password field holds, in the call log', async () => {
    const { details } = synthetic(
      call('call@1', 'type', { selector: '#pw', text: 'hunter2' }, [
        { type: 'log', message: 'elementHandle.type("hunter2")' },
        { type: 'log', message: '  locator resolved to <input type="password" value="hunter2"/>' },
        { type: 'log', message: '  fill("hunter2")' },
      ]),
    );
    const shown = await details('call@1');
    expect(JSON.stringify(shown)).not.toContain('hunter2');
    expect(shown.log).toContain(`elementHandle.type("${HIDDEN_VALUE}")`);
    expect(shown.params).toEqual({ selector: '#pw', text: HIDDEN_VALUE });
  });

  test('a credential in any call log line, its error and its stack', async () => {
    const { details } = synthetic(
      call(
        'call@1',
        'fill',
        { selector: '#token', value: 'x' },
        [
          { type: 'log', message: '  location: https://app.test/cb?code=OAUTHCODE123&access_token=SECRET123' },
          { type: 'log', message: `  x-custom: ${TOKEN}` },
          { type: 'log', message: `Error: Bearer ${TOKEN}` },
        ],
        { error: { message: `Error: failed with ${TOKEN}\nCall log:\n  -   fill("hunter2")` } },
      ),
      { stacks: JSON.stringify({ files: ['/repo/a.spec.ts'], stacks: [[1, [[0, 3, 1, 'test']]]] }) },
    );
    const shown = JSON.stringify(await details('call@1'));
    for (const secret of [TOKEN, 'OAUTHCODE123', 'SECRET123', 'hunter2']) expect(shown).not.toContain(secret);
  });

  test('what a call read from a field that holds a secret, and the credentials of what any call returned', async () => {
    const { details } = synthetic([
      ...call('call@1', 'inputValue', { selector: 'internal:label="Password"i' }, [], {
        result: { value: 'hunter2pw' },
      }),
      ...call(
        'call@2',
        'textContent',
        { selector: '#pw' },
        [{ type: 'log', message: '  locator resolved to <input type="password" id="pw"/>' }],
        { result: { value: 'hunter3pw' } },
      ),
      ...call('call@3', 'evaluateExpression', { expression: '() => token' }, [], { result: { value: { s: TOKEN } } }),
    ]);
    const shown = await Promise.all(['call@1', 'call@2', 'call@3'].map(details));
    expect(shown[0]!.returned).toEqual({ value: HIDDEN_VALUE });
    expect(shown[1]!.returned).toEqual({ value: HIDDEN_VALUE });
    expect(JSON.stringify(shown)).not.toMatch(new RegExp(`hunter2pw|hunter3pw|${TOKEN}`));
  });

  test("the values the trace's secret fields held, in any call: a handle's read, an evaluation, an ARIA snapshot", async () => {
    const { details } = synthetic([
      {
        type: 'frame-snapshot',
        snapshot: {
          callId: 'call@1',
          phase: 'after',
          frameId: 'f',
          pageId: 'p',
          html: ['HTML', {}, ['BODY', {}, ['INPUT', { type: 'password', __playwright_value_: 'hunter3pw' }]]],
        },
      },
      ...call('call@1', 'fill', { selector: 'internal:label="PIN"i', value: '4321' }),
      ...call('call@2', 'inputValue', {}, [], { result: { value: 'hunter3pw' } }),
      ...call('call@3', 'evaluateExpression', { expression: 'els => els.map(e => e.value)' }, [], {
        result: { value: { a: [{ s: 'ann' }, { s: 'hunter3pw' }], id: 1 } },
      }),
      ...call('call@4', 'inputValue', {}, [], { result: { value: '4321' } }),
      ...call('call@5', 'ariaSnapshot', { selector: 'form' }, [], {
        result: { snapshot: '- textbox "Password": hunter2pw\n- textbox "Name": ann' },
      }),
      ...call('call@6', 'evaluateExpression', { expression: 'fail()' }, [], {
        error: { message: 'Error: hunter3pw is wrong' },
      }),
    ]);
    const shown = await Promise.all(['call@2', 'call@3', 'call@4', 'call@5', 'call@6'].map(details));
    expect(JSON.stringify(shown)).not.toMatch(/hunter3pw|hunter2pw|4321/);
    expect(shown[0]!.returned).toEqual({ value: HIDDEN_VALUE });
    expect(shown[1]!.returned).toEqual({ value: `["ann", "${HIDDEN_VALUE}"]` });
    expect(shown[2]!.returned).toEqual({ value: HIDDEN_VALUE });
    expect(shown[3]!.returned!.snapshot).toContain('textbox \\"Name\\": ann');
  });

  test('what an assertion on a field that holds a secret expected, in its arguments too', async () => {
    const { details } = synthetic(
      call('call@1', 'expect', {
        selector: 'internal:label="Password"i',
        expression: 'to.have.value',
        expectedText: [{ string: 'hunter2pw' }],
        isNot: false,
      }),
    );
    const shown = await details('call@1');
    expect(JSON.stringify(shown)).not.toContain('hunter2pw');
    expect(shown.params).toMatchObject({ expectedText: HIDDEN_VALUE, expression: 'to.have.value' });
    expect(shown.assertion).toMatchObject({ matcher: 'toHaveValue', expected: HIDDEN_VALUE });
  });

  test("the arguments a library trace records: a credential's, a header's, a cookie's and a keyboard's text", async () => {
    const { details } = synthetic([
      ...call('call@1', 'setHTTPCredentials', { httpCredentials: { username: 'ann', password: 'hunter2pw' } }),
      ...call('call@2', 'setExtraHTTPHeaders', { headers: [{ name: 'x-api-key', value: 'KEY12345' }] }),
      ...call('call@3', 'addCookies', { cookies: [{ name: 'sid', value: 'COOKIE12345', domain: 'a.test' }] }),
      ...call('call@4', 'keyboardType', { text: 'typed-secret' }),
    ]);
    const shown = JSON.stringify(await Promise.all(['call@1', 'call@2', 'call@3', 'call@4'].map(details)));
    for (const secret of ['hunter2pw', 'KEY12345', 'COOKIE12345', 'typed-secret']) expect(shown).not.toContain(secret);
    expect(shown).toContain('"name":"x-api-key"');
  });
});

describe("a context's options", () => {
  test('keeps how the page was emulated, never a credential', () => {
    const parsed = parseTraceTexts([
      JSON.stringify({
        type: 'context-options',
        origin: 'library',
        browserName: 'firefox',
        wallTime: 1000,
        monotonicTime: 0,
        options: {
          viewport: { width: 390, height: 844 },
          geolocation: { latitude: 48.85, longitude: 2.35 },
          reducedMotion: 'reduce',
          forcedColors: 'active',
          contrast: 'more',
          httpCredentials: { username: 'ann', password: 'hunter2pw' },
          extraHTTPHeaders: { authorization: 'Bearer KEY12345' },
        },
      }),
    ]);
    const model = buildTraceModel(parsed, { network: [], stacks: null, embedsSources: false });
    expect(model.contexts[0]!.options).toEqual({
      viewport: { width: 390, height: 844 },
      geolocation: { latitude: 48.85, longitude: 2.35 },
      reducedMotion: 'reduce',
      forcedColors: 'active',
      contrast: 'more',
    });
    expect(model.testTimeout).toBeUndefined();
  });
});

describe("the credentials of a trace's events", () => {
  test('in what the test wrote, a dialog and a download', () => {
    const { model } = synthetic([
      { type: 'stdout', timestamp: 1, text: `token=${TOKEN}\n` },
      { type: 'stderr', timestamp: 2, text: 'password: "hunter2pw"\n' },
      {
        type: 'event',
        time: 3,
        class: 'BrowserContext',
        method: 'dialog',
        params: { type: 'prompt', message: `Paste ${TOKEN}` },
      },
      {
        type: 'event',
        time: 4,
        class: 'BrowserContext',
        method: 'download',
        params: { url: 'https://app.test/export?access_token=SECRET123', suggestedFilename: 'export.csv' },
      },
    ]);
    const shown = JSON.stringify(model.events);
    for (const secret of [TOKEN, 'hunter2pw', 'SECRET123']) expect(shown).not.toContain(secret);
    expect(model.events.map((e) => e.kind)).toEqual(['stdout', 'stderr', 'dialog', 'download']);
  });

  test("a dialog's named value, a data address's content, and a secret the parser's cut split", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(3200)}\n-----END PRIVATE KEY-----\n`;
    const split = `${pem}${'x'.repeat(3980 - pem.length)}${TOKEN}`;
    const { model } = synthetic([
      { type: 'stdout', timestamp: 1, text: split },
      { type: 'event', time: 2, class: 'BrowserContext', method: 'dialog', params: { type: 'alert', message: split } },
      {
        type: 'event',
        time: 3,
        class: 'BrowserContext',
        method: 'dialog',
        params: { type: 'alert', message: "password: 'hunter2pw'" },
      },
      {
        type: 'event',
        time: 4,
        class: 'BrowserContext',
        method: 'download',
        params: { url: 'data:text/plain;charset=utf-8,API_KEY%3Dhunter3pw', suggestedFilename: 'env.txt' },
      },
    ]);
    const shown = JSON.stringify(model.events);
    for (const secret of ['ghp_', 'hunter2pw', 'hunter3pw']) expect(shown).not.toContain(secret);
    expect(model.events.at(-1)).toMatchObject({ kind: 'download', url: 'data:text/plain;charset=utf-8,…' });
  });
});

describe("a trace's pages and their addresses", () => {
  test('a page belongs to the context whose trace recorded it, and an address keeps no credential', () => {
    const file = (browserName: string, events: object[]) =>
      [{ type: 'context-options', origin: 'library', browserName, wallTime: 1000, monotonicTime: 0 }, ...events]
        .map((e) => JSON.stringify(e))
        .join('\n');
    const parsed = parseTraceTexts([
      file('chromium', [
        {
          type: 'before',
          callId: 'call@1',
          startTime: 1,
          class: 'Frame',
          method: 'goto',
          params: {},
          pageId: 'page@a',
        },
        {
          type: 'frame-snapshot',
          snapshot: {
            callId: 'call@1',
            phase: 'after',
            pageId: 'page@a',
            frameId: 'frame@a',
            frameUrl: `https://shop.test/account?access_token=${TOKEN}`,
            html: ['HTML', {}],
            isMainFrame: true,
          },
        },
        { type: 'after', callId: 'call@1', endTime: 2 },
      ]),
      file('firefox', [
        {
          type: 'before',
          callId: 'call@2',
          startTime: 3,
          class: 'Frame',
          method: 'click',
          params: {},
          pageId: 'page@b',
        },
        { type: 'after', callId: 'call@2', endTime: 4 },
      ]),
    ]);
    const model = buildTraceModel(parsed, { network: [], stacks: null, embedsSources: false });
    expect(model.pages.map((p) => [p.id, model.contexts[p.context!]?.browser])).toEqual([
      ['page@a', 'chromium'],
      ['page@b', 'firefox'],
    ]);
    const url = model.actions.find((a) => a.id === 'call@1')?.urls?.after;
    expect(url).toMatch(/^https:\/\/shop\.test\/account\?access_token=/);
    expect(url).not.toContain(TOKEN);
    expect(model.actions.find((a) => a.id === 'call@2')?.urls).toBeUndefined();
  });
});

describe("what the test wrote, among a trace's events", () => {
  test("never pushes out the page's events: its first and last lines are kept, and the page's all", () => {
    const lines = Array.from({ length: 2500 }, (_, i) => ({ type: 'stdout', timestamp: i, text: `line ${i}\n` }));
    const { model } = synthetic([
      ...lines,
      { type: 'console', messageType: 'error', text: 'cart broke', time: 3000 },
      {
        type: 'event',
        time: 3001,
        class: 'Page',
        method: 'pageError',
        params: { error: { error: { message: 'boom' } } },
      },
    ]);
    const kinds = model.events.map((e) => e.kind);
    expect(kinds.filter((kind) => kind === 'stdout')).toHaveLength(500);
    expect(kinds.slice(-2)).toEqual(['console', 'page-error']);
    expect(model.counts.events).toBe(2502);
    expect(model.events[0]).toMatchObject({ text: 'line 0' });
    expect(model.events.find((e) => e.text === 'line 2499')).toBeDefined();
  });

  test('a Buffer the test wrote, held as base64, and an end that counts the last line', () => {
    const { model } = synthetic([
      { type: 'stdout', timestamp: 10, base64: btoa('server listening on 3000\n') },
      { type: 'stderr', timestamp: 5000, text: 'shutting down\n' },
      { type: 'event', class: 'BrowserContext', method: 'dialog', params: { type: 'alert', message: 'untimed' } },
    ]);
    expect(model.events.map((e) => e.text)).toEqual(['server listening on 3000', 'shutting down']);
    expect(model.end).toBeGreaterThanOrEqual(model.events.at(-1)!.at);
  });
});

describe('the trace model of an unusual trace', () => {
  test('a trace that failed nowhere names no failing action', () => {
    const { model } = synthetic([...call('call@1', 'goto', { url: 'https://a.test' }), ...call('call@2', 'click', {})]);
    expect(model.errors).toEqual([]);
    expect(model.failingActionId).toBeUndefined();
  });

  test('a trace of many events is listed up to its caps, its counts saying how many it holds', () => {
    const events = Array.from({ length: 130_000 }, (_, i) => ({
      type: 'console',
      messageType: 'log',
      text: `line ${i}`,
      time: i,
    }));
    const { model } = synthetic(events);
    expect(model.events).toHaveLength(MAX_MODEL_EVENTS);
    expect(model.counts.events).toBe(130_000);
  });

  test("a page's console never pushes out what happened to its pages", () => {
    const flood = Array.from({ length: 2500 }, (_, i) => ({
      type: 'console',
      messageType: 'log',
      text: `line ${i}`,
      time: i,
    }));
    const { model } = synthetic([
      ...flood,
      {
        type: 'event',
        time: 3000,
        class: 'BrowserContext',
        method: 'dialog',
        params: { type: 'alert', message: 'ok' },
      },
    ]);
    expect(model.events).toHaveLength(MAX_MODEL_EVENTS);
    expect(model.events.at(-1)).toMatchObject({ kind: 'dialog', text: 'ok' });
    expect(model.counts.events).toBe(2501);
  });

  test('a runner action with only the stack it records inline has that stack', async () => {
    const { model, details, byTitle } = load('trace-evidence-1.65.zip');
    const soft = byTitle('the mocked price');
    expect(soft.has.stack).toBe(true);
    const shown = await details(soft.id);
    expect(shown.stack?.status).toBe('ok');
    expect(shown.stack?.frames?.[0]?.file).toContain('evidence.spec.mjs');
    expect(model.failingActionId).toBe(byTitle(`Expect "toBeEnabled" getByRole('button', { name: 'Pay now' })`).id);
  });

  test('the input-time snapshot of a trace before 1.63 is the action phase', () => {
    const { model } = load('trace-live-state-1.60.zip');
    const click = model.actions.find((a) => a.title === "Click locator('#open')")!;
    expect(click.has.dom).toContain('action');
  });
});

describe('capturingAction', () => {
  test('of several library calls a runner action ran, takes the one that captured the page', () => {
    const runner = { callId: 'pw:api@1', apiName: 'Test.pw:api', class: 'Test', method: 'pw:api', startTime: 0 };
    const first = {
      callId: 'call@1',
      apiName: 'Frame.x',
      class: 'Frame',
      method: 'x',
      startTime: 1,
      stepId: 'pw:api@1',
    };
    const second = { ...first, callId: 'call@2', screenshotBefore: 'screenshots/b.png' };
    expect(capturingAction([runner, first, second], 'pw:api@1')).toBe(second);
    expect(capturingAction([runner, first], 'pw:api@1')).toBe(first);
  });
});

describe('the captures taken at an action’s input', () => {
  test('are the Action moment, and the page after it only when a later capture exists', () => {
    const events = [
      { type: 'before', callId: 'call@1', class: 'Frame', method: 'fill', startTime: 100 },
      { type: 'screenshot', callId: 'call@1', phase: 'before', file: 'screenshots/call@1-before.png' },
      { type: 'screenshot', callId: 'call@1', phase: 'action', file: 'screenshots/call@1-action.png' },
      { type: 'aria-snapshot', callId: 'call@1', phase: 'action', file: 'aria/call@1-action.json' },
      { type: 'aria-snapshot', callId: 'call@1', phase: 'after', file: 'aria/call@1-after.json' },
      { type: 'after', callId: 'call@1', endTime: 200 },
    ];
    const parsed = parseTraceTexts([events.map((e) => JSON.stringify(e)).join('\n')]);
    const model = buildTraceModel(parsed, { network: [], stacks: null, embedsSources: false });
    const fill = model.actions.find((a) => a.id === 'call@1')!;
    expect(fill.has.screen).toEqual(['before', 'action']);
    expect(fill.has.aria).toEqual(['action', 'after']);
    // The page after an action with no later capture is still its input-time one, for the readers asking for `after`.
    expect(resolveSnapshotFile(parsed, 'call@1', 'screen', 'after')).toBe('screenshots/call@1-action.png');
    expect(resolveSnapshotFile(parsed, 'call@1', 'aria', 'action')).toBe('aria/call@1-action.json');
    expect(resolveSnapshotFile(parsed, 'call@1', 'aria', 'after')).toBe('aria/call@1-after.json');
  });
});

describe('the moments a trace records besides its actions (Playwright 1.65)', () => {
  const { parsed, network, model, details } = load('trace-evidence-1.65.zip');
  const [page, popup] = model.pages;

  test("lists each page's navigations, the document requests of its main frame, never an iframe's", () => {
    const navigations = model.events.filter((e) => e.kind === 'navigation');
    expect(navigations.map((e) => [e.pageId, new URL(e.text).pathname, e.status])).toEqual([
      [page!.id, '/', 200],
      [popup!.id, '/popup', 200],
    ]);
    // No action ran in the popup: its address comes from its navigation alone.
    expect(model.actions.filter((a) => a.pageId === popup!.id)).toEqual([]);
    expect(pageUrlAt(model, popup!.id, popup!.firstSeen)).toMatch(/\/popup$/);
  });

  test('names the page of each console message and uncaught error', () => {
    const fromPages = model.events.filter((e) => e.kind === 'console' || e.kind === 'page-error');
    expect(fromPages.length).toBeGreaterThan(0);
    expect(new Set(fromPages.map((e) => e.pageId))).toEqual(new Set([page!.id]));
    expect(model.events.filter((e) => e.kind === 'stderr').every((e) => e.pageId === undefined)).toBe(true);
  });

  test('gives every request its page, and none to a request of the test’s API client', () => {
    const requests = buildTraceNetwork(parsed, network).requests!;
    const pages = new Map(requests.map((r) => [new URL(r.url).pathname, r.pageId ?? null]));
    expect(pages.get('/popup')).toBe(popup!.id);
    expect(pages.get('/api/price')).toBe(page!.id);
    expect(pages.get('/api/items')).toBeNull();
  });

  test('marks when an assertion checked again, as many times as its call log says it retried', async () => {
    const retried = model.actions.filter((a) => a.retriedAt?.length);
    expect(retried.map((a) => a.title)).toEqual([`Expect "toBeEnabled" getByRole('button', { name: 'Pay now' })`]);
    const [assertion] = retried;
    const answer = await details(assertion!.id);
    expect(assertion!.retriedAt!.length).toBe(answer.facts?.retries);
    for (const at of assertion!.retriedAt!) {
      expect(at).toBeGreaterThanOrEqual(assertion!.start);
      expect(at).toBeLessThanOrEqual(assertion!.end!);
    }
  });

  test("gives each line of an action's call log the moment the trace recorded it", async () => {
    const answer = await details(model.actions.find((a) => a.retriedAt?.length)!.id);
    expect(answer.logAt).toHaveLength(answer.log!.length);
    expect([...answer.logAt!].sort((a, b) => a - b)).toEqual(answer.logAt);
  });

  test('keeps no line times for a call log the trace recorded none for', async () => {
    const untimed = synthetic(
      call('call@1', 'click', {}, [
        { type: 'log', callId: 'call@1', message: "waiting for getByRole('button')" },
        { type: 'log', callId: 'call@1', time: 5, message: 'retrying click action, attempt #2' },
      ]),
    );
    const answer = await untimed.details('call@1');
    expect(answer.log).toHaveLength(2);
    expect(answer.logAt).toBeUndefined();
    expect(untimed.model.actions[0]!.retriedAt).toBeUndefined();
  });
});

describe('the retries and navigations of an unusual trace', () => {
  test('a long retrying call keeps its latest retries, and its details count them all', async () => {
    const tries = Array.from({ length: 120 }, (_, i) => [
      'waiting for element to be visible, enabled and stable',
      'element is visible, enabled and stable',
      'scrolling into view if needed',
      'done scrolling',
      '<div class="overlay"></div> intercepts pointer events',
      `retrying click action, attempt #${i + 2}`,
    ]).flat();
    const lines = ["waiting for getByRole('button')", ...tries];
    const { model, details } = synthetic(
      call(
        'call@1',
        'click',
        {},
        lines.map((message, i) => ({ type: 'log', time: 10 + i, message })),
      ),
    );
    const action = model.actions[0]!;
    const answer = await details('call@1');
    expect(answer.facts?.retries).toBe(120);
    expect(action.retriedAt).toHaveLength(120);
    // The last retry, its line the last of the log, on the wall clock (1000 + its trace time).
    expect(action.retriedAt!.at(-1)).toBe(1000 + 10 + lines.length - 1);
  });

  const document = (frame: string, url: string, extra: object = {}): TraceResourceSnapshot => ({
    _resourceType: 'document',
    pageref: 'page@1',
    _frameref: frame,
    request: { method: 'GET', url },
    response: { status: 200 },
    ...extra,
  });
  const navigations = (events: object[], network: TraceResourceSnapshot[], anchored = true) => {
    const context = anchored
      ? { type: 'context-options', origin: 'library', browserName: 'chromium', wallTime: 1000, monotonicTime: 0 }
      : { type: 'context-options', origin: 'library', browserName: 'chromium' };
    const parsed = parseTraceTexts([[context, ...events].map((e) => JSON.stringify(e)).join('\n')]);
    const model = buildTraceModel(parsed, { network, stacks: null, embedsSources: false });
    return model.events.filter((e) => e.kind === 'navigation').map((e) => [e.at, e.text]);
  };

  test("without its DOM captures, a page's main frame is the one its goto went to, never an iframe before it", () => {
    const goto = { type: 'before', callId: 'call@1', startTime: 8, class: 'Frame', method: 'goto', pageId: 'page@1' };
    expect(
      navigations(
        [
          { ...goto, params: { url: '/checkout' } },
          { type: 'after', callId: 'call@1', endTime: 12 },
        ],
        [
          document('frame@widget', 'https://shop.test/widget', { _monotonicTime: 5 }),
          document('frame@main', 'https://shop.test/checkout', { _monotonicTime: 10 }),
        ],
      ),
    ).toEqual([[1010, 'https://shop.test/checkout']]);
  });

  test("places a request by its date only when the model's times are dates", () => {
    const dated = document('frame@main', 'https://shop.test/', { startedDateTime: new Date(1_000_050).toISOString() });
    expect(navigations([], [dated])).toEqual([[1_000_050, 'https://shop.test/']]);
    expect(navigations([], [dated], false)).toEqual([]);
    expect(navigations([], [{ ...dated, _monotonicTime: 40 }], false)).toEqual([[40, 'https://shop.test/']]);
  });
});
