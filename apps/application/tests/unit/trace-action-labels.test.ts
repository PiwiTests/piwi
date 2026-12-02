import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { parseTraceTexts, traceActionLabel, type TraceAction } from '../../server/utils/trace-events';
import { buildTraceSnapshots } from '../../server/utils/trace-insights';
import { parseTraceArchive } from '../../server/utils/trace-import';
import { openArchive } from '../../server/utils/archive-reader';
import { buildZip } from '../../server/utils/trace-zip';
import { parseZipSync } from '../utils/zip';

/** A Playwright 1.63 test-runner trace: runner actions in `test.trace`, the library calls they made in `1-trace.trace`. */
const FIXTURE = readFileSync(join(__dirname, '../fixtures/trace-aria-screen-1.63.zip'));
const entries = parseZipSync(FIXTURE);
const parsed = parseTraceTexts(
  ['test.trace', '0-trace.trace', '1-trace.trace'].map(
    (name) => entries.find((e) => e.name === name)?.data.toString('utf8') ?? '',
  ),
);
const byCallId = (callId: string) => parsed.actions.find((a) => a.callId === callId)!;

function action(overrides: Partial<TraceAction>): TraceAction {
  return { callId: 'call@1', apiName: 'Frame.click', class: 'Frame', method: 'click', startTime: 0, ...overrides };
}

describe('trace action labels on a Playwright 1.63 trace', () => {
  test('a runner action reads its own title and subtitle', () => {
    expect(byCallId('pw:api@45').label).toBe("Click getByRole('button', { name: 'Pay now' })");
    expect(byCallId('fixture@35').label).toBe('Fixture "browser"');
    expect(byCallId('fixture@92').group).toBe('configuration');
  });

  test('a library call reads the title of the runner action it ran for, never its protocol name', () => {
    const click = byCallId('call@17');
    expect(click.apiName).toBe('Frame.click');
    expect(click.stepId).toBe('pw:api@46');
    expect(click.label).toBe("Click getByRole('button', { name: 'Cancel' })");
    expect(byCallId('call@11').label).toBe('Navigate data:');
  });

  test('the text a fill types is hidden, the field it went to kept', () => {
    expect(byCallId('pw:api@44').label).toBe(`Fill "<hidden>" getByRole('textbox', { name: 'Email address' })`);
    expect(byCallId('call@13').label).toBe(byCallId('pw:api@44').label);
    expect(parsed.actions.map((a) => a.label).join('\n')).not.toContain('a@b.test');
  });

  test('the filmstrip captions name each step as the test wrote it', () => {
    const steps = buildTraceSnapshots(parsed, () => null).steps;
    expect(steps.map((s) => s.title)).toEqual([
      'Navigate data:',
      `Fill "<hidden>" getByRole('textbox', { name: 'Email address' })`,
      "Click getByRole('button', { name: 'Pay now' })",
      "Click getByRole('button', { name: 'Cancel' })",
    ]);
  });

  test('an imported trace lists each runner action once, without the library call that is its twin', async () => {
    const { entryNames, readEntry } = openArchive(FIXTURE);
    const imported = await parseTraceArchive(entryNames, readEntry);
    const titles = ((imported.case.steps ?? []) as Array<{ title: string }>).map((s) => s.title);
    expect(titles.filter((t) => t === "Click getByRole('button', { name: 'Cancel' })")).toHaveLength(1);
    expect(titles.some((t) => /^(?:Frame|Test|BrowserContext)\./.test(t))).toBe(false);
  });
});

describe('traceActionLabel', () => {
  test('a library call with no runner action is named by its method, as the video marks name it', () => {
    const fill = action({
      apiName: 'Frame.fill',
      method: 'fill',
      params: { selector: 'internal:label="Password"i', value: 'hunter2' },
    });
    expect(traceActionLabel(fill, undefined)).toBe("Fill getByLabel('Password'): typed text");
    const goto = action({ apiName: 'Frame.goto', method: 'goto', params: { url: 'https://shop.test/cart?token=abc' } });
    expect(traceActionLabel(goto, undefined)).toBe('Navigate to https://shop.test/cart');
  });

  test('a call the marks do not know keeps the name the trace gives it', () => {
    expect(
      traceActionLabel(action({ apiName: 'Page.screenshot', class: 'Page', method: 'screenshot' }), undefined),
    ).toBe('Page.screenshot');
    expect(traceActionLabel(action({ apiName: 'locator.check', method: undefined }), undefined)).toBe('locator.check');
    // An older trace records the API name the test called: it names the call as the test wrote it.
    const recorded = action({
      apiName: 'page.goto',
      class: 'Frame',
      method: 'goto',
      params: { url: 'https://a.test' },
    });
    expect(traceActionLabel(recorded, undefined)).toBe('page.goto');
  });

  test('a typed secret in a runner title is hidden, wherever the runner action names it', () => {
    const runner = action({
      callId: 'pw:api@9',
      class: 'Test',
      title: 'Fill "s3cr3t-Passw0rd"',
      subtitle: "getByLabel('Password')",
    });
    expect(traceActionLabel(runner, undefined)).toBe(`Fill "<hidden>" getByLabel('Password')`);
    expect(traceActionLabel(action({ stepId: 'pw:api@9' }), runner)).toBe(`Fill "<hidden>" getByLabel('Password')`);
  });
});

describe('what each action is named by', () => {
  test("a library call that records its own title takes the runner action's, locator included", () => {
    const runner = action({
      callId: 'expect@7',
      class: 'Test',
      method: 'expect',
      title: 'Expect "toBeVisible"',
      subtitle: "getByRole('dialog', { name: 'Confirm' })",
    });
    const call = action({ class: 'Frame', method: 'expect', title: 'Expect "toBeVisible"', stepId: 'expect@7' });
    expect(traceActionLabel(call, runner)).toBe(`Expect "toBeVisible" getByRole('dialog', { name: 'Confirm' })`);
    expect(traceActionLabel(call, undefined)).toBe('Expect "toBeVisible"');
  });

  test("a step of the test's own keeps its words; a call that types hides them", () => {
    const step = action({ class: 'Test', method: 'test.step', title: 'Type "hello" in the search box' });
    expect(traceActionLabel(step, undefined)).toBe('Type "hello" in the search box');
    const typing = action({
      class: 'Test',
      method: 'pw:api',
      title: 'Type "hello"',
      subtitle: "getByRole('searchbox')",
    });
    expect(traceActionLabel(typing, undefined)).toBe(`Type "<hidden>" getByRole('searchbox')`);
  });

  test('a wait the test made is listed under its title', () => {
    const texts = [
      JSON.stringify({
        type: 'before',
        callId: 'call@1',
        startTime: 1,
        class: 'Page',
        method: '__waitInfo__',
        title: 'Wait for event "download"',
        pageId: 'p',
      }),
      JSON.stringify({ type: 'screenshot', callId: 'call@1', phase: 'before', file: 'screenshots/call@1-before.png' }),
      JSON.stringify({ type: 'after', callId: 'call@1', endTime: 2 }),
      JSON.stringify({ type: 'before', callId: 'call@2', startTime: 3, class: 'Frame', method: 'click', pageId: 'p' }),
      JSON.stringify({ type: 'screenshot', callId: 'call@2', phase: 'before', file: 'screenshots/call@2-before.png' }),
      JSON.stringify({ type: 'after', callId: 'call@2', endTime: 4 }),
    ].join('\n');
    const waited = parseTraceTexts([texts]);
    expect(waited.actions[0]!.label).toBe('Wait for event "download"');
    expect(buildTraceSnapshots(waited, () => null).steps.map((s) => s.callId)).toEqual(['call@1', 'call@2']);
  });

  test("an imported runner action keeps its step's category, whatever its title says", async () => {
    const { entryNames, readEntry } = openArchive(FIXTURE);
    const imported = await parseTraceArchive(entryNames, readEntry);
    const steps = (imported.case.steps ?? []) as Array<{ title: string; category: string }>;
    expect(steps.find((s) => s.title === 'Before Hooks')?.category).toBe('hook');
    expect(steps.find((s) => s.title === 'Fixture "browser"')?.category).toBe('fixture');
  });

  test("a library call that shares its runner action's id, as from Playwright 1.65, is named by it and adds no step", async () => {
    const lines = (...events: object[]) => events.map((e) => JSON.stringify(e)).join('\n');
    const runner = lines(
      { type: 'context-options', origin: 'testRunner', wallTime: 1000, monotonicTime: 0 },
      { type: 'before', callId: 'pper@5', startTime: 10, class: 'Test', method: 'pw:api', title: 'Evaluate' },
      { type: 'after', callId: 'pper@5', endTime: 20 },
    );
    const library = lines(
      {
        type: 'context-options',
        origin: 'library',
        browserName: 'chromium',
        title: 'a.spec.ts:3 › pays',
        wallTime: 1000,
        monotonicTime: 0,
      },
      { type: 'before', callId: 'pper@5', startTime: 11, class: 'Frame', method: 'evaluateExpression', pageId: 'p' },
      { type: 'after', callId: 'pper@5', endTime: 19 },
    );
    const parsed = parseTraceTexts([runner, library]);
    const call = parsed.actions.find((a) => a.class === 'Frame')!;
    expect(call.stepId).toBe('pper@5');
    expect(parsed.actions.map((a) => a.label)).toEqual(['Evaluate', 'Evaluate']);

    const archive = buildZip([
      { name: 'test.trace', data: Buffer.from(runner) },
      { name: '0-trace.trace', data: Buffer.from(library) },
    ]);
    const { entryNames, readEntry } = openArchive(archive);
    const imported = await parseTraceArchive(entryNames, readEntry);
    expect(((imported.case.steps ?? []) as Array<{ title: string }>).map((s) => s.title)).toEqual(['Evaluate']);
  });
});
