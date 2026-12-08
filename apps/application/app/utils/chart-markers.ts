/**
 * How the trend charts draw timeline markers: the markers whose lines would fall too close to tell apart become one
 * line, with one flag, which lists them all.
 */

/** The smallest distance in px between two marker lines a chart draws apart. */
export const MARKER_GROUP_GAP_PX = 16;

/** One drawn marker line: its markers, in chart order, and its x position. */
export interface MarkerGroup<T> {
  markers: T[];
  x: number;
}

/**
 * The marker lines of a chart: the markers sorted by x, each line holding the markers less than `gap` px from its
 * first one, drawn at their mean x.
 */
export function groupMarkersByPosition<T>(
  positioned: ReadonlyArray<{ marker: T; x: number }>,
  gap = MARKER_GROUP_GAP_PX,
): MarkerGroup<T>[] {
  const groups: Array<{ first: number; xs: number[]; markers: T[] }> = [];
  for (const { marker, x } of [...positioned].sort((a, b) => a.x - b.x)) {
    const last = groups[groups.length - 1];
    if (last && x - last.first < gap) {
      last.xs.push(x);
      last.markers.push(marker);
    } else {
      groups.push({ first: x, xs: [x], markers: [marker] });
    }
  }
  return groups.map((group) => ({
    markers: group.markers,
    x: group.xs.reduce((sum, x) => sum + x, 0) / group.xs.length,
  }));
}
