/**
 * One action list per execution: each step the reporter recorded, joined to the action of the execution's trace it
 * ran as. The Timeline and the trace view read the same join, so a row and an action are one entry with one id, and
 * they agree on which step failed and on which iteration of a loop a row is.
 */
import { sameCodeLocation } from '@piwitests/core/step-tree';
import { sameFilePath } from '@piwitests/core/locator-break';

/**
 * A step as the reporter stored it: its title, the target newer Playwright titles apart (`subtitle`, a locator or a
 * URL), its category and where the test called it (`file:line:column`).
 */
export interface JoinStep {
  title?: unknown;
  subtitle?: unknown;
  category?: unknown;
  location?: unknown;
}

/** An action of the trace model: its id, title, kind and call site, in the order the trace ran them. */
export interface JoinAction {
  id: string;
  title: string;
  kind: string;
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

/** A `file:line:column` call site, or null. */
function parseLocation(value: unknown): { file: string; line: number; column: number } | null {
  if (typeof value !== 'string') return null;
  const m = /^(.+):(\d+):(\d+)$/.exec(value.trim());
  return m ? { file: m[1]!, line: Number(m[2]), column: Number(m[3]) } : null;
}

/**
 * Each step's action id, null for a step the trace holds no action for. A step takes the action with its title (with
 * its subtitle, as the trace writes it) and its call site (file, line and column, or neither), the n-th such step the
 * n-th such action, in order, so each iteration of a loop keeps its own action. A step the trace titles otherwise
 * (typed text hidden, an older Playwright's API name) then takes the first action left of its kind on the same line of
 * the same file.
 */
export function joinStepsToActions(steps: readonly JoinStep[], actions: readonly JoinAction[]): Array<string | null> {
  const joined: Array<string | null> = steps.map(() => null);
  const taken = new Set<number>();
  // The actions by the line they were called on, and those with no call site, each in order.
  const byLine = new Map<number, number[]>();
  const placeless: number[] = [];
  actions.forEach((action, i) => {
    if (!action.location) {
      placeless.push(i);
      return;
    }
    const line = byLine.get(action.location.line);
    if (line) line.push(i);
    else byLine.set(action.location.line, [i]);
  });
  const take = (s: number, candidates: readonly number[] | undefined, fits: (action: JoinAction) => boolean) => {
    const a = candidates?.find((i) => !taken.has(i) && fits(actions[i]!));
    if (a === undefined) return;
    taken.add(a);
    joined[s] = actions[a]!.id;
  };

  steps.forEach((step, s) => {
    const title = text(step.title);
    if (!title) return;
    const subtitle = text(step.subtitle);
    const titles = subtitle ? [title, `${title} ${subtitle}`] : [title];
    const at = parseLocation(step.location);
    take(s, at ? byLine.get(at.line) : placeless, (action) => {
      return titles.includes(text(action.title)) && (!at || sameCodeLocation(at, action.location));
    });
  });

  steps.forEach((step, s) => {
    if (joined[s] != null) return;
    const at = parseLocation(step.location);
    if (!at) return;
    const kind = stepKind(text(step.category));
    take(s, byLine.get(at.line), (action) => action.kind === kind && sameFilePath(action.location!.file, at.file));
  });

  return joined;
}
