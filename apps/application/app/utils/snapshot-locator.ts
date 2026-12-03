/**
 * The host's half of the snapshot frame's locator tool (`#shared/snapshot-locator-frame`): what it asks the frame, how
 * it reads the answer, and the locator an action of a trace used, to start from.
 */
import { renderInternalSelector } from '#shared/video-actions';

/** What the host asks the frame of `mode=locate` to find. */
export interface LocateRequest {
  expression: string;
  /** The attribute `getByTestId` reads, as the trace recorded it. */
  testIdAttribute?: string;
  /** The match chosen, from 0. */
  index: number;
}

/** One element a locator matched, as the frame describes it. */
export interface LocatorMatch {
  tag: string;
  role: string | null;
  name: string;
  text: string;
  /** Whether it is rendered: a hidden match is counted and listed, never outlined. */
  visible: boolean;
}

/**
 * Whether the page pane shows a DOM to look for a locator in: it does (`dom`), it is loading one (`loading`), it shows
 * the action's screenshot or tree while the action has a DOM (`other-view`), or it has no DOM of the action (`none`).
 */
export type Locatable = 'dom' | 'loading' | 'other-view' | 'none';

/** What the frame found: the matches (the first 50 listed), the one chosen and its accessibility tree, or why not. */
export type LocateAnswer =
  | { ok: true; count: number; index: number; matches: LocatorMatch[]; aria: string }
  | { ok: false; error: string };

function readMatch(value: unknown): LocatorMatch | null {
  const m = value as Partial<LocatorMatch> | null;
  if (!m || typeof m.tag !== 'string') return null;
  return {
    tag: m.tag,
    role: typeof m.role === 'string' ? m.role : null,
    name: typeof m.name === 'string' ? m.name : '',
    text: typeof m.text === 'string' ? m.text : '',
    visible: m.visible !== false,
  };
}

/** A `piwiLocateResult` message as the frame posts it, with the id of the question it answers; null for any other. */
export function readLocateAnswer(data: unknown): { id: number; answer: LocateAnswer } | null {
  const d = data as Record<string, unknown> | null;
  if (!d || d.type !== 'piwiLocateResult' || typeof d.id !== 'number') return null;
  if (d.ok !== true) return { id: d.id, answer: { ok: false, error: typeof d.error === 'string' ? d.error : '' } };
  const matches = Array.isArray(d.matches) ? d.matches.map(readMatch).filter((m): m is LocatorMatch => !!m) : [];
  return {
    id: d.id,
    answer: {
      ok: true,
      count: typeof d.count === 'number' ? d.count : matches.length,
      index: typeof d.index === 'number' ? d.index : -1,
      matches,
      aria: typeof d.aria === 'string' ? d.aria : '',
    },
  };
}

/**
 * The locator an action used, from its arguments: the runner's `locator` (`getByRole('button', { name: 'Pay' })`), else
 * the library call's selector written as the locator that made it; null for an action that used none.
 */
export function actionLocatorOf(params: Record<string, unknown> | undefined): string | null {
  if (!params) return null;
  if (typeof params.locator === 'string' && params.locator.trim()) return params.locator.trim();
  return renderInternalSelector(params.selector);
}

/** How a match reads in the list: its role and name, else its tag and text. */
export function matchLabel(match: LocatorMatch): string {
  if (match.role) return match.name ? `${match.role} "${match.name}"` : match.role;
  return match.text ? `<${match.tag}> ${match.text}` : `<${match.tag}>`;
}
