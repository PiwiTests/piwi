import { describe, expect, it } from 'vitest';
import { traceViewPath, traceViewQuery, traceViewStateFromQuery } from '../../app/utils/trace-view-url';

describe('the trace view’s address', () => {
  it('names the action, the moment, the view and the tab', () => {
    expect(traceViewPath(7, { action: 'call@13', phase: 'before', view: 'aria', tab: 'network' })).toBe(
      '/test-run-cases/7/trace?action=call%4013&phase=before&view=aria&tab=network',
    );
    expect(traceViewPath(7, { tab: 'console' })).toBe('/test-run-cases/7/trace?tab=console');
    expect(traceViewPath(7)).toBe('/test-run-cases/7/trace');
  });

  it('reads back what it names, and nothing it does not know', () => {
    const state = { action: 'call@13', phase: 'action', view: 'dom', tab: 'log' } as const;
    expect(traceViewStateFromQuery(traceViewQuery(state))).toEqual(state);
    expect(traceViewStateFromQuery({ action: ['a', 'b'], phase: 'during', view: 'video', tab: 'locator' })).toEqual({
      action: undefined,
      phase: undefined,
      view: undefined,
      tab: undefined,
    });
    expect(traceViewStateFromQuery({ action: 'x'.repeat(201) }).action).toBeUndefined();
    expect(traceViewQuery({ action: null, tab: 'call' })).toEqual({
      action: undefined,
      phase: undefined,
      view: undefined,
      tab: 'call',
    });
  });
});
