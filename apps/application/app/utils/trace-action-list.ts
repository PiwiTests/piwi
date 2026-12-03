/**
 * The trace view's action list: the trace model's actions as a tree in the order they ran, the rows a text filter
 * keeps, the failed actions to step between, and the action running at a moment.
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
