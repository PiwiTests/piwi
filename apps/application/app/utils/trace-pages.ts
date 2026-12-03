/**
 * The pages of a trace around an action: the page's address at a moment, and the pages open then, by the browser
 * context they belong to. A page is numbered in the order the trace first names it (Page 1, Page 2), a context in the
 * order its first page shows; the test runner's own context holds no page and is never counted. A page's address is
 * the one its last capture recorded or its last navigation went to, whichever came last.
 */
import type { TraceModel, TraceModelAction, TraceSnapshotPhase } from '~~/types/api';

/** A page open at a moment. */
export interface OpenPage {
  id: string;
  /** Its number in the trace, from 1. */
  number: number;
  /** Its address at the moment, from its last capture or navigation by then; null when neither came yet. */
  url: string | null;
  /** The number of the page that opened it, for a popup. */
  openerNumber: number | null;
  /** Whether it is the page the action ran in. */
  current: boolean;
  /** The action to select to show it: its last action by the moment, else its first after; null when none ran in it. */
  actionId: string | null;
}

/** A browser context and its pages open at a moment. */
export interface OpenContext {
  /** Its number among the contexts that held a page, from 1. */
  number: number;
  /** Its browser (`chromium`), when the trace names it. */
  browser: string | null;
  pages: OpenPage[];
}

/** When the page of `action` was captured at `phase`: its start before it and at its input, its end after it. */
export function momentOf(action: TraceModelAction, phase: TraceSnapshotPhase): number {
  return phase === 'after' ? (action.end ?? action.start) : action.start;
}

/** What a page's address is read from: the captures of its actions, and its navigations among the events. */
export type TracePageRecords = Pick<TraceModel, 'actions'> & Partial<Pick<TraceModel, 'events'>>;

/** The moments of a page's address as its actions' captures recorded them and its navigations went, in time order. */
function addressesOf(records: TracePageRecords, pageId: string): Array<{ at: number; url: string }> {
  const seen: Array<{ at: number; url: string }> = [];
  for (const action of records.actions) {
    if (action.pageId !== pageId || !action.urls) continue;
    for (const phase of ['before', 'action', 'after'] as const) {
      const url = action.urls[phase];
      if (url) seen.push({ at: momentOf(action, phase), url });
    }
  }
  for (const event of records.events ?? []) {
    if (event.kind === 'navigation' && event.pageId === pageId && event.text)
      seen.push({ at: event.at, url: event.text });
  }
  return seen.sort((a, b) => a.at - b.at);
}

/** A page's address at `at`: the last recorded by then, else the first after; null when none was. */
export function pageUrlAt(records: TracePageRecords, pageId: string, at: number): string | null {
  const seen = addressesOf(records, pageId);
  return seen.findLast((entry) => entry.at <= at)?.url ?? seen[0]?.url ?? null;
}

/**
 * The address of `action`'s page at `phase`: the one captured then, else at the action's nearest moment, else the
 * page's address at that moment.
 */
export function actionUrl(
  records: TracePageRecords,
  action: TraceModelAction,
  phase: TraceSnapshotPhase,
): string | null {
  const own = action.urls;
  const nearest: Record<TraceSnapshotPhase, TraceSnapshotPhase[]> = {
    before: ['before', 'action', 'after'],
    action: ['action', 'after', 'before'],
    after: ['after', 'action', 'before'],
  };
  const captured = own ? nearest[phase].map((p) => own[p]).find(Boolean) : undefined;
  if (captured) return captured;
  return action.pageId ? pageUrlAt(records, action.pageId, momentOf(action, phase)) : null;
}

/** The pages open at `at`, by browser context; the page `currentPageId` names is always among them. */
export function openPagesAt(
  model: Pick<TraceModel, 'pages' | 'contexts' | 'actions'> & Partial<Pick<TraceModel, 'events'>>,
  at: number,
  currentPageId: string | null | undefined,
): OpenContext[] {
  const numbers = new Map(model.pages.map((page, i) => [page.id, i + 1]));
  const contextNumbers = new Map<number | undefined, number>();
  for (const page of model.pages) {
    if (!contextNumbers.has(page.context)) contextNumbers.set(page.context, contextNumbers.size + 1);
  }
  const byContext = new Map<number | undefined, OpenPage[]>();
  for (const page of model.pages) {
    const open = page.firstSeen <= at && (page.closed === undefined || page.closed > at);
    if (!open && page.id !== currentPageId) continue;
    const own = model.actions.filter((action) => action.pageId === page.id);
    const actionId = (own.findLast((action) => action.start <= at) ?? own[0])?.id ?? null;
    const list = byContext.get(page.context) ?? byContext.set(page.context, []).get(page.context)!;
    list.push({
      id: page.id,
      number: numbers.get(page.id)!,
      url: pageUrlAt(model, page.id, at),
      openerNumber: page.openerId ? (numbers.get(page.openerId) ?? null) : null,
      current: page.id === currentPageId,
      actionId,
    });
  }
  return [...byContext]
    .map(([context, pages]) => ({
      number: contextNumbers.get(context)!,
      browser: (context !== undefined ? model.contexts[context]?.browser : undefined) ?? null,
      pages,
    }))
    .sort((a, b) => a.number - b.number);
}

/** A choice of page a list can narrow to: each page of the trace, by its number, the action's own marked. */
export interface PageChoice {
  label: string;
  /** The page's id, or `all`. */
  value: string;
}

/** The pages a list of the trace can narrow to, after `All pages`; none for a trace of one page. */
export function pageChoices(pages: TraceModel['pages'], currentPageId: string | null | undefined): PageChoice[] {
  if (pages.length < 2) return [];
  return [
    { label: 'All pages', value: 'all' },
    ...pages.map((page, i) => ({
      label: page.id === currentPageId ? `Page ${i + 1} (this action’s)` : `Page ${i + 1}`,
      value: page.id,
    })),
  ];
}

/** An address as a page's tab names it: without its scheme, cut to `max` characters. */
export function shortUrl(url: string, max = 32): string {
  const bare = url.replace(/^[a-z][a-z\d+.-]*:\/\//i, '');
  return bare.length > max ? `${bare.slice(0, max - 1)}…` : bare;
}
