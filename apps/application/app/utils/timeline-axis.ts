/**
 * The Timeline's clock as its parts write it: a moment from the failure (`t-1.2s`), the axis's ticks, the step running
 * at a moment, the Calls band's spans, the stops in a window, and where a floating card goes beside the pointer. No
 * component state, so the axis, the step list and the unit tests share one set of rules.
 */
import type { TimelineItem, TimelinePause } from '#shared/failure-timeline';

/** A span of the timeline's clock, in ms from its origin. */
export interface TimelineDomain {
  start: number;
  end: number;
}

/**
 * A moment from the failure (or from another zero: a passing test's start), as the Timeline words it. The precision scales with the magnitude: tenths of a second
 * when close, then whole seconds, minutes and hours, so a far-off moment reads `t+3h`, never `t+10755.8s`.
 */
export function formatFromFailure(at: number, failureAt: number): string {
  const d = (at - failureAt) / 1000;
  const a = Math.abs(d);
  if (a < 0.05) return 't+0';
  const sign = d < 0 ? '-' : '+';
  let mag: string;
  if (a < 10) mag = `${a.toFixed(1)}s`;
  else if (a < 90) mag = `${Math.round(a)}s`;
  else if (a < 3600) mag = `${Math.round(a / 60)}m`;
  else mag = `${Math.round(a / 3600)}h`;
  return `t${sign}${mag}`;
}

/** A moment on the axis: in a window under 10 s, in seconds as precise as the window needs. */
export function formatAxisTick(at: number, failureAt: number, domain: TimelineDomain): string {
  const span = domain.end - domain.start;
  if (span >= 10_000) return formatFromFailure(at, failureAt);
  const digits = span < 1_000 ? 2 : 1;
  const text = (Math.abs(at - failureAt) / 1000).toFixed(digits);
  if (Number(text) === 0) return 't+0';
  return `t${at < failureAt ? '-' : '+'}${text}s`;
}

/** The axis's ticks: `count` moments evenly spread from the window's start to its end. */
export function axisTicks(domain: TimelineDomain, count = 5): number[] {
  return Array.from({ length: count }, (_, i) => domain.start + ((domain.end - domain.start) * i) / (count - 1));
}

/** Each tick's label, blank where it would repeat the one before (a short window rounds several to `t+0`). */
export function axisTickLabels(ticks: readonly number[], format: (at: number) => string): string[] {
  return ticks.map((tick, i) => {
    const label = format(tick);
    return i > 0 && format(ticks[i - 1]!) === label ? '' : label;
  });
}

/** The innermost step running at a moment, or null. */
export function stepAt(steps: readonly TimelineItem[], at: number): TimelineItem | null {
  let best: TimelineItem | null = null;
  for (const step of steps) {
    const d = step.duration ?? 0;
    if (step.at <= at && at <= step.at + d && (!best || d < (best.duration ?? 0))) best = step;
  }
  return best;
}

/** The innermost step running at a moment, as its label. */
export function stepLabelAt(steps: readonly TimelineItem[], at: number): string | null {
  return stepAt(steps, at)?.label ?? null;
}

/** A run of consecutive steps that share a call site: one span of the Calls band. */
export interface CallSpan {
  id: string;
  /** The method or `test.step` title, else the call site's file. */
  key: string;
  label: string;
  start: number;
  end: number;
  origin: TimelineItem['origin'];
}

function basename(file: string): string {
  const parts = file.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? file;
}

/** The runs of consecutive steps that share a call site, in order; a step with none ends the run. */
export function callSpans(steps: readonly TimelineItem[]): CallSpan[] {
  const spans: CallSpan[] = [];
  let cur: CallSpan | null = null;
  for (const step of steps) {
    const key = step.group ?? step.origin?.file ?? null;
    if (key == null) {
      cur = null;
      continue;
    }
    const end = step.at + (step.duration ?? 0);
    if (cur && cur.key === key) {
      cur.end = Math.max(cur.end, end);
    } else {
      const label = step.group ?? (step.origin ? basename(step.origin.file) : '');
      cur = { id: step.id, key, label, start: step.at, end, origin: step.origin ?? null };
      spans.push(cur);
    }
  }
  return spans;
}

/** The stops that overlap a window. */
export function pausesInWindow(pauses: readonly TimelinePause[], domain: TimelineDomain): TimelinePause[] {
  return pauses.filter((p) => p.at + p.duration >= domain.start && p.at <= domain.end);
}

/**
 * Place a floating card beside the pointer (`pos` is written), flipped to the pointer's other side where it would
 * leave the viewport, and never closer than 8 px to the viewport's left or top edge.
 */
export function placeFloating(
  pos: { x: number; y: number },
  pointer: { clientX: number; clientY: number },
  width: number,
  height: number,
  viewport: { width: number; height: number } = { width: window.innerWidth, height: window.innerHeight },
): void {
  const margin = 8;
  let x = pointer.clientX + 14;
  if (x + width > viewport.width - margin) x = pointer.clientX - 14 - width;
  let y = pointer.clientY + 14;
  if (y + height > viewport.height - margin) y = pointer.clientY - 14 - height;
  pos.x = Math.max(margin, x);
  pos.y = Math.max(margin, y);
}
