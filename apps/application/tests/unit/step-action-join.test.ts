import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { joinStepsToActions, type JoinAction } from '../../shared/step-action-join';
import { parseTraceTexts, traceFileRank } from '../../server/utils/trace-events';
import { buildTimelineTraceActions, parseNetworkTexts, parseStacksTexts } from '../../server/utils/trace-insights';
import { buildTraceModel } from '../../server/utils/trace-model';
import { parseZipSync } from '../utils/zip';

const SPEC = '/srv/e2e/tests/cart.spec.ts';

function action(id: string, title: string, line: number | null, kind = 'api', column = 5): JoinAction {
  return { id, title, kind, location: line == null ? null : { file: SPEC, line, column } };
}

describe('joinStepsToActions', () => {
  test('pairs each step with the action of its title and call site, in order', () => {
    const steps = [
      { title: 'Navigate to "/cart"', category: 'pw:api', location: 'tests/cart.spec.ts:4:12' },
      { title: "Click getByRole('button')", category: 'pw:api', location: 'tests/cart.spec.ts:5:5' },
    ];
    const actions = [
      action('call@1', 'Navigate to "/cart"', 4, 'api', 12),
      action('call@2', "Click getByRole('button')", 5),
    ];
    expect(joinStepsToActions(steps, actions)).toEqual(['call@1', 'call@2']);
  });

  test('gives the n-th step of a loop the n-th action at its call site', () => {
    const step = { title: "Click getByRole('row')", category: 'pw:api', location: `${SPEC}:9:7` };
    const actions = [9, 9, 9].map((line, i) => action(`call@${i + 1}`, "Click getByRole('row')", line, 'api', 7));
    expect(joinStepsToActions([step, step, step], actions)).toEqual(['call@1', 'call@2', 'call@3']);
    // A fourth iteration the trace does not hold joins nothing.
    expect(joinStepsToActions([step, step, step, step], actions)).toEqual(['call@1', 'call@2', 'call@3', null]);
  });

  test('joins a step with no call site to an action with none, by title and order', () => {
    const fixture = { title: 'Fixture "page"', category: 'fixture' };
    const actions = [
      { id: 'f@1', title: 'Fixture "page"', kind: 'fixture' },
      { id: 'f@2', title: 'Fixture "page"', kind: 'fixture' },
    ];
    expect(joinStepsToActions([fixture, fixture], actions)).toEqual(['f@1', 'f@2']);
  });

  test('joins a step the trace titles otherwise to the action of its kind on the same line of the same file', () => {
    const step = { title: 'Fill "hunter2" getByLabel(\'Password\')', category: 'pw:api', location: `${SPEC}:8:20` };
    const expectStep = { title: 'Expect "toBeVisible"', category: 'expect', location: `${SPEC}:8:40` };
    const actions = [
      action('call@4', "Fill getByLabel('Password')", 8, 'api', 20),
      action('call@5', 'Expect "toBeVisible"', 8, 'expect', 40),
    ];
    expect(joinStepsToActions([step, expectStep], actions)).toEqual(['call@4', 'call@5']);
    // Another kind, another file or another line joins nothing.
    expect(joinStepsToActions([{ ...step, category: 'test.step' }], actions)).toEqual([null]);
    expect(joinStepsToActions([{ ...step, location: '/srv/e2e/tests/other.spec.ts:8:20' }], actions)).toEqual([null]);
    expect(joinStepsToActions([{ ...step, location: `${SPEC}:9:20` }], actions)).toEqual([null]);
  });

  test('reads a step as the reporter stores it: its target in the subtitle, its own category', () => {
    const steps = [
      { title: 'Expect "toHaveText"', subtitle: "locator('#total')", category: 'assertion', location: `${SPEC}:13:38` },
      { title: 'Fill "1"', subtitle: "getByLabel('Quantity')", category: 'input', location: `${SPEC}:4:37` },
      { title: 'Fill "2"', subtitle: "getByLabel('Quantity')", category: 'input', location: `${SPEC}:4:37` },
    ];
    const actions = [
      action('call@54', 'Fill "<hidden>" getByLabel(\'Quantity\')', 4, 'api', 37),
      action('call@56', 'Fill "<hidden>" getByLabel(\'Quantity\')', 4, 'api', 37),
      action('call@61', 'Expect "toHaveText" locator(\'#total\')', 13, 'expect', 38),
    ];
    expect(joinStepsToActions(steps, actions)).toEqual(['call@61', 'call@54', 'call@56']);
  });

  test('an action joins one step at most', () => {
    const step = { title: "Click getByRole('button')", category: 'pw:api', location: `${SPEC}:5:5` };
    const renamed = { ...step, title: 'Click the button' };
    expect(joinStepsToActions([step, renamed], [action('call@2', "Click getByRole('button')", 5)])).toEqual([
      'call@2',
      null,
    ]);
  });
});

/** A recorded trace's timeline actions, as the timeline route reads them. */
function timelineActions(fixture: string) {
  const entries = parseZipSync(readFileSync(join(__dirname, '../fixtures', fixture)));
  const texts = (suffix: string) =>
    entries
      .filter((e) => !e.name.includes('/') && e.name.endsWith(suffix))
      .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
      .map((e) => e.data.toString('utf8'));
  const parsed = parseTraceTexts(texts('.trace'));
  const stacks = parseStacksTexts(texts('.stacks'));
  const model = buildTraceModel(parsed, {
    network: parseNetworkTexts(texts('.network')),
    stacks,
    embedsSources: false,
  });
  return {
    model,
    actions: buildTimelineTraceActions(parsed, stacks, model, { knownTestFilePath: 'evidence.spec.mjs' }),
  };
}

const CATEGORIES: Record<string, string> = {
  step: 'test.step',
  hook: 'hook',
  fixture: 'fixture',
  expect: 'expect',
  attach: 'test.attach',
  api: 'pw:api',
};

describe('the timeline actions of a recorded trace', () => {
  test.each(['trace-evidence-1.65.zip', 'trace-aria-screen-1.63.zip', 'trace-live-state-1.60.zip'])(
    '%s: every action keeps its model id, and steps written as the reporter writes them join their own',
    (fixture) => {
      const { model, actions } = timelineActions(fixture);
      expect(actions.map((a) => a.id)).toEqual(model.actions.map((a) => a.id));
      const steps = model.actions.map((a) => ({
        title: a.title,
        category: CATEGORIES[a.kind],
        location: a.location ? `${a.location.file}:${a.location.line}:${a.location.column}` : undefined,
      }));
      expect(joinStepsToActions(steps, actions)).toEqual(model.actions.map((a) => a.id));
    },
  );

  test('a runner action takes the call stack of the library call that ran for it', () => {
    // Before 1.65 a runner action has an id of its own, and the stack is the library call's.
    const { model, actions } = timelineActions('trace-aria-screen-1.63.zip');
    const click = model.actions.find((a) => a.kind === 'api' && a.title.startsWith('Click'))!;
    expect(click.id).toMatch(/^pw:api@/);
    const frames = actions.find((a) => a.id === click.id)!.frames!;
    expect(frames[0]?.file).toMatch(/snap\.spec\.js$/);
    expect(frames[0]?.line).toBe(click.location?.line);
  });
});
