import { MAX_FILMSTRIP, type LaneThumb, type PageEvent } from '@piwitests/core/live-layers';

/**
 * What the lane panel shows of the layers a worker sends beside its images (`@piwitests/core/live-layers`), held in the
 * page's memory for the test the view shows and let go with it:
 *
 * - the page's events, newest first, `MAX_SHOWN_EVENTS` at most (`addLaneEvent`): a request told pending is one line
 *   whose time grows, and what a backend logged while it answered a request goes under that request when the list holds
 *   it; how many the worker left out (`dropped`) and how many older ones the list let go (`letGo`) are counted;
 * - the test's filmstrip, one image per call, by the call's place in the strip (`addLaneThumb`): an image of a call the
 *   strip holds is let go, as the worker sends the strip again to each watch that comes later.
 *
 * The page's text is run-ui's (`@piwitests/run-ui/lane-text`, `RunLaneText`), as every lane view shows it.
 */

/** The most page events the panel lists: older ones are let go, and counted. */
export const MAX_SHOWN_EVENTS = 100;
/** How many of the latest events are looked through for the request a backend's log line belongs to. */
const BACKEND_REACH = 20;
/** The most lines of a backend's log kept under one request. */
const MAX_BACKEND_LINES = 5;

type RequestEvent = Extract<PageEvent, { kind: 'request-failed' | 'request-pending' | 'api' }>;
type BackendEvent = Extract<PageEvent, { kind: 'backend' }>;

/** A line a backend logged while it answered a request. */
export interface BackendLine {
  level: BackendEvent['level'];
  text: string;
}

/** One line of the list: an event, when it happened (`at`, the worker's clock), and its request's backend lines. */
export interface ShownEvent {
  /** A key of its own, for the list. */
  key: number;
  event: Exclude<PageEvent, { kind: 'dropped' }>;
  at: number;
  backend: BackendLine[];
}

export interface LaneEvents {
  /** Newest first. */
  shown: ShownEvent[];
  /** How many events the worker said it left out (`dropped`). */
  dropped: number;
  /** How many older events the list let go, past `MAX_SHOWN_EVENTS`. */
  letGo: number;
  next: number;
}

export function emptyLaneEvents(): LaneEvents {
  return { shown: [], dropped: 0, letGo: 0, next: 1 };
}

/** `list` with its item at `index` replaced by `item`. */
function replaced<T>(list: readonly T[], index: number, item: T): T[] {
  return list.map((each, i) => (i === index ? item : each));
}

function isRequest(event: PageEvent): event is RequestEvent {
  return event.kind === 'request-failed' || event.kind === 'request-pending' || event.kind === 'api';
}

/** Whether a backend's log line is of `request`: its method and address, and its status when both say one. */
function sameRequest(request: RequestEvent, backend: BackendEvent): boolean {
  if (request.method !== backend.method || request.url !== backend.url) return false;
  const status = request.kind === 'request-pending' ? null : request.status;
  return status === null || backend.status === null || status === backend.status;
}

/** The list with `event`, which happened at `at`, in its place; the list given is left as it was. */
export function addLaneEvent(
  events: LaneEvents,
  event: PageEvent,
  at: number,
  max: number = MAX_SHOWN_EVENTS,
): LaneEvents {
  if (event.kind === 'dropped') return { ...events, dropped: events.dropped + event.count };
  let shown = events.shown;
  if (event.kind === 'request-pending') {
    const index = shown.findIndex((line) => line.event.kind === 'request-pending' && line.event.id === event.id);
    if (index >= 0) return { ...events, shown: replaced(shown, index, { ...shown[index]!, event, at }) };
  }
  if (event.kind === 'backend') {
    const index = shown
      .slice(0, BACKEND_REACH)
      .findIndex((line) => isRequest(line.event) && sameRequest(line.event, event));
    if (index >= 0) {
      const line = shown[index]!;
      if (line.backend.length >= MAX_BACKEND_LINES) return events;
      const backend = [...line.backend, { level: event.level, text: event.text }];
      return { ...events, shown: replaced(shown, index, { ...line, backend }) };
    }
  }
  let backend: BackendLine[] = [];
  if (isRequest(event)) {
    // A backend's lines told before their request go under it.
    const before = shown
      .slice(0, BACKEND_REACH)
      .filter((line) => line.event.kind === 'backend' && sameRequest(event, line.event));
    if (before.length) {
      backend = before
        .reverse()
        .slice(0, MAX_BACKEND_LINES)
        .map((line) => {
          const logged = line.event as BackendEvent;
          return { level: logged.level, text: logged.text };
        });
      shown = shown.filter((line) => !before.includes(line));
    }
  }
  const all = [{ key: events.next, event, at, backend }, ...shown];
  return {
    shown: all.slice(0, max),
    dropped: events.dropped,
    letGo: events.letGo + Math.max(0, all.length - max),
    next: events.next + 1,
  };
}

/**
 * The filmstrip with `next` in its place, ordered by the place each image holds in the strip (`index`), the latest
 * `max`; and the images let go: `next` itself when the strip holds an image of its call already, or the oldest past
 * `max`.
 */
export function addLaneThumb<T extends { thumb: LaneThumb }>(
  strip: readonly T[],
  next: T,
  max: number = MAX_FILMSTRIP,
): { strip: T[]; letGo: T[] } {
  if (strip.some((shot) => shot.thumb.call === next.thumb.call)) return { strip: [...strip], letGo: [next] };
  const all = [...strip, next].sort((a, b) => a.thumb.index - b.thumb.index || a.thumb.at - b.thumb.at);
  const cut = Math.max(0, all.length - max);
  return { strip: all.slice(cut), letGo: all.slice(0, cut) };
}
