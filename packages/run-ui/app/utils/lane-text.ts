/**
 * The page's text a lane view shows (`@piwitests/core/live-layers`'s `LaneText`), as the dashboard's lane panel and
 * the desktop app's lane view read it: line by line, searched as every search of Piwi is, case and accents ignored
 * (`laneTextLines`, `laneTextMatches`, `markedParts`), and the lines naming the element the shown call's locator
 * targets (`laneTextTarget`, `laneTextTargets`).
 */
import { LOCATING_METHODS, locatorCallValues, scanLocatorChain } from '@piwitests/core/locator-chain';
import { foldText, foldTextWithOffsets, type FoldedText } from '../../src/fold-text';

/** What the element a call's locator targets is named in the page's text. */
export type LaneTextTarget =
  | { kind: 'role'; role: string; name: string; exact: boolean }
  | { kind: 'name'; name: string; exact: boolean }
  | { kind: 'text'; text: string; exact: boolean };

/** Where a call's title names a locator. */
const LOCATOR_START = /\b(?:getBy[A-Z][A-Za-z]*|locator)\(/;

/**
 * The element the call titled `title` targets, as the page's text names it: by role and name (`getByRole` with a
 * name), by name (`getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`) or by text (`getByText`), read with
 * core's one locator parser; null for a call whose locator the text does not name (a CSS locator, a test id, a pattern).
 */
export function laneTextTarget(title: string | null | undefined): LaneTextTarget | null {
  const start = title ? LOCATOR_START.exec(title) : null;
  if (!title || !start) return null;
  const scanned = scanLocatorChain(title.slice(start.index));
  const calls = scanned?.chain.calls ?? [];
  const leaf = calls.filter((call) => LOCATING_METHODS.has(call.method)).pop();
  if (!leaf || leaf.args[0]?.type !== 'string') return null;
  const [first, options] = locatorCallValues(leaf) as [string, Record<string, unknown> | undefined];
  const exact = options?.exact === true;
  switch (leaf.method) {
    case 'getByRole': {
      const name = leaf.args[1]?.type === 'object' ? leaf.args[1].entries.find(([key]) => key === 'name')?.[1] : null;
      return name?.type === 'string' && name.value ? { kind: 'role', role: first, name: name.value, exact } : null;
    }
    case 'getByLabel':
    case 'getByPlaceholder':
    case 'getByAltText':
    case 'getByTitle':
      return first ? { kind: 'name', name: first, exact } : null;
    case 'getByText':
      return first ? { kind: 'text', text: first, exact } : null;
    default:
      return null;
  }
}

/** A line of the page's text: its words, and the same folded for search. */
export interface LaneTextLine {
  text: string;
  folded: FoldedText;
}

/** A line of an ARIA snapshot: `- role "name" [flags]: text`. */
const ARIA_LINE = /^\s*- ([\w/-]+)(?: "((?:[^"\\]|\\.)*)")?((?: \[[^\]]*\])*)(?::(?: (.*))?)?$/;

/** A quoted value as Playwright writes it, read back; the text as it is when it is not one. */
function unquoted(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  try {
    return JSON.parse(value) as string;
  } catch {
    return value;
  }
}

/** Whether `value` is what a locator asks for: the whole of it with `exact`, else a part of it, case ignored. */
function matches(value: string | null, wanted: string, exact: boolean): boolean {
  if (value === null) return false;
  return exact ? value === wanted : foldText(value).includes(foldText(wanted));
}

/** Whether an ARIA snapshot's line names `target`. */
function namesTarget(line: string, target: LaneTextTarget): boolean {
  const parts = ARIA_LINE.exec(line);
  if (!parts) return false;
  const role = parts[1]!;
  const name = parts[2] === undefined ? null : unquoted(`"${parts[2]}"`);
  const text = parts[4] === undefined ? null : unquoted(parts[4]);
  if (target.kind === 'role') return role === target.role && matches(name, target.name, target.exact);
  if (target.kind === 'name') return matches(name, target.name, target.exact);
  return matches(text, target.text, target.exact) || matches(name, target.text, target.exact);
}

/** The page's text line by line, each folded for search. */
export function laneTextLines(text: string): LaneTextLine[] {
  return text.split('\n').map((line) => ({ text: line, folded: foldTextWithOffsets(line) }));
}

/** The lines of the page's text that name `target`, by their place from 0. */
export function laneTextTargets(lines: readonly LaneTextLine[], target: LaneTextTarget | null): number[] {
  if (!target) return [];
  return lines.flatMap((line, i) => (namesTarget(line.text, target) ? [i] : []));
}

/**
 * Where each line holds what `query` searches for, case and accents ignored, as ranges of the line's own characters,
 * and how many there are; null for an empty query.
 */
export function laneTextMatches(
  lines: readonly LaneTextLine[],
  query: string,
): { ranges: Array<Array<[number, number]>>; count: number } | null {
  const wanted = foldText(query.trim());
  if (!wanted) return null;
  let count = 0;
  const ranges = lines.map(({ folded }) => {
    const found: Array<[number, number]> = [];
    for (let at = folded.text.indexOf(wanted); at >= 0; at = folded.text.indexOf(wanted, at + wanted.length)) {
      found.push([folded.starts[at]!, folded.ends[at + wanted.length - 1]!]);
    }
    count += found.length;
    return found;
  });
  return { ranges, count };
}

/** `text` cut into its parts, those inside `ranges` (in order) marked. */
export function markedParts(
  text: string,
  ranges: ReadonlyArray<[number, number]> | undefined,
): Array<{ text: string; marked: boolean }> {
  if (!ranges?.length) return [{ text, marked: false }];
  const parts: Array<{ text: string; marked: boolean }> = [];
  let at = 0;
  for (const [start, end] of ranges) {
    const from = Math.max(start, at);
    if (end <= from) continue;
    if (from > at) parts.push({ text: text.slice(at, from), marked: false });
    parts.push({ text: text.slice(from, end), marked: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), marked: false });
  return parts;
}
