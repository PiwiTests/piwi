import { describe, expect, it } from 'vitest';
import type { TraceModelAction } from '~~/types/api';
import {
  actionAt,
  capturedPage,
  failedActionIds,
  filterTraceActionRows,
  stepActionId,
  stepFailure,
  traceActionRows,
} from '~/utils/trace-action-list';

function action(id: string, start: number, end: number | undefined, extra: Partial<TraceModelAction> = {}) {
  return {
    id,
    kind: 'api',
    title: id,
    start,
    end,
    has: { log: false, stack: false, dom: [], aria: [], screen: [] },
    ...extra,
  } satisfies TraceModelAction;
}

// A hook with a fixture, then a step holding a failing assertion, then a soft failure and an open action.
const ACTIONS: TraceModelAction[] = [
  action('step@1', 200, 700, { kind: 'step', title: 'Check the résumé' }),
  action('hook@1', 0, 100, { kind: 'hook', title: 'Before Hooks' }),
  action('fix@1', 10, 90, { kind: 'fixture', title: 'Fixture "page"', parentId: 'hook@1' }),
  action('call@2', 300, 650, { kind: 'expect', title: 'Expect "toHaveText"', parentId: 'step@1', error: 'Timed out' }),
  action('call@1', 210, 250, { title: "Click getByRole('button')", parentId: 'step@1' }),
  action('call@3', 800, 820, { kind: 'expect', title: 'Expect "toBeVisible"', error: 'Not visible' }),
  action('call@4', 900, undefined, { title: 'Wait for event', parentId: 'gone@1' }),
];

describe('traceActionRows', () => {
  it('nests each action under its parent, siblings in the order they started', () => {
    const rows = traceActionRows(ACTIONS);
    expect(rows.map((r) => [r.action.id, r.depth])).toEqual([
      ['hook@1', 0],
      ['fix@1', 1],
      ['step@1', 0],
      ['call@1', 1],
      ['call@2', 1],
      ['call@3', 0],
      ['call@4', 0],
    ]);
    expect(rows.find((r) => r.action.id === 'call@2')?.duration).toBe(350);
    expect(rows.find((r) => r.action.id === 'call@4')?.duration).toBeNull();
  });

  it('lists the actions of a cycle of parents, from the first one that started', () => {
    const rows = traceActionRows([
      action('root', 0, 1),
      action('b', 20, 30, { parentId: 'a' }),
      action('a', 10, 40, { parentId: 'b' }),
    ]);
    expect(rows.map((r) => `${r.action.id}:${r.depth}`)).toEqual(['root:0', 'a:0', 'b:1']);
  });

  it('lists an action that names itself its parent once, as a root', () => {
    const rows = traceActionRows([action('a', 0, 1, { parentId: 'a' })]);
    expect(rows.map((r) => [r.action.id, r.depth])).toEqual([['a', 0]]);
  });
});

describe('filterTraceActionRows', () => {
  const rows = traceActionRows(ACTIONS);

  it('keeps the matching rows with the actions they ran inside, ignoring case and accents', () => {
    expect(filterTraceActionRows(rows, 'tohavetext').map((r) => r.action.id)).toEqual(['step@1', 'call@2']);
    expect(filterTraceActionRows(rows, 'RESUME').map((r) => r.action.id)).toEqual(['step@1']);
  });

  it('keeps every row for a blank query, and none when nothing matches', () => {
    expect(filterTraceActionRows(rows, '  ')).toHaveLength(rows.length);
    expect(filterTraceActionRows(rows, 'nothing like it')).toEqual([]);
  });
});

describe('stepping through the list', () => {
  const rows = traceActionRows(ACTIONS);
  const ids = rows.map((r) => r.action.id);

  it('moves a row at a time and holds at the ends', () => {
    expect(stepActionId(ids, 'step@1', 1)).toBe('call@1');
    expect(stepActionId(ids, 'step@1', -1)).toBe('fix@1');
    expect(stepActionId(ids, 'hook@1', -1)).toBe('hook@1');
    expect(stepActionId(ids, 'call@4', 1)).toBe('call@4');
    expect(stepActionId(ids, 'call@4', Infinity)).toBe('call@4');
    // The selection is filtered out: down enters at the top, up at the bottom, Home and End at theirs.
    expect(stepActionId(ids, 'unknown', 1)).toBe('hook@1');
    expect(stepActionId(ids, 'unknown', -1)).toBe('call@4');
    expect(stepActionId(ids, 'unknown', -Infinity)).toBe('hook@1');
    expect(stepActionId(ids, 'unknown', Infinity)).toBe('call@4');
    expect(stepActionId([], 'hook@1', 1)).toBeNull();
  });

  it('steps between the failed actions in list order, wrapping around', () => {
    const failed = failedActionIds(rows);
    expect(failed).toEqual(['call@2', 'call@3']);
    expect(stepFailure(rows, failed, 'call@2', 1)).toBe('call@3');
    expect(stepFailure(rows, failed, 'call@3', 1)).toBe('call@2');
    expect(stepFailure(rows, failed, 'call@2', -1)).toBe('call@3');
  });

  it('from an action that did not fail, goes to the next failed one below it or the one above', () => {
    const failed = failedActionIds(rows);
    expect(stepFailure(rows, failed, 'hook@1', 1)).toBe('call@2');
    expect(stepFailure(rows, failed, 'hook@1', -1)).toBe('call@3');
    expect(stepFailure(rows, failed, 'call@1', -1)).toBe('call@3');
    expect(stepFailure(rows, failed, 'call@4', 1)).toBe('call@2');
    expect(stepFailure(rows, failed, 'call@4', -1)).toBe('call@3');
    expect(stepFailure(rows, failed, null, 1)).toBe('call@2');
    expect(stepFailure(rows, [], 'hook@1', 1)).toBeNull();
  });
});

describe('actionAt', () => {
  const rows = traceActionRows(ACTIONS);

  it('names the innermost action running at a moment', () => {
    expect(actionAt(rows, 50)).toBe('fix@1');
    expect(actionAt(rows, 400)).toBe('call@2');
    expect(actionAt(rows, 220)).toBe('call@1');
  });

  it('names the last action started before a moment no action spans, and none before the first', () => {
    expect(actionAt(rows, 760)).toBe('call@2');
    expect(actionAt(rows, 950)).toBe('call@4');
    expect(actionAt(rows, -5)).toBeNull();
  });

  it('tells an action that captured its page, at any moment and in any form, from one that captured none', () => {
    const none = { log: false, stack: false, dom: [], aria: [], screen: [] };
    expect(capturedPage(action('a', 0, 1))).toBe(false);
    expect(capturedPage(action('a', 0, 1, { has: { ...none, dom: ['after'] } }))).toBe(true);
    expect(capturedPage(action('a', 0, 1, { has: { ...none, screen: ['action'] } }))).toBe(true);
    expect(capturedPage(action('a', 0, 1, { has: { ...none, aria: ['before'] } }))).toBe(true);
  });

  it('reads only the actions a filter keeps, unless it keeps none of them', () => {
    const outer = (action: TraceModelAction) => action.id === 'step@1';
    expect(actionAt(rows, 220, outer)).toBe('step@1');
    expect(actionAt(rows, 950, outer)).toBe('step@1');
    expect(actionAt(rows, 50, outer)).toBe('fix@1');
  });
});
