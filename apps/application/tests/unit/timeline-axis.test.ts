import { describe, test, expect } from 'vitest';
import type { TimelineItem } from '../../shared/failure-timeline';
import {
  axisTickLabels,
  axisTicks,
  callSpans,
  formatAxisTick,
  formatFromFailure,
  pausesInWindow,
  placeFloating,
  stepLabelAt,
} from '../../app/utils/timeline-axis';

function step(id: string, at: number, duration: number, extra: Partial<TimelineItem> = {}): TimelineItem {
  return { id, lane: 'steps', kind: 'step', at, duration, label: id, ref: { section: 'steps', index: 0 }, ...extra };
}

describe('formatFromFailure', () => {
  test('reads a moment from the failure, as precise as its distance needs', () => {
    expect(formatFromFailure(10_000, 10_000)).toBe('t+0');
    expect(formatFromFailure(10_020, 10_000)).toBe('t+0');
    expect(formatFromFailure(8_800, 10_000)).toBe('t-1.2s');
    expect(formatFromFailure(22_400, 10_000)).toBe('t+12s');
    expect(formatFromFailure(10_000 - 5 * 60_000, 10_000)).toBe('t-5m');
    expect(formatFromFailure(10_000 + 3 * 3_600_000, 10_000)).toBe('t+3h');
  });
});

describe('formatAxisTick', () => {
  test('words a tick in seconds as precise as a short window needs', () => {
    expect(formatAxisTick(10_350, 10_000, { start: 9_800, end: 10_600 })).toBe('t+0.35s');
    expect(formatAxisTick(8_500, 10_000, { start: 6_000, end: 12_000 })).toBe('t-1.5s');
    expect(formatAxisTick(10_001, 10_000, { start: 9_800, end: 10_600 })).toBe('t+0');
  });

  test('reads a window of 10 s or more as the list does', () => {
    expect(formatAxisTick(40_000, 10_000, { start: 0, end: 60_000 })).toBe('t+30s');
  });
});

describe('axisTicks and axisTickLabels', () => {
  test('spreads five ticks over the window and blanks a label that repeats the one before', () => {
    const ticks = axisTicks({ start: 0, end: 400 });
    expect(ticks).toEqual([0, 100, 200, 300, 400]);
    expect(axisTickLabels(ticks, (at) => (at < 250 ? 'a' : 'b'))).toEqual(['a', '', '', 'b', '']);
  });
});

describe('stepLabelAt', () => {
  test('names the innermost step running at a moment', () => {
    const steps = [step('outer', 0, 1_000), step('inner', 200, 300), step('later', 2_000, 100)];
    expect(stepLabelAt(steps, 250)).toBe('inner');
    expect(stepLabelAt(steps, 900)).toBe('outer');
    expect(stepLabelAt(steps, 1_500)).toBeNull();
  });
});

describe('callSpans', () => {
  test('joins consecutive steps that share a call site, and a step without one ends the run', () => {
    const origin = { file: 'tests/pages/checkout.ts', line: 12, function: null, chain: [] };
    const spans = callSpans([
      step('a', 0, 100, { group: 'Checkout.pay' }),
      step('b', 100, 200, { group: 'Checkout.pay' }),
      step('c', 300, 50),
      step('d', 400, 100, { origin }),
      step('e', 500, 100, { group: 'Checkout.pay' }),
    ]);
    expect(spans.map((s) => [s.id, s.label, s.start, s.end])).toEqual([
      ['a', 'Checkout.pay', 0, 300],
      ['d', 'checkout.ts', 400, 500],
      ['e', 'Checkout.pay', 500, 600],
    ]);
  });
});

describe('pausesInWindow', () => {
  test('keeps the stops that overlap the window', () => {
    const pause = (id: string, at: number, duration: number) => ({
      id,
      at,
      duration,
      label: 'Click',
      reason: 'breakpoint',
      location: null,
    });
    const shown = pausesInWindow([pause('before', 0, 100), pause('across', 900, 300), pause('after', 2_500, 10)], {
      start: 1_000,
      end: 2_000,
    });
    expect(shown.map((p) => p.id)).toEqual(['across']);
  });
});

describe('placeFloating', () => {
  const viewport = { width: 1000, height: 800 };

  test('places a card below and right of the pointer', () => {
    const pos = { x: 0, y: 0 };
    placeFloating(pos, { clientX: 100, clientY: 100 }, 200, 100, viewport);
    expect(pos).toEqual({ x: 114, y: 114 });
  });

  test('flips it to the pointer side that keeps it inside the viewport', () => {
    const pos = { x: 0, y: 0 };
    placeFloating(pos, { clientX: 900, clientY: 750 }, 200, 100, viewport);
    expect(pos).toEqual({ x: 686, y: 636 });
  });

  test('never closer than 8 px to the left or top edge', () => {
    const pos = { x: 0, y: 0 };
    placeFloating(pos, { clientX: 50, clientY: 50 }, 990, 790, viewport);
    expect(pos).toEqual({ x: 8, y: 8 });
  });
});
