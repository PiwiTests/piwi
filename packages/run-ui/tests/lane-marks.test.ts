import type { LiveCallLog } from '@piwitests/core/live-view';
import { describe, expect, test } from 'vitest';
import { laneMarks } from '../app/utils/lane-marks';

/** The marks every lane view draws over the image of a call's page: its element's box and the point it acts at. */

function log(over: Partial<LiveCallLog> = {}): LiveCallLog {
  return {
    id: 'call@1',
    call: { title: "click getByRole('button', { name: 'Pay' })", file: 'checkout.spec.ts', line: 12 },
    status: 'running',
    lines: [],
    point: { x: 640, y: 400 },
    target: { count: 1, box: { x: 600, y: 380, width: 80, height: 40 }, enabled: true },
    viewport: { width: 1280, height: 800 },
    ms: 1200,
    error: null,
    ...over,
  } as LiveCallLog;
}

describe('laneMarks', () => {
  test('marks the running call’s element and point, the dot sized to the viewport', () => {
    expect(laneMarks(log())).toEqual({
      viewport: { width: 1280, height: 800 },
      box: { x: 600, y: 380, width: 80, height: 40 },
      point: { x: 640, y: 400 },
      radius: 1280 / 120,
    });
    expect(laneMarks(log({ viewport: { width: 360, height: 640 } }))?.radius).toBe(6);
  });

  test('cuts the box to the viewport and drops one outside it', () => {
    expect(
      laneMarks(log({ target: { count: 1, box: { x: -20, y: 780, width: 60, height: 40 }, enabled: true } }))?.box,
    ).toEqual({ x: 0, y: 780, width: 40, height: 20 });
    expect(
      laneMarks(log({ target: { count: 1, box: { x: 1300, y: 10, width: 60, height: 40 }, enabled: true } }))?.box,
    ).toBeNull();
  });

  test('keeps the point of an ended call but not its box', () => {
    const marks = laneMarks(log({ status: 'passed' }));
    expect(marks?.box).toBeNull();
    expect(marks?.point).toEqual({ x: 640, y: 400 });
  });

  test('drops a point outside the viewport, and draws nothing without a viewport', () => {
    expect(laneMarks(log({ point: { x: 1400, y: 10 } }))?.point).toBeNull();
    expect(laneMarks(log({ viewport: null }))).toBeNull();
    expect(laneMarks(null)).toBeNull();
  });
});
