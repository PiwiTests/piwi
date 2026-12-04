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
    expect(traceViewStateFromQuery(traceViewQuery({ view: 'video' })).view).toBe('video');
    expect(traceViewStateFromQuery({ action: ['a', 'b'], phase: 'during', view: 'film', tab: 'snapshot' })).toEqual({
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

  it('names a moment, read back only as a whole number of milliseconds', () => {
    expect(traceViewPath(7, { at: 1_796_241_130_264.4, tab: 'console' })).toBe(
      '/test-run-cases/7/trace?tab=console&at=1796241130264',
    );
    expect(traceViewStateFromQuery({ at: '1796241130264' }).at).toBe(1_796_241_130_264);
    for (const at of ['-5', '1e9', '12.5', '', ['1', '2']]) expect(traceViewStateFromQuery({ at }).at).toBeUndefined();
  });

  it('names the locator the Locator tab looks for, read back only when it holds one', () => {
    expect(traceViewPath(7, { tab: 'locator', locator: " getByRole('button', { name: 'Pay' }) " })).toBe(
      '/test-run-cases/7/trace?tab=locator&locator=getByRole%28%27button%27%2C+%7B+name%3A+%27Pay%27+%7D%29',
    );
    expect(traceViewStateFromQuery({ tab: 'locator', locator: "getByText('Pay')" })).toMatchObject({
      tab: 'locator',
      locator: "getByText('Pay')",
    });
    for (const locator of ['', '   ', 'x'.repeat(1001), ['a', 'b']]) {
      expect(traceViewStateFromQuery({ locator }).locator).toBeUndefined();
    }
    // An address never names a locator it would not read back.
    expect(traceViewQuery({ tab: 'locator', locator: 'x'.repeat(1001) }).locator).toBeUndefined();
  });
});
