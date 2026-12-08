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
 * The marker lines of a chart: the markers sorted by x, each joining the line before it when less than `gap` px from
 * where that line is drawn, the mean x of its markers. Two drawn lines are always at least `gap` px apart.
 */
export function groupMarkersByPosition<T>(
  positioned: ReadonlyArray<{ marker: T; x: number }>,
  gap = MARKER_GROUP_GAP_PX,
): MarkerGroup<T>[] {
  const groups: Array<{ sum: number; markers: T[]; x: number }> = [];
  for (const { marker, x } of [...positioned].sort((a, b) => a.x - b.x)) {
    const last = groups[groups.length - 1];
    if (last && x - last.x < gap) {
      last.sum += x;
      last.markers.push(marker);
      last.x = last.sum / last.markers.length;
    } else {
      groups.push({ sum: x, markers: [marker], x });
    }
  }
  return groups.map(({ markers, x }) => ({ markers, x }));
}
