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
    expect(readStoredRunsWindowSettings('{"tileFps":3,"focusedFps":10,"openOnRun":false}')).toEqual({
      tileFps: 3,
      focusedFps: 10,
      openOnRun: false,
    });
    expect(readStoredRunsWindowSettings(null)).toEqual(DEFAULT_RUNS_WINDOW_SETTINGS);
    expect(readStoredRunsWindowSettings('{nope')).toEqual(DEFAULT_RUNS_WINDOW_SETTINGS);
  });
});
