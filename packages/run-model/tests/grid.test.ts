import { describe, expect, test } from 'vitest';
import {
  MAX_LANE_FPS,
  MAX_LANE_QUALITY,
  MAX_VIEW_HEIGHT,
  MAX_VIEW_WIDTH,
  MIN_LANE_QUALITY,
  MIN_LANE_SIDE,
  TILE_LANE_FPS,
} from '@piwitests/core/run-view';
import {
  DEFAULT_RUNS_WINDOW_SETTINGS,
  LANE_QUALITIES,
  TILE_SIZE_STEP,
  gridColumns,
  readRunsWindowSettings,
  samePace,
  viewPace,
} from '../src/grid';

describe('the grid’s columns', () => {
  test('shows one tile, or none, in one column', () => {
    expect(gridColumns(0, 1200, 800)).toBe(1);
    expect(gridColumns(1, 1200, 800)).toBe(1);
    expect(gridColumns(4, 0, 800)).toBe(1);
  });

  test('takes the columns that show the tiles largest in the area', () => {
    // Four tiles in a wide area: two by two is larger than four in a row.
    expect(gridColumns(4, 1600, 900)).toBe(2);
    // Four tiles in a very wide, low area: one row.
    expect(gridColumns(4, 4000, 500)).toBe(4);
    // Four tiles in a tall, narrow area: one column.
    expect(gridColumns(4, 400, 2000)).toBe(1);
    // Six tiles in a wide area: three by two.
    expect(gridColumns(6, 1800, 800)).toBe(3);
  });

  test('counts each tile’s bar and the gaps between tiles', () => {
    // Without a bar, two columns show three tiles largest here.
    expect(gridColumns(3, 1200, 640)).toBe(2);
    // A tall bar takes height from each row: one row of three shows them larger.
    expect(gridColumns(3, 1200, 640, { bar: 200 })).toBe(3);
    // The gap between two rows makes one row of two larger than one column.
    expect(gridColumns(2, 1000, 600)).toBe(1);
    expect(gridColumns(2, 1000, 600, { gap: 100 })).toBe(2);
  });
});

describe('a view’s pace', () => {
  test('asks its image’s size in device pixels, rounded up to the step', () => {
    expect(viewPace(300, 170, 2, TILE_LANE_FPS)).toEqual({ fps: TILE_LANE_FPS, width: 640, height: 384 });
    expect(viewPace(320, 180, 1, 5)).toEqual({ fps: 5, width: 5 * TILE_SIZE_STEP, height: 3 * TILE_SIZE_STEP });
    expect(viewPace(256, 128, 1, 5)).toEqual({ fps: 5, width: 256, height: 128 });
  });

  test('asks the same as a tile resized by a few pixels', () => {
    expect(samePace(viewPace(300, 170, 2, 5), viewPace(310, 175, 2, 5))).toBe(true);
    expect(samePace(viewPace(300, 170, 2, 5), viewPace(330, 170, 2, 5))).toBe(false);
    expect(samePace(viewPace(300, 170, 2, 5), viewPace(300, 170, 2, 15))).toBe(false);
    expect(samePace(viewPace(300, 170, 2, 5), { ...viewPace(300, 170, 2, 5), quality: 75 })).toBe(false);
    expect(samePace(null, null)).toBe(true);
  });

  test('holds the size and the frames a second to what a lane takes', () => {
    expect(viewPace(0, 0, 2, 5)).toEqual({ fps: 5, width: MIN_LANE_SIDE, height: MIN_LANE_SIDE });
    expect(viewPace(4000, 3000, 2, 60)).toEqual({ fps: MAX_LANE_FPS, width: MAX_VIEW_WIDTH, height: MAX_VIEW_HEIGHT });
    expect(viewPace(200, 100, Number.NaN, 0)).toEqual({ fps: 1, width: 256, height: 128 });
    expect(viewPace(Number.NaN, 100, 1, Number.NaN).fps).toBe(TILE_LANE_FPS);
  });
});

describe('the window’s settings', () => {
  test('are the defaults until the person sets them', () => {
    expect(readRunsWindowSettings(undefined)).toEqual(DEFAULT_RUNS_WINDOW_SETTINGS);
    expect(readRunsWindowSettings('garbage')).toEqual(DEFAULT_RUNS_WINDOW_SETTINGS);
    expect(DEFAULT_RUNS_WINDOW_SETTINGS).toEqual({ tileFps: 5, focusedFps: 15, quality: 'standard', openOnRun: true });
  });

  test('keeps each field the person set, and the default in place of one a lane cannot take', () => {
    expect(readRunsWindowSettings({ tileFps: 2, focusedFps: 10, quality: 'sharp', openOnRun: false })).toEqual({
      tileFps: 2,
      focusedFps: 10,
      quality: 'sharp',
      openOnRun: false,
    });
    expect(readRunsWindowSettings({ tileFps: 0, focusedFps: 16.5, quality: 'toString', openOnRun: 'no' })).toEqual(
      DEFAULT_RUNS_WINDOW_SETTINGS,
    );
    for (const quality of Object.values(LANE_QUALITIES)) {
      expect(quality).toBeGreaterThanOrEqual(MIN_LANE_QUALITY);
      expect(quality).toBeLessThanOrEqual(MAX_LANE_QUALITY);
    }
  });
});
