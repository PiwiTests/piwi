import { describe, expect, test } from 'vitest';
import type { HubAttempt } from '@piwitests/core/run-hub';
import { MIN_TIMELINE_SPAN_MS, takeAttempt, timelineOf } from '../src/timeline';

const START = 1_797_000_000_000;

function attempt(n: number, lane: number, began: number, ended: number | null, status = 'passed'): HubAttempt {
  return {
    n,
    lane,
    test: `t${n}`,
    retry: 0,
    title: `cart › test ${n}`,
    project: 'chromium',
    began: START + began,
    ended: ended === null ? null : START + ended,
    status: ended === null ? null : status,
    ok: ended === null ? null : status === 'passed',
    pausedMs: 0,
  };
}

describe('a run’s attempts', () => {
  test('keeps each attempt by its number, the one that ended in place of the one that ran', () => {
    let kept = takeAttempt(undefined, START, attempt(0, 0, 0, null));
    kept = takeAttempt(kept, START, attempt(1, 1, 100, null));
    kept = takeAttempt(kept, START, attempt(0, 0, 0, 4000, 'failed'));
    expect(kept.attempts.map((a) => [a.n, a.status])).toEqual([
      [0, 'failed'],
      [1, null],
    ]);
    // One that comes out of order goes in its place.
    kept = takeAttempt(kept, START, attempt(3, 0, 5000, null));
    kept = takeAttempt(kept, START, attempt(2, 1, 4500, null));
    expect(kept.attempts.map((a) => a.n)).toEqual([0, 1, 2, 3]);
  });

  test('starts again for a rerun under the same ref, and keeps the latest ones', () => {
    const first = takeAttempt(undefined, START, attempt(0, 0, 0, 1000));
    const rerun = takeAttempt(first, START + 60_000, attempt(0, 0, 60_000, null));
    expect(rerun).toEqual({ started: START + 60_000, attempts: [attempt(0, 0, 60_000, null)] });
    let kept = rerun;
    for (let n = 1; n < 6; n++) kept = takeAttempt(kept, START + 60_000, attempt(n, 0, 60_000 + n, null), 4);
    expect(kept.attempts.map((a) => a.n)).toEqual([2, 3, 4, 5]);
  });
});

describe('the timeline', () => {
  test('lays each lane’s attempts out along the run, a running one up to now', () => {
    const kept = {
      started: START,
      attempts: [attempt(0, 0, 0, 10_000, 'failed'), attempt(1, 1, 5_000, null), attempt(2, 0, 10_000, 15_000)],
    };
    const timeline = timelineOf(kept, START + 20_000);
    expect(timeline.span).toBe(20_000);
    expect(timeline.rows.map((row) => [row.lane, row.bars.map((bar) => [bar.attempt.n, bar.left, bar.width])])).toEqual(
      [
        [
          0,
          [
            [0, 0, 0.5],
            [2, 0.5, 0.25],
          ],
        ],
        [1, [[1, 0.25, 0.75]]],
      ],
    );
    expect(timeline.ticks).toEqual([0, 5, 10, 15, 20].map((seconds) => ({ seconds, left: seconds / 20 })));
  });

  test('ends at the last attempt once none runs, and shows a run’s first seconds on the least span', () => {
    const ended = timelineOf({ started: START, attempts: [attempt(0, 0, 0, 80_000)] }, START + 500_000);
    expect(ended.span).toBe(80_000);
    expect(ended.ticks.map((tick) => tick.seconds)).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
    const early = timelineOf({ started: START, attempts: [attempt(0, 0, 0, null)] }, START + 2_000);
    expect(early.span).toBe(MIN_TIMELINE_SPAN_MS);
    expect(early.rows[0]!.bars[0]).toMatchObject({ left: 0, width: 0.2 });
    expect(timelineOf({ started: START, attempts: [] }, START + 1000)).toEqual({
      span: MIN_TIMELINE_SPAN_MS,
      rows: [],
      ticks: [0, 5, 10].map((seconds) => ({ seconds, left: seconds / 10 })),
    });
  });
});
