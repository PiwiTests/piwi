/**
 * The trace view's action list: the trace model's actions as a tree in the order they ran, the rows a fold hides and
 * a text filter keeps, how long each ran outside the actions under it, the failed actions to step between, and the
 * action running at a moment.
 */
import type { TraceModelAction } from '~~/types/api';
import { foldText } from '#shared/utils/fold-text';

/** One row of the list: an action, how deep it ran, and whether it failed. */
export interface TraceActionRow {
  action: TraceModelAction;
  /** 0 for an action no other listed action ran it. */
  depth: number;
  /** How long it ran, in ms; null for an action the trace never closed. */
  duration: number | null;
}

/**
 * The actions as a tree: each one under the action it ran inside, siblings in the order they started. An action whose
 * parent is not listed (the trace stopped listing, or it ran outside any) is a root, and so is the first action of a
 * cycle of parents.
 */
export function traceActionRows(actions: readonly TraceModelAction[]): TraceActionRow[] {
  const ids = new Set(actions.map((a) => a.id));
  const children = new Map<string | undefined, TraceModelAction[]>();
  for (const action of actions) {
    const parent =
      action.parentId && ids.has(action.parentId) && action.parentId !== action.id ? action.parentId : undefined;
    const list = children.get(parent);
    if (list) list.push(action);
    else children.set(parent, [action]);
  }
  for (const list of children.values()) list.sort((a, b) => a.start - b.start);
  const rows: TraceActionRow[] = [];
  const seen = new Set<string>();
  const visit = (list: readonly TraceModelAction[], depth: number) => {
    for (const action of list) {
      if (seen.has(action.id)) continue;
      seen.add(action.id);
      const duration = typeof action.end === 'number' ? Math.max(0, action.end - action.start) : null;
      rows.push({ action, depth, duration });
      visit(children.get(action.id) ?? [], depth + 1);
    }
  };
  visit(children.get(undefined) ?? [], 0);
  if (seen.size < actions.length)
    visit(
      [...actions].sort((a, b) => a.start - b.start),
      0,
    );
  return rows;
}

/** The rows whose title holds the query, ignoring case and accents, each with the actions it ran inside. */
export function filterTraceActionRows(rows: readonly TraceActionRow[], query: string): TraceActionRow[] {
  const wanted = foldText(query.trim());
  if (!wanted) return [...rows];
  const byId = new Map(rows.map((row) => [row.action.id, row]));
  const kept = new Set<string>();
  for (const row of rows) {
    if (!foldText(row.action.title).includes(wanted)) continue;
    for (let id: string | undefined = row.action.id; id && !kept.has(id); id = byId.get(id)?.action.parentId) {
      kept.add(id);
    }
  }
  return rows.filter((row) => kept.has(row.action.id));
}

/** The ids of the rows whose action failed, in list order. */
export function failedActionIds(rows: readonly TraceActionRow[]): string[] {
  return rows.filter((row) => row.action.error).map((row) => row.action.id);
}

/**
 * The id `delta` rows away from `current` (−1 the one above, ±Infinity the first or last), held at the list's ends.
 * When `current` is not listed, a step down enters the list at its first row and a step up at its last. Null for an
 * empty list.
 */
export function stepActionId(ids: readonly string[], current: string | null, delta: number): string | null {
  if (ids.length === 0) return null;
  const at = current == null ? -1 : ids.indexOf(current);
  if (at >= 0) return ids[Math.min(ids.length - 1, Math.max(0, at + delta))]!;
  const fromEnd = delta === Infinity || (delta < 0 && delta !== -Infinity);
  return ids[fromEnd ? ids.length - 1 : 0]!;
}

/**
 * The failed action before or after `current` in the list, wrapping around; the first failed one when `current` is
 * none of them and comes before every failed one, else the next one after it.
 */
export function stepFailure(
  rows: readonly TraceActionRow[],
  failed: readonly string[],
  current: string | null,
  delta: 1 | -1,
): string | null {
  if (failed.length === 0) return null;
  const at = current == null ? -1 : failed.indexOf(current);
  if (at >= 0) return failed[(at + delta + failed.length) % failed.length]!;
  const order = new Map(rows.map((row, i) => [row.action.id, i]));
  const here = current == null ? -1 : (order.get(current) ?? -1);
  const after = failed.findIndex((id) => (order.get(id) ?? 0) > here);
  if (delta === 1) return failed[after < 0 ? 0 : after]!;
  const before = (after < 0 ? failed.length : after) - 1;
  return failed[before < 0 ? failed.length - 1 : before]!;
}

/** Whether the trace captured an action's page at any moment: its DOM, a screenshot or its accessibility tree. */
export function capturedPage(action: TraceModelAction): boolean {
  return action.has.dom.length > 0 || action.has.screen.length > 0 || action.has.aria.length > 0;
}

/**
 * The innermost action running at a moment (epoch ms): the deepest row whose span holds it, the shortest among equals;
 * else the last action that started before it. Null before the first action. With `keep`, only the actions it keeps
 * are read, unless it keeps none of these.
 */
export function actionAt(
  rows: readonly TraceActionRow[],
  at: number,
  keep?: (action: TraceModelAction) => boolean,
): string | null {
  if (keep) {
    const kept = actionAt(
      rows.filter((row) => keep(row.action)),
      at,
    );
    if (kept) return kept;
  }
  let best: TraceActionRow | null = null;
  let last: TraceActionRow | null = null;
  for (const row of rows) {
    const { start, end } = row.action;
    if (start <= at && (!last || start >= last.action.start)) last = row;
    if (start > at || (end ?? start) < at) continue;
    const better =
      !best || row.depth > best.depth || (row.depth === best.depth && (row.duration ?? 0) < (best.duration ?? 0));
    if (better) best = row;
  }
  return (best ?? last)?.action.id ?? null;
}

/** The ids of the rows that have rows under them. */
export function parentActionIds(rows: readonly TraceActionRow[]): Set<string> {
  const parents = new Set<string>();
  rows.forEach((row, i) => {
    const next = rows[i + 1];
    if (next && next.depth > row.depth) parents.add(row.action.id);
  });
  return parents;
}

/** The ids of the rows a row ran inside, the nearest first. */
export function ancestorActionIds(rows: readonly TraceActionRow[], id: string): string[] {
  const at = rows.findIndex((row) => row.action.id === id);
  if (at < 0) return [];
  const ancestors: string[] = [];
  let depth = rows[at]!.depth;
  for (let i = at - 1; i >= 0 && depth > 0; i--) {
    if (rows[i]!.depth >= depth) continue;
    ancestors.push(rows[i]!.action.id);
    depth = rows[i]!.depth;
  }
  return ancestors;
}

/** The hooks that start folded: each hook with rows under it, unless it or a row under it failed. */
export function defaultFoldedActionIds(rows: readonly TraceActionRow[]): Set<string> {
  const folded = new Set<string>();
  rows.forEach((row, i) => {
    if (row.action.kind !== 'hook') return;
    let failed = !!row.action.error;
    let j = i + 1;
    for (; j < rows.length && rows[j]!.depth > row.depth; j++) failed ||= !!rows[j]!.action.error;
    if (j > i + 1 && !failed) folded.add(row.action.id);
  });
  return folded;
}

/** The rows that show: every row but those under a folded one. */
export function unfoldedActionRows(rows: readonly TraceActionRow[], folded: ReadonlySet<string>): TraceActionRow[] {
  const shown: TraceActionRow[] = [];
  let hiddenUnder: number | null = null;
  for (const row of rows) {
    if (hiddenUnder !== null && row.depth > hiddenUnder) continue;
    hiddenUnder = folded.has(row.action.id) ? row.depth : null;
    shown.push(row);
  }
  return shown;
}

/**
 * How long each row with rows under it ran outside them, in ms: its duration less the time its direct children ran,
 * overlaps counted once and clipped to its own span. Absent for a row the trace never closed.
 */
export function ownActionTimes(rows: readonly TraceActionRow[]): Map<string, number> {
  const times = new Map<string, number>();
  rows.forEach((row, i) => {
    const { start, end } = row.action;
    if (typeof end !== 'number') return;
    const spans: Array<[number, number]> = [];
    for (let j = i + 1; j < rows.length && rows[j]!.depth > row.depth; j++) {
      const child = rows[j]!;
      if (child.depth !== row.depth + 1) continue;
      const from = Math.max(start, child.action.start);
      const to = Math.min(end, child.action.end ?? end);
      if (to > from) spans.push([from, to]);
    }
    if (!spans.length) return;
    spans.sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let [from, to] = spans[0]!;
    for (const [a, b] of spans.slice(1)) {
      if (a > to) {
        covered += to - from;
        [from, to] = [a, b];
      } else to = Math.max(to, b);
    }
    covered += to - from;
    times.set(row.action.id, Math.max(0, end - start - covered));
  });
  return times;
}
