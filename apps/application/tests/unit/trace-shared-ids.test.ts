import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { extractDomSnapshot } from '../../server/utils/dom-snapshot-render';
import {
  actionHolds,
  capturingAction,
  parseTraceTexts,
  traceFileRank,
  type TraceAction,
} from '../../server/utils/trace-events';
import { buildTraceSnapshots, resolveSnapshotFile } from '../../server/utils/trace-insights';
import { parseZipSync } from '../utils/zip';

/**
 * A Playwright 1.65 test-runner trace, recorded by `scripts/record-evidence-trace.mjs`: each library call carries the
 * call id of the runner action it ran for, so one id names two actions. Actions are found by label, which a new
 * recording keeps.
 */
const entries = parseZipSync(readFileSync(join(__dirname, '../fixtures/trace-evidence-1.65.zip')));
const parsed = parseTraceTexts(
  entries
    .filter((entry) => !entry.name.includes('/') && entry.name.endsWith('.trace'))
    .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
    .map((entry) => entry.data.toString('utf8')),
);
const CONFIRM = "Click getByRole('button', { name: 'Confirm' })";
const runner = parsed.actions.find((a) => a.class === 'Test' && a.label === CONFIRM)!;
const call = parsed.actions.find((a) => a.class !== 'Test' && a.label === CONFIRM)!;

describe('a trace whose library calls share their runner action’s id (Playwright 1.65)', () => {
  test('the click is one id for two actions, linked as twins', () => {
    expect(call.callId).toBe(runner.callId);
    expect(call.stepId).toBe(runner.callId);
  });

  test('the action an id names for its page is the library call, which captured it', () => {
    expect(capturingAction(parsed.actions, runner.callId)).toBe(call);
    expect(call.point).toBeDefined();
    expect(resolveSnapshotFile(parsed, runner.callId, 'screen', 'before')).toMatch(/^screenshots\//);
    expect(resolveSnapshotFile(parsed, runner.callId, 'aria', 'after')).toMatch(/^aria\//);
  });

  test("the page after the click shows the click's own pointer", () => {
    const result = extractDomSnapshot(parsed, 2_000_000, {}, { callId: runner.callId, phase: 'after' });
    expect(result.status).toBe('ok');
    expect(result.html).toContain(`data-piwi-pointer="${call.point!.x},${call.point!.y}"`);
  });

  test('the failing step reads the accessibility tree its library call captured', () => {
    const view = buildTraceSnapshots(parsed, () => '- heading "Checkout" [level=1]');
    expect(view.failingCallId).toBeTruthy();
    expect(view.failingAriaText).toContain('heading "Checkout"');
    expect(view.steps.filter((s) => s.title === CONFIRM)).toHaveLength(1);
  });
});

describe('actionHolds', () => {
  test('climbs through a runner action that shares its id with a library call', () => {
    const at = (overrides: Partial<TraceAction>): TraceAction => ({
      callId: 'x@1',
      apiName: 'Test.step',
      class: 'Test',
      method: 'test.step',
      startTime: 0,
      ...overrides,
    });
    const step = at({ callId: 'x@1' });
    const child = at({ callId: 'x@2', parentId: 'x@1', method: 'pw:api' });
    const twin = at({ callId: 'x@1', class: 'Frame', method: 'click', apiName: 'Frame.click', startTime: 1 });
    expect(actionHolds([step, child, twin], step, child)).toBe(true);
  });
});
