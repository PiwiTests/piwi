/**
 * One action list per execution: each step the reporter recorded, joined to the action of the execution's trace it
 * ran as, so a Timeline row and a trace action are one entry with one id, and each iteration of a loop is its own.
 */
import { sameFilePath } from '@piwitests/core/locator-break';
import { parseCallsiteLocation } from './callsite-location';

/**
 * A step as the reporter stored it: its title, the target newer Playwright titles apart (`subtitle`, a locator or a
 * URL), its category, where the test called it (`file:line:column`) and when it started (epoch ms).
 */
export interface JoinStep {
  title?: unknown;
  subtitle?: unknown;
  category?: unknown;
  location?: unknown;
  startTime?: unknown;
}

/** An action of the trace model: its id, title, kind, when it started (epoch ms) and its call site. */
export interface JoinAction {
  id: string;
  title: string;
  kind: string;
  start?: number;
  location?: { file: string; line: number; column: number } | null;
}

/**
 * The kind of trace action a stored step ran as, from its category: the reporter's own (`categorizeStep`: `assertion`,
 * `attach`, and `navigation`, `input` or `other` for a Playwright call) or Playwright's.
 */
function stepKind(category: string): string {
  switch (category) {
    case 'hook':
    case 'fixture':
      return category;
    case 'test.step':
      return 'step';
    case 'assertion':
    case 'expect':
      return 'expect';
    case 'attach':
    case 'test.attach':
      return 'attach';
    default:
      return 'api';
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * Whether two call sites name one file: the same path, one the end of the other, or the same folder and name under
 * different roots (a report merged on another machine than the one that recorded the trace).
 */
function sameSourceFile(a: string, b: string): boolean {
  if (sameFilePath(a, b)) return true;
  const tail = (path: string) => path.replace(/\\/g, '/').split('/').filter(Boolean).slice(-2).join('/');
  const x = tail(a);
  return x.includes('/') && x === tail(b);
}

/**
 * The actions sharing one key, in the order they started, and which of them a step took. A step takes the free one
 * that started nearest its own start, else the first free one; taken ones are skipped in constant time on average.
 */
class Candidates {
  readonly list: number[] = [];
  private right: Int32Array = new Int32Array(0);
  private left: Int32Array = new Int32Array(0);

  seal(starts: readonly number[]): void {
    this.list.sort((a, b) => starts[a]! - starts[b]! || a - b);
    const n = this.list.length;
    this.right = Int32Array.from({ length: n + 1 }, (_, i) => i);
    this.left = Int32Array.from({ length: n + 1 }, (_, i) => i);
  }

  /** The first free slot at or after `i` (`list.length` for none). */
  private nextFree(i: number): number {
    let root = i;
    while (this.right[root] !== root) root = this.right[root]!;
    while (this.right[i] !== root) [this.right[i], i] = [root, this.right[i]!];
    return root;
  }

  /** The last free slot at or before `i` (−1 for none); slot `k` is stored at `k + 1`. */
  private prevFree(i: number): number {
    let root = i + 1;
    while (this.left[root] !== root) root = this.left[root]!;
    let k = i + 1;
    while (this.left[k] !== root) [this.left[k], k] = [root, this.left[k]!];
    return root - 1;
  }

  /** Mark a slot taken. */
  take(slot: number): void {
    this.right[slot] = slot + 1;
    this.left[slot + 1] = slot;
  }

  /** The slot of the free action that fits and started nearest `at`, or of the first free one when `at` is null. */
  find(starts: readonly number[], at: number | null, fits: (action: number) => boolean): number | undefined {
    const n = this.list.length;
    if (at == null) {
      for (let slot = this.nextFree(0); slot < n; slot = this.nextFree(slot + 1)) {
        if (fits(this.list[slot]!)) return slot;
      }
      return undefined;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[this.list[mid]!]! < at) lo = mid + 1;
      else hi = mid;
    }
    let after = this.nextFree(lo);
    let before = this.prevFree(lo - 1);
    while (after < n || before >= 0) {
      const gapAfter = after < n ? starts[this.list[after]!]! - at : Infinity;
      const gapBefore = before >= 0 ? at - starts[this.list[before]!]! : Infinity;
      if (gapAfter <= gapBefore) {
        if (fits(this.list[after]!)) return after;
        after = this.nextFree(after + 1);
      } else {
        if (fits(this.list[before]!)) return before;
        before = this.prevFree(before - 1);
      }
    }
    return undefined;
  }
}

/**
 * Whether the steps' start times and the actions' can be compared: both known, and the two spans overlapping, as they
 * do when the trace was recorded by the run that reported the steps.
 */
function sameClock(actionStarts: readonly number[], stepStarts: readonly number[]): boolean {
  if (actionStarts.length === 0 || stepStarts.length === 0) return false;
  const span = (values: readonly number[]) =>
    values.reduce<[number, number]>(([lo, hi], v) => [Math.min(lo, v), Math.max(hi, v)], [Infinity, -Infinity]);
  const [a0, a1] = span(actionStarts);
  const [s0, s1] = span(stepStarts);
  return a0 <= s1 && s0 <= a1;
}

/** A map of keys to their candidates, built once and sealed before any step picks. */
function index(keys: Iterable<[string, number]>, starts: readonly number[]): Map<string, Candidates> {
  const map = new Map<string, Candidates>();
  for (const [key, i] of keys) {
    let group = map.get(key);
    if (!group) map.set(key, (group = new Candidates()));
    group.list.push(i);
  }
  for (const group of map.values()) group.seal(starts);
  return map;
}

/**
 * Each step's action id, null for a step the trace holds no action for. A step takes the action with its title (with
 * its subtitle, as the trace writes it) and its call site (file, line and column, or neither); among several, the one
 * that started nearest the step, else the first left in order, so each iteration of a loop keeps its own action. A step
 * the trace titles otherwise (typed text hidden, an older Playwright's API name) then takes the action of its kind on
 * the same line of the same file, by the same rule.
 */
export function joinStepsToActions(steps: readonly JoinStep[], actions: readonly JoinAction[]): Array<string | null> {
  const joined: Array<string | null> = steps.map(() => null);
  const taken = new Set<number>();
  const starts = actions.map((action, i) => (typeof action.start === 'number' ? action.start : i));
  const stepStarts = steps.map((step) =>
    typeof step.startTime === 'number' && Number.isFinite(step.startTime) ? step.startTime : null,
  );
  const timed = sameClock(
    actions.every((action) => typeof action.start === 'number') ? starts : [],
    stepStarts.filter((t): t is number => t != null),
  );
  const titles = actions.map((action) => text(action.title));
  const placeKey = (line: number, column: number | null) => (column == null ? `${line}` : `${line}:${column}`);
  const byTitle = index(
    actions.map((action, i): [string, number] => {
      const at = action.location;
      return [`${at ? placeKey(at.line, at.column) : ''}\n${titles[i]}`, i];
    }),
    starts,
  );
  const byKind = index(
    actions.flatMap((action, i): Array<[string, number]> =>
      action.location ? [[`${action.location.line}\n${action.kind}`, i]] : [],
    ),
    starts,
  );
  const startOf = (s: number) => (timed ? stepStarts[s]! : null);
  const locationOf = (step: JoinStep) =>
    parseCallsiteLocation(typeof step.location === 'string' ? step.location.trim() : null);
  const free = (fits: (action: JoinAction) => boolean) => (i: number) => !taken.has(i) && fits(actions[i]!);
  /** Join step `s` to the nearest fitting action among the groups, and take it from every index. */
  const join = (s: number, groups: readonly Candidates[], at: number | null, fits: (action: number) => boolean) => {
    let best: { group: Candidates; slot: number; action: number } | null = null;
    for (const group of groups) {
      const slot = group.find(starts, at, fits);
      if (slot === undefined) continue;
      const action = group.list[slot]!;
      if (!best || (at != null && Math.abs(starts[action]! - at) < Math.abs(starts[best.action]! - at))) {
        best = { group, slot, action };
      }
    }
    if (!best) return;
    best.group.take(best.slot);
    taken.add(best.action);
    joined[s] = actions[best.action]!.id;
  };

  steps.forEach((step, s) => {
    const title = text(step.title);
    if (!title) return;
    const at = locationOf(step);
    if (at && at.column == null) return;
    const place = at ? placeKey(at.line, at.column) : '';
    const subtitle = text(step.subtitle);
    const keys = subtitle ? [title, `${title} ${subtitle}`] : [title];
    const groups = keys.map((key) => byTitle.get(`${place}\n${key}`)).filter((g): g is Candidates => !!g);
    join(
      s,
      groups,
      startOf(s),
      free((action) => !at || (!!action.location && sameSourceFile(action.location.file, at.file))),
    );
  });

  steps.forEach((step, s) => {
    if (joined[s] != null) return;
    const at = locationOf(step);
    const group = at ? byKind.get(`${at.line}\n${stepKind(text(step.category))}`) : undefined;
    if (!at || !group) return;
    join(
      s,
      [group],
      startOf(s),
      free((action) => sameSourceFile(action.location!.file, at.file)),
    );
  });

  return joined;
}
