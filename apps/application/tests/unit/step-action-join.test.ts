import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { joinStepsToActions, type JoinAction } from '../../shared/step-action-join';
import { parseTraceTexts, traceFileRank } from '../../server/utils/trace-events';
import { buildTimelineTraceActions, parseNetworkTexts, parseStacksTexts } from '../../server/utils/trace-insights';
import { buildTraceModel } from '../../server/utils/trace-model';
import { categorizeStep } from '@piwitests/core/step-analysis';
import type { TraceModelAction } from '../../types/api';
import { parseZipSync } from '../utils/zip';

const SPEC = '/srv/e2e/tests/cart.spec.ts';

function action(id: string, title: string, line: number | null, kind = 'api', column = 5, start?: number): JoinAction {
  return { id, title, kind, start, location: line == null ? null : { file: SPEC, line, column } };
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

  test('past the gap the step cap leaves, a step takes the action that started with it', () => {
    // 600 iterations of one call; the cap kept the first 499, a marker, and the failing last one.
    const click = "Click getByRole('row')";
    const actions = Array.from({ length: 600 }, (_, i) => action(`call@${i + 1}`, click, 9, 'api', 7, 1_000 + i * 10));
    const step = (i: number) => ({
      title: click,
      category: 'action',
      location: `${SPEC}:9:7`,
      startTime: 1_000 + i * 10,
    });
    const steps = [
      ...Array.from({ length: 499 }, (_, i) => step(i)),
      { title: '100 steps not stored', category: 'piwi:dropped' },
      step(599),
    ];
    const joined = joinStepsToActions(steps, actions);
    expect(joined[0]).toBe('call@1');
    expect(joined[498]).toBe('call@499');
    expect(joined[499]).toBeNull();
    expect(joined[500]).toBe('call@600');
  });

  test('steps that ran at once each take the action that started with them, whatever order they are stored in', () => {
    // Two test.steps in Promise.all call one helper: B's click starts first, A's step is stored first.
    const click = "Click getByRole('button')";
    const actions = [
      action('s@A', 'user A', 4, 'step', 3, 100),
      action('s@B', 'user B', 5, 'step', 3, 100),
      action('call@B', click, 20, 'api', 9, 101),
      action('call@A', click, 20, 'api', 9, 103),
    ];
    const steps = [
      { title: 'user A', category: 'test.step', location: `${SPEC}:4:3`, startTime: 100 },
      { title: click, category: 'action', location: `${SPEC}:20:9`, startTime: 103 },
      { title: 'user B', category: 'test.step', location: `${SPEC}:5:3`, startTime: 100 },
      { title: click, category: 'action', location: `${SPEC}:20:9`, startTime: 101 },
    ];
    expect(joinStepsToActions(steps, actions)).toEqual(['s@A', 'call@A', 's@B', 'call@B']);
  });

  test('pairs in order when the steps and the trace ran on clocks that do not overlap', () => {
    const click = "Click getByRole('row')";
    const actions = [1, 2, 3].map((n) => action(`call@${n}`, click, 9, 'api', 7, 5_000_000 + n));
    const steps = [3, 2, 1].map((n) => ({ title: click, category: 'action', location: `${SPEC}:9:7`, startTime: n }));
    expect(joinStepsToActions(steps, actions)).toEqual(['call@1', 'call@2', 'call@3']);
  });

  test('joins a call site written under another root, by its folder and file name', () => {
    const step = { title: 'Click', category: 'action', location: '/merge/root/tests/cart.spec.ts:9:7' };
    const trace = {
      id: 'call@1',
      title: 'Click',
      kind: 'api',
      location: { file: '/shard/root/tests/cart.spec.ts', line: 9, column: 7 },
    };
    expect(joinStepsToActions([step], [trace])).toEqual(['call@1']);
    const otherFolder = { ...trace, location: { ...trace.location, file: '/shard/root/e2e/cart.spec.ts' } };
    expect(joinStepsToActions([step], [otherFolder])).toEqual([null]);
  });

  test('scans each candidate once: a long loop whose titles never match stays fast', () => {
    const actions = Array.from({ length: 10_000 }, (_, i) =>
      action(`call@${i}`, 'Fill "<hidden>" getByLabel(\'Qty\')', 9, 'api', 7, 1_000 + i),
    );
    const steps = Array.from({ length: 5_000 }, (_, i) => ({
      title: `Fill "${i}"`,
      category: 'input',
      location: `${SPEC}:9:7`,
      startTime: 1_000 + i * 2,
    }));
    const started = performance.now();
    const joined = joinStepsToActions(steps, actions);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(joined[0]).toBe('call@0');
    expect(joined[4_999]).toBe('call@9998');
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

/** Playwright's category of a step, from the kind of action it ran as. */
const PLAYWRIGHT_CATEGORIES: Record<string, string> = {
  step: 'test.step',
  hook: 'hook',
  fixture: 'fixture',
  expect: 'expect',
  attach: 'test.attach',
  api: 'pw:api',
};

/**
 * The steps the reporter would store for a trace's actions: depth first, each child under its parent, with the
 * reporter's own category, the typed text a trace hides shown, the target in the subtitle and a start time 1 ms off.
 */
function reporterSteps(actions: readonly TraceModelAction[]) {
  const children = new Map<string | undefined, TraceModelAction[]>();
  for (const a of actions) {
    const parent = a.parentId && actions.some((p) => p.id === a.parentId) ? a.parentId : undefined;
    children.set(parent, [...(children.get(parent) ?? []), a]);
  }
  const ordered: TraceModelAction[] = [];
  const visit = (parent: string | undefined) => {
    for (const a of children.get(parent) ?? []) {
      ordered.push(a);
      visit(a.id);
    }
  };
  visit(undefined);
  return ordered.map((a) => {
    const target = /\s((?:getBy|locator\(|page\.).*)$/.exec(a.title);
    const title = (target ? a.title.slice(0, target.index) : a.title).replace('"<hidden>"', '"typed"');
    return {
      id: a.id,
      title,
      subtitle: target?.[1],
      category: categorizeStep(title, PLAYWRIGHT_CATEGORIES[a.kind]),
      location: a.location ? `${a.location.file}:${a.location.line}:${a.location.column}` : undefined,
      startTime: a.start + 1,
    };
  });
}

describe('the timeline actions of a recorded trace', () => {
  test.each(['trace-evidence-1.65.zip', 'trace-aria-screen-1.63.zip', 'trace-live-state-1.60.zip'])(
    '%s: every action keeps its model id, and the steps the reporter would store join their own',
    (fixture) => {
      const { model, actions } = timelineActions(fixture);
      expect(actions.map((a) => a.id)).toEqual(model.actions.map((a) => a.id));
      const steps = reporterSteps(model.actions);
      expect(joinStepsToActions(steps, actions)).toEqual(steps.map((s) => s.id));
    },
  );

  test('an assertion with no stack of its own in the .stacks file takes the one it recorded inline', () => {
    const { model, actions } = timelineActions('trace-evidence-1.65.zip');
    const inline = model.actions.filter((a) => a.kind === 'expect' && a.has.stack);
    expect(inline.length).toBeGreaterThan(0);
    for (const a of inline) {
      const frames = actions.find((t) => t.id === a.id)?.frames;
      expect(frames?.[0]?.line, a.title).toBe(a.location?.line);
    }
  });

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
