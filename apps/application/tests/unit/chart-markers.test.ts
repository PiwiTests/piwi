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

  test('measures the gap from where the line before is drawn, so a long run of markers splits', () => {
    const groups = groupMarkersByPosition(at(0, 10, 20, 30));
    expect(groups).toEqual([
      { markers: ['m0', 'm1', 'm2'], x: 10 },
      { markers: ['m3'], x: 30 },
    ]);
  });

  test('draws two lines at least the gap apart, wherever the markers fall', () => {
    expect(groupMarkersByPosition(at(0, 15, 16))).toEqual([{ markers: ['m0', 'm1', 'm2'], x: 31 / 3 }]);
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (let round = 0; round < 50; round++) {
      const xs = Array.from({ length: 12 }, () => Math.round(random() * 300 * 10) / 10);
      const lines = groupMarkersByPosition(at(...xs)).map((group) => group.x);
      for (let i = 1; i < lines.length; i++)
        expect(lines[i]! - lines[i - 1]!).toBeGreaterThanOrEqual(MARKER_GROUP_GAP_PX);
      expect(lines.length).toBeGreaterThan(0);
    }
  });

  test('keeps two markers exactly one gap apart on separate lines', () => {
    expect(groupMarkersByPosition(at(0, MARKER_GROUP_GAP_PX))).toHaveLength(2);
  });

  test('takes a custom gap and draws nothing for no markers', () => {
    expect(groupMarkersByPosition(at(0, 30), 50)).toHaveLength(1);
    expect(groupMarkersByPosition([])).toEqual([]);
  });
});
