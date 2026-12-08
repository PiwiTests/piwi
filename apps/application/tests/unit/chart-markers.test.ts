import { describe, test, expect } from 'vitest';
import { MARKER_GROUP_GAP_PX, groupMarkersByPosition } from '../../app/utils/chart-markers';

const at = (...xs: number[]) => xs.map((x, i) => ({ marker: `m${i}`, x }));

describe('groupMarkersByPosition', () => {
  test('draws markers far apart as one line each', () => {
    expect(groupMarkersByPosition(at(10, 40, 90))).toEqual([
      { markers: ['m0'], x: 10 },
      { markers: ['m1'], x: 40 },
      { markers: ['m2'], x: 90 },
    ]);
  });

  test('draws markers closer than the gap as one line at their mean position', () => {
    expect(groupMarkersByPosition(at(100, 104, 110))).toEqual([{ markers: ['m0', 'm1', 'm2'], x: 314 / 3 }]);
  });

  test('sorts the markers by position before grouping', () => {
    expect(groupMarkersByPosition(at(200, 5, 8))).toEqual([
      { markers: ['m1', 'm2'], x: 6.5 },
      { markers: ['m0'], x: 200 },
    ]);
  });

  test("measures the gap from a line's first marker, so a long run of markers splits", () => {
    const groups = groupMarkersByPosition(at(0, 10, 20, 30));
    expect(groups.map((group) => group.markers)).toEqual([
      ['m0', 'm1'],
      ['m2', 'm3'],
    ]);
  });

  test('keeps two markers exactly one gap apart on separate lines', () => {
    expect(groupMarkersByPosition(at(0, MARKER_GROUP_GAP_PX))).toHaveLength(2);
  });

  test('takes a custom gap and draws nothing for no markers', () => {
    expect(groupMarkersByPosition(at(0, 30), 50)).toHaveLength(1);
    expect(groupMarkersByPosition([])).toEqual([]);
  });
});
