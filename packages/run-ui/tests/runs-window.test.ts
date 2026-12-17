import { describe, expect, test } from 'vitest';
import type { HubAttempt } from '@piwitests/core/run-hub';
import { DEFAULT_RUNS_WINDOW_SETTINGS } from '@piwitests/run-model/grid';
import { englishRunSpeaker } from '@piwitests/run-model/words';
import french from '../locales/fr.json';
import { runUiWords } from '../app/utils/run-ui-words';
import {
  desktopAttemptMark,
  desktopAttemptTitle,
  desktopDuration,
  desktopLaneCost,
  desktopPageFit,
  desktopPageWindowAsk,
  desktopShownRun,
  desktopTimelineTick,
  readStoredRunsWindowSettings,
} from '../app/utils/runs-window';

const frenchWords = runUiWords(() => ({ language: 'fr', catalog: french, run: englishRunSpeaker }));

const ATTEMPT: HubAttempt = {
  n: 0,
  lane: 0,
  test: 't1',
  retry: 0,
  title: 'checkout › pays',
  project: 'chromium',
  began: 10_000,
  ended: null,
  status: null,
  ok: null,
  pausedMs: 0,
};

describe('desktopShownRun', () => {
  const runs = [
    { ref: 'a', ended: false, started: 100 },
    { ref: 'b', ended: false, started: 300 },
    { ref: 'c', ended: true, started: 500 },
  ];

  test('shows the run chosen while the hub has it, ended or not', () => {
    expect(desktopShownRun(runs, 'a', null)).toBe('a');
    expect(desktopShownRun(runs, 'c', null)).toBe('c');
  });

  test('else the newest live run, else the one shown last, else none', () => {
    expect(desktopShownRun(runs, 'gone', null)).toBe('b');
    expect(desktopShownRun([runs[2]!], null, 'old')).toBe('old');
    expect(desktopShownRun([], null, null)).toBeNull();
  });

  test('takes a run with no start as the oldest', () => {
    expect(
      desktopShownRun(
        [
          { ref: 'x', ended: false },
          { ref: 'y', ended: false, started: 1 },
        ],
        null,
        null,
      ),
    ).toBe('y');
  });
});

describe('desktopLaneCost', () => {
  test('says the CPU as a share of one core, and the memory in megabytes, then gigabytes', () => {
    const MB = 1024 * 1024;
    expect(desktopLaneCost({ cpu: 0.456, memoryBytes: 312 * MB })).toBe('46% CPU · 312 MB');
    expect(desktopLaneCost({ cpu: 1.5, memoryBytes: 1229 * MB })).toBe('150% CPU · 1.2 GB');
    expect(desktopLaneCost({ cpu: 0.2, memoryBytes: null })).toBe('20% CPU');
  });

  test('writes the numbers and units as the language does', () => {
    expect(desktopLaneCost({ cpu: 0.45, memoryBytes: 1229 * 1024 * 1024 }, frenchWords)).toBe(
      '45\u00a0% CPU · 1,2\u00a0Go',
    );
  });
});

describe('desktopDuration', () => {
  test('says seconds with a decimal under ten, whole seconds under a minute, then minutes and seconds', () => {
    expect(desktopDuration(1400)).toBe('1.4 s');
    expect(desktopDuration(12_345)).toBe('12 s');
    expect(desktopDuration(125_900)).toBe('2 min 5 s');
  });

  test('says nothing less than zero, and zero for what is not a number', () => {
    expect(desktopDuration(-5)).toBe('0 s');
    expect(desktopDuration(Number.NaN)).toBe('0 s');
  });

  test('writes the number as the language does', () => {
    expect(desktopDuration(1400, frenchWords)).toBe('1,4 s');
  });
});

describe('desktopAttemptMark', () => {
  test('marks an attempt by how it came out, a pass after a retry as flaky', () => {
    expect(desktopAttemptMark(ATTEMPT)).toEqual({ palette: 'running', label: 'runui_timelineRunning' });
    const ended = { ...ATTEMPT, ended: 12_000 };
    expect(desktopAttemptMark({ ...ended, status: 'passed' }).palette).toBe('passed');
    expect(desktopAttemptMark({ ...ended, status: 'passed', retry: 1 }).palette).toBe('flaky');
    expect(desktopAttemptMark({ ...ended, status: 'passed', retry: 1, assisted: true }).palette).toBe('passed');
    expect(desktopAttemptMark({ ...ended, status: 'failed' }).palette).toBe('failed');
    expect(desktopAttemptMark({ ...ended, status: 'timedOut' }).palette).toBe('failed');
    expect(desktopAttemptMark({ ...ended, status: 'interrupted' }).palette).toBe('interrupted');
    expect(desktopAttemptMark({ ...ended, status: 'skipped' }).palette).toBe('skipped');
  });
});

describe('desktopAttemptTitle', () => {
  test('names its test, project, retry, outcome and how long it ran', () => {
    const ended = { ...ATTEMPT, retry: 2, ended: 13_500, status: 'failed', ok: false };
    expect(desktopAttemptTitle(ended, 99_000)).toBe('checkout › pays · chromium · retry 2 · Failed · 3.5 s');
  });

  test('counts a running attempt up to now, and leaves out a project it has none of', () => {
    expect(desktopAttemptTitle({ ...ATTEMPT, project: '' }, 12_000)).toBe('checkout › pays · Running · 2 s');
  });
});

describe('desktopTimelineTick', () => {
  test('writes the time since the run began as minutes and seconds, with hours past one', () => {
    expect(desktopTimelineTick(0)).toBe('0:00');
    expect(desktopTimelineTick(30)).toBe('0:30');
    expect(desktopTimelineTick(720)).toBe('12:00');
    expect(desktopTimelineTick(3900)).toBe('1:05:00');
    expect(desktopTimelineTick(Number.NaN)).toBe('0:00');
  });
});

describe('readStoredRunsWindowSettings', () => {
  test('reads what was stored, and the defaults for nothing or what is not JSON', () => {
    expect(readStoredRunsWindowSettings('{"tileFps":3,"focusedFps":10,"quality":"light","openOnRun":false}')).toEqual({
      tileFps: 3,
      focusedFps: 10,
      quality: 'light',
      openOnRun: false,
    });
    // Settings that name no image quality: the standard one.
    expect(readStoredRunsWindowSettings('{"tileFps":3,"focusedFps":10,"openOnRun":false}')).toMatchObject({
      quality: 'standard',
    });
    expect(readStoredRunsWindowSettings(null)).toEqual(DEFAULT_RUNS_WINDOW_SETTINGS);
    expect(readStoredRunsWindowSettings('{nope')).toEqual(DEFAULT_RUNS_WINDOW_SETTINGS);
  });
});

describe('desktopPageWindowAsk', () => {
  const pages = [
    { page: 'p1', url: 'http://localhost:3000/', width: 1280, height: 720, shown: false },
    { page: 'p2', url: 'https://pay.example.com/', width: 500, height: 400, shown: true },
    { page: 'p3', url: 'about:blank', width: null, height: null, shown: false },
  ];

  test('asks for the viewport of the page named, or the page the test shows, with the bar over it', () => {
    expect(desktopPageWindowAsk('desktop-41', { parallelIndex: 1, pages }, 'p1')).toEqual({
      ref: 'desktop-41',
      lane: 1,
      page: 'p1',
      width: 1280,
      height: 761,
    });
    expect(desktopPageWindowAsk('desktop-41', { parallelIndex: 1, pages }, null)).toMatchObject({
      page: null,
      width: 500,
      height: 441,
    });
  });

  test('asks for Playwright’s default viewport for a page with no size and a reporter that lists no pages', () => {
    expect(desktopPageWindowAsk('desktop-41', { parallelIndex: 0, pages }, 'p3')).toMatchObject({
      width: 1280,
      height: 761,
    });
    expect(desktopPageWindowAsk('desktop-41', { parallelIndex: 0 }, null)).toMatchObject({ width: 1280, height: 761 });
  });
});

describe('desktopPageFit', () => {
  test('shows a page at its real size in a room large enough, never larger', () => {
    expect(desktopPageFit({ width: 500, height: 400 }, { width: 1280, height: 720 })).toEqual({
      width: 500,
      height: 400,
      scale: 1,
    });
  });

  test('shows a page smaller to fit the room, by its narrower side', () => {
    expect(desktopPageFit({ width: 1280, height: 720 }, { width: 640, height: 720 })).toEqual({
      width: 640,
      height: 360,
      scale: 0.5,
    });
    expect(desktopPageFit({ width: 1280, height: 720 }, { width: 1280, height: 360 })).toEqual({
      width: 640,
      height: 360,
      scale: 0.5,
    });
  });

  test('answers nothing without a viewport or a room', () => {
    expect(desktopPageFit(null, { width: 1280, height: 720 })).toBeNull();
    expect(desktopPageFit({ width: 1280, height: 720 }, { width: 0, height: 0 })).toBeNull();
  });
});
