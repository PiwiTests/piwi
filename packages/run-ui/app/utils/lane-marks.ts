import type { LiveCallLog } from '@piwitests/core/live-view';

/** A box of the page, in CSS pixels of its viewport. */
export interface LaneMarkBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * What every lane view draws over the image of the page its call log is measured on (`RunLaneMarks`), in CSS pixels of
 * the page's viewport: the part of the waiting call's first element inside the viewport, and where an input action
 * acts, while it is inside it, with the radius of its dot.
 */
export interface LaneMarks {
  viewport: { width: number; height: number };
  box: LaneMarkBox | null;
  point: { x: number; y: number } | null;
  radius: number;
}

/**
 * The marks of `log` over its page: the element's box while the call runs, cut to the viewport, and the point it acts
 * at; null for a log that names no viewport.
 */
export function laneMarks(log: LiveCallLog | null | undefined): LaneMarks | null {
  if (!log?.viewport) return null;
  const { width, height } = log.viewport;
  const target = log.status === 'running' ? (log.target?.box ?? null) : null;
  let box: LaneMarkBox | null = null;
  if (target) {
    const x = Math.max(0, target.x);
    const y = Math.max(0, target.y);
    const right = Math.min(width, target.x + target.width);
    const bottom = Math.min(height, target.y + target.height);
    if (right > x && bottom > y) box = { x, y, width: right - x, height: bottom - y };
  }
  const at = log.point;
  const point = at && at.x >= 0 && at.x <= width && at.y >= 0 && at.y <= height ? at : null;
  return { viewport: log.viewport, box, point, radius: Math.max(6, width / 120) };
}
