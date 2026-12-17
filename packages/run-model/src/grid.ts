/**
 * The Runs window's grid: how many columns show a run's lanes largest, the pace a tile asks of its lane from the size it
 * is shown at, and the window's settings, as the person left them.
 */
import {
  MAX_LANE_FPS,
  MAX_VIEW_HEIGHT,
  MAX_VIEW_WIDTH,
  MIN_LANE_SIDE,
  TILE_LANE_FPS,
  type LanePace,
} from '@piwitests/core/run-view';

/** The aspect a tile lays its page out at, width over height: Playwright's default viewport, 1280 by 720. */
export const TILE_ASPECT = 1280 / 720;

/** The step a tile's asked size moves by, in device pixels: a tile resized by a few pixels asks the size it asked. */
export const TILE_SIZE_STEP = 64;

/** What a grid takes besides its tiles' images, in CSS pixels: the bar over each image, and the gap between tiles. */
export interface GridSpacing {
  /** The height of each tile's bar, over its image. */
  bar?: number;
  /** The gap between two tiles, each way. */
  gap?: number;
}

/**
 * The columns that show `count` tiles largest in an area `width` by `height` (CSS pixels), each tile's image at
 * `TILE_ASPECT` under its bar: fewer columns when two show them as large; 1 for one tile, none, or no area.
 */
export function gridColumns(count: number, width: number, height: number, spacing: GridSpacing = {}): number {
  const { bar = 0, gap = 0 } = spacing;
  if (count <= 1 || width <= 0 || height <= 0) return 1;
  let best = 1;
  let largest = 0;
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const tileWidth = (width - gap * (columns - 1)) / columns;
    const imageHeight = (height - gap * (rows - 1)) / rows - bar;
    if (tileWidth <= 0 || imageHeight <= 0) continue;
    const imageWidth = Math.min(tileWidth, imageHeight * TILE_ASPECT);
    if (imageWidth > largest) {
      best = columns;
      largest = imageWidth;
    }
  }
  return best;
}

/** `fps` as a lane takes it: a whole number from 1 to `MAX_LANE_FPS`. */
function laneFps(fps: number): number {
  return Number.isFinite(fps) ? Math.min(MAX_LANE_FPS, Math.max(1, Math.round(fps))) : TILE_LANE_FPS;
}

/**
 * The pace a view asks of its lane: `fps` (1 to `MAX_LANE_FPS`), and the size of its image, `width` by `height` CSS
 * pixels times the screen's `pixelRatio`, rounded up to `TILE_SIZE_STEP` and held from `MIN_LANE_SIDE` to
 * `MAX_VIEW_WIDTH` by `MAX_VIEW_HEIGHT`.
 */
export function viewPace(width: number, height: number, pixelRatio: number, fps: number): LanePace {
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  const side = (css: number, max: number): number => {
    const device = Number.isFinite(css) && css > 0 ? css * ratio : 0;
    const stepped = Math.ceil(device / TILE_SIZE_STEP) * TILE_SIZE_STEP;
    return Math.min(max, Math.max(MIN_LANE_SIDE, stepped));
  };
  return { fps: laneFps(fps), width: side(width, MAX_VIEW_WIDTH), height: side(height, MAX_VIEW_HEIGHT) };
}

/** Whether two paces ask the same of a lane. */
export function samePace(a: LanePace | null, b: LanePace | null): boolean {
  return a?.fps === b?.fps && a?.width === b?.width && a?.height === b?.height && a?.quality === b?.quality;
}

/**
 * The JPEG quality each of the Runs window's image qualities asks of a moving page's frames (`LanePace.quality`): a
 * sharper image is larger, so it takes more of the machine. A page that stands still is sent sharper still, whatever
 * the choice.
 */
export const LANE_QUALITIES = { light: 50, standard: 75, sharp: 85 } as const;
/** One of the Runs window's image qualities. */
export type LaneQuality = keyof typeof LANE_QUALITIES;

/** What the person sets in the Runs window, kept by the window between runs. */
export interface RunsWindowSettings {
  /** The frames a second each tile asks of its lane. */
  tileFps: number;
  /** The frames a second the lane shown large asks. */
  focusedFps: number;
  /** The quality of a moving page's frames each lane of the app's windows asks (`LANE_QUALITIES`). */
  quality: LaneQuality;
  /** The window opens as each run the app starts begins, for a host that opens it so. */
  openOnRun: boolean;
}

/**
 * The settings of a window the person set nothing in: 5 frames a second a tile, 15 for the lane shown large, at the
 * standard quality.
 */
export const DEFAULT_RUNS_WINDOW_SETTINGS: Readonly<RunsWindowSettings> = {
  tileFps: TILE_LANE_FPS,
  focusedFps: MAX_LANE_FPS,
  quality: 'standard',
  openOnRun: true,
};

/** The window's settings as kept (`value`, read from storage), each field checked and its default in place of one not. */
export function readRunsWindowSettings(value: unknown): RunsWindowSettings {
  const kept = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const fps = (field: unknown, fallback: number): number =>
    typeof field === 'number' && Number.isInteger(field) && field >= 1 && field <= MAX_LANE_FPS ? field : fallback;
  return {
    tileFps: fps(kept.tileFps, DEFAULT_RUNS_WINDOW_SETTINGS.tileFps),
    focusedFps: fps(kept.focusedFps, DEFAULT_RUNS_WINDOW_SETTINGS.focusedFps),
    quality:
      typeof kept.quality === 'string' && Object.keys(LANE_QUALITIES).includes(kept.quality)
        ? (kept.quality as LaneQuality)
        : DEFAULT_RUNS_WINDOW_SETTINGS.quality,
    openOnRun: typeof kept.openOnRun === 'boolean' ? kept.openOnRun : DEFAULT_RUNS_WINDOW_SETTINGS.openOnRun,
  };
}
