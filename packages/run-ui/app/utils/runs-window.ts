/**
 * The Runs window's pure half (`@piwitests/run-ui/runs-window`): which run it shows, how its timeline marks and names
 * an attempt, the labels of the timeline's axis, the settings the window keeps in the local storage of the app's
 * origin, which every window of the app reads, the size a page window opens at, and what a worker costs.
 */
import type { LanePage } from '@piwitests/core/run-channel';
import type { HubAttempt, HubLaneCost, HubSession, HubWorker } from '@piwitests/core/run-hub';
import {
  DEFAULT_RUNS_WINDOW_SETTINGS,
  readRunsWindowSettings,
  type RunsWindowSettings,
} from '@piwitests/run-model/grid';
import { ENGLISH_RUN_UI_WORDS, type RunUiPlainKey, type RunUiWords } from './run-ui-words';
import type { StatusPaletteKey } from './status-palette';

/**
 * What a lane's worker and its browsers cost, in the window's words: `45% CPU · 312 MB` (a share of one core, which
 * passes 100 past one core), `1.2 GB` from a gigabyte, its CPU alone before its memory was read.
 */
export function desktopLaneCost(
  cost: Pick<HubLaneCost, 'cpu' | 'memoryBytes'>,
  words: RunUiWords = ENGLISH_RUN_UI_WORDS,
): string {
  const cpu = words.number(Math.round(cost.cpu * 100));
  if (cost.memoryBytes === null) return words.t('runui_tileCostCpu', { cpu });
  const megabytes = cost.memoryBytes / (1024 * 1024);
  const memory =
    megabytes >= 1024
      ? words.t('runui_gigabytes', {
          amount: new Intl.NumberFormat(words.language, { maximumFractionDigits: 1 }).format(megabytes / 1024),
        })
      : words.t('runui_megabytes', { amount: words.number(Math.round(megabytes)) });
  return words.t('runui_tileCost', { cpu, memory });
}

/**
 * The run the window shows: the one the person chose while the hub has it, else the newest live run (`started`), else
 * the one it showed last (`last`), which ended meanwhile; null for none.
 */
export function desktopShownRun(
  sessions: readonly Pick<HubSession, 'ref' | 'ended' | 'started'>[],
  chosen: string | null,
  last: string | null,
): string | null {
  if (chosen && sessions.some((session) => session.ref === chosen)) return chosen;
  let newest: Pick<HubSession, 'ref' | 'started'> | null = null;
  for (const session of sessions) {
    if (session.ended) continue;
    if (!newest || (session.started ?? 0) > (newest.started ?? 0)) newest = session;
  }
  return newest?.ref ?? last;
}

/** How long `ms` is, in the window's words: `1.4 s` under ten seconds, `12 s`, `2 min 5 s`. */
export function desktopDuration(ms: number, words: RunUiWords = ENGLISH_RUN_UI_WORDS): string {
  const total = Number.isFinite(ms) ? Math.max(0, ms) / 1000 : 0;
  if (total < 60) {
    const digits = total < 10 ? 1 : 0;
    const seconds = new Intl.NumberFormat(words.language, { maximumFractionDigits: digits }).format(total);
    return words.t('runui_durationSeconds', { seconds });
  }
  const whole = Math.floor(total);
  return words.t('runui_durationMinutes', { minutes: Math.floor(whole / 60), seconds: whole % 60 });
}

/**
 * An attempt's mark on the timeline: its outcome's palette entry and words; `running` while it runs, and a pass on a
 * retry `flaky` unless a person assisted its test.
 */
export function desktopAttemptMark(attempt: Pick<HubAttempt, 'ended' | 'status' | 'retry' | 'assisted'>): {
  palette: StatusPaletteKey;
  label: RunUiPlainKey;
} {
  if (attempt.ended === null) return { palette: 'running', label: 'runui_timelineRunning' };
  switch (attempt.status) {
    case 'passed':
      return attempt.retry > 0 && !attempt.assisted
        ? { palette: 'flaky', label: 'runui_resultFlaky' }
        : { palette: 'passed', label: 'runui_resultPassed' };
    case 'failed':
    case 'timedOut':
      return { palette: 'failed', label: 'runui_resultFailed' };
    case 'interrupted':
      return { palette: 'interrupted', label: 'runui_resultInterrupted' };
    default:
      return { palette: 'skipped', label: 'runui_resultSkipped' };
  }
}

/**
 * What a bar of the timeline says of its attempt at `now`: its test, its project, its retry, how it came out and how
 * long it ran, or runs.
 */
export function desktopAttemptTitle(
  attempt: HubAttempt,
  now: number,
  words: RunUiWords = ENGLISH_RUN_UI_WORDS,
): string {
  return [
    attempt.title,
    attempt.project,
    attempt.retry > 0 ? words.t('runui_timelineRetry', { retry: attempt.retry }) : '',
    words.t(desktopAttemptMark(attempt).label),
    desktopDuration((attempt.ended ?? now) - attempt.began, words),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** A tick's label on the timeline's axis, the time since the run began: `0:30`, `12:00`, `1:05:00`. */
export function desktopTimelineTick(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.round(seconds)) : 0;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const two = (n: number) => String(n).padStart(2, '0');
  return hours ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`;
}

/** Where the window keeps its settings, in the local storage of the app's origin. */
export const RUNS_WINDOW_SETTINGS_KEY = 'piwi-runs-window';

/** The window's settings as stored (`raw`, JSON), each field checked; the defaults for none, or for what is not JSON. */
export function readStoredRunsWindowSettings(raw: string | null): RunsWindowSettings {
  if (raw === null) return { ...DEFAULT_RUNS_WINDOW_SETTINGS };
  try {
    return readRunsWindowSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_RUNS_WINDOW_SETTINGS };
  }
}

/**
 * A page window asked of the host: a page of a running test in a window of its own, at `width` × `height` CSS pixels
 * (its viewport and the window's bar over it). `page` names one of the lane's pages (`HubWorker.pages`), or none for
 * the page its test shows.
 */
export interface DesktopPageWindowAsk {
  ref: string;
  lane: number;
  page: string | null;
  width: number;
  height: number;
}

/** The height of a page window's bar over its page, in CSS pixels, as `DesktopRunPageWindow` draws it. */
export const PAGE_WINDOW_BAR_PX = 41;

/** The viewport a page window opens at when the worker's reporter names none: Playwright's default. */
const DEFAULT_PAGE_VIEWPORT = { width: 1280, height: 720 };

/**
 * The page window of a worker's `page` (one of its pages, or none for the page its test shows) at the page's real size:
 * its viewport as the worker's reporter lists it, else Playwright's default, and the window's bar over it.
 */
export function desktopPageWindowAsk(
  ref: string,
  worker: Pick<HubWorker, 'parallelIndex' | 'pages'>,
  page: string | null,
): DesktopPageWindowAsk {
  const listed: Pick<LanePage, 'width' | 'height'> | undefined = worker.pages?.find((each) =>
    page ? each.page === page : each.shown,
  );
  const width = listed?.width && listed.height ? listed.width : DEFAULT_PAGE_VIEWPORT.width;
  const height = listed?.width && listed.height ? listed.height : DEFAULT_PAGE_VIEWPORT.height;
  return { ref, lane: worker.parallelIndex, page, width, height: height + PAGE_WINDOW_BAR_PX };
}

/**
 * How a page shows in a page window's room of `room` CSS pixels: at its real size, or smaller to fit, never larger; its
 * size there and the share of its real size (1 at its real size). Null without a viewport or a room.
 */
export function desktopPageFit(
  viewport: { width: number; height: number } | null,
  room: { width: number; height: number },
): { width: number; height: number; scale: number } | null {
  if (!viewport || viewport.width <= 0 || viewport.height <= 0 || room.width <= 0 || room.height <= 0) return null;
  const scale = Math.min(1, room.width / viewport.width, room.height / viewport.height);
  return { width: Math.floor(viewport.width * scale), height: Math.floor(viewport.height * scale), scale };
}
