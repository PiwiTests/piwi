/**
 * Structural diff of two Playwright ARIA snapshots — pure and node-free, so the
 * server, the demo and the UI all read the same answer to "what changed on the
 * page between the last green run and this failure?".
 *
 * The snapshot is Playwright's YAML-ish `ariaSnapshot()` dump: one node per
 * line, indentation for nesting, a trailing `:` when a node has children, e.g.
 *
 *   - document:
 *     - form "Checkout":
 *       - textbox "Email address"
 *       - button "Pay now" [disabled]
 *
 * The diff pairs nodes by role + accessible name, recurses into matched
 * subtrees, and reports each change as one hunk: added, removed, changed (an
 * attribute flipped), renamed (same role and place, a different name) or moved
 * (a sibling reordered). Whole added or removed subtrees collapse to a single
 * hunk carrying the count of nodes underneath, so a diff of a large page stays
 * short.
 */

import { textSimilarity } from '#shared/locator-fingerprint';

/** One node of a parsed ARIA snapshot. */
export interface AriaNode {
  /** ARIA role, e.g. `button`, `heading`, `document`. `text` for bare strings. */
  role: string;
  /** Accessible name, or null when the node has none. */
  name: string | null;
  /** Bracketed markers: `[disabled]` → `disabled: true`, `[level=1]` → `level: '1'`. */
  attributes: Record<string, string | true>;
  /** Child nodes, in document order. */
  children: AriaNode[];
}

export type PageDiffHunkType = 'added' | 'removed' | 'changed' | 'renamed' | 'moved';

/** One change between the baseline and the failing snapshot. */
export interface PageDiffHunk {
  type: PageDiffHunkType;
  /** Ancestor breadcrumb from the root, each entry `role "name"`. */
  path: string[];
  /** The node's role. */
  role: string;
  /** The node's name on the failing side (the new name for `renamed`). */
  name: string | null;
  /** For `renamed`: the baseline name the node had before. */
  oldName?: string | null;
  /** For `changed`/`renamed`: the attribute markers that differ. */
  attributeChanges?: AttributeChange[];
  /** For `added`/`removed`: nodes collapsed under this subtree root (0 = leaf). */
  subtreeSize?: number;
  /** True when this hunk's node is the one the failing locator names. */
  matchesLocator?: boolean;
}

/** A single attribute that appeared, vanished or changed value. */
export interface AttributeChange {
  key: string;
  before: string | true | null;
  after: string | true | null;
}

/** Tally of the hunk types, for the compact `+3 −1 ~2` header. */
export interface PageDiffSummary {
  added: number;
  removed: number;
  changed: number;
  renamed: number;
  moved: number;
}

export interface PageDiffResult {
  summary: PageDiffSummary;
  hunks: PageDiffHunk[];
}

/** The role + name a locator names, used to highlight its node in the diff. */
export interface LocatorTarget {
  role?: string | null;
  name?: string | null;
}

/** Attribute markers too volatile to diff on — they change without the page changing. */
const VOLATILE_ATTRIBUTES = new Set(['ref', 'cursor']);

/** Names below this token-overlap similarity are not treated as the same renamed node. */
const RENAME_SIMILARITY = 0.34;

/** Collapse runs of whitespace so an accessible name compares stably. */
function normalizeName(name: string | null): string | null {
  if (name == null) return null;
  const collapsed = name.replace(/\s+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : null;
}

/**
 * Parse a Playwright ARIA snapshot into a forest of {@link AriaNode}s. Lines
 * that carry no node (blank, or a stray property with no parent) are skipped;
 * a `/url:` property folds into its parent's attributes.
 */
export function parseAriaSnapshot(snapshot: string | null | undefined): AriaNode[] {
  if (!snapshot) return [];
  const root: AriaNode = { role: '', name: null, attributes: {}, children: [] };
  // Each stack entry is a node and the indent width its children sit past.
  const stack: Array<{ node: AriaNode; indent: number }> = [{ node: root, indent: -1 }];

  for (const rawLine of snapshot.split('\n')) {
    const line = rawLine.replace(/\t/g, '  ');
    const listMatch = line.match(/^(\s*)-\s+(.*)$/);
    if (!listMatch) continue;
    const indent = listMatch[1]!.length;
    const content = listMatch[2]!.trim();
    if (content.length === 0) continue;

    // Pop back to the parent whose children sit at this indent.
    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) stack.pop();
    const parent = stack[stack.length - 1]!.node;

    // `/url: https://…` is a property of the parent link, not a node of its own.
    const propertyMatch = content.match(/^\/(\w+):\s*(.*)$/);
    if (propertyMatch) {
      parent.attributes[`/${propertyMatch[1]}`] = propertyMatch[2] ?? '';
      continue;
    }

    const node = parseNodeContent(content);
    if (!node) continue;
    parent.children.push(node);
    stack.push({ node, indent });
  }

  return root.children;
}

/** A `[key]` or `[key=value]` marker. Neither part holds a `[`, so a line full of brackets is read in linear time. */
const ATTRIBUTE = /\[([^[\]=]+)(?:=([^[\]]*))?\]/g;

/** Parse the text after the `- ` marker into a node, with no children. Returns null for a line that names nothing. */
export function parseNodeContent(content: string): AriaNode | null {
  // Playwright writes a node YAML must quote (its name holds `: ` or ` #`) as a single-quoted key, `''` for `'`.
  if (content.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'/.exec(content);
    return quoted ? parseNodeContent(quoted[1]!.replace(/''/g, "'")) : null;
  }
  // A bare quoted string is a text node.
  if (content.startsWith('"')) {
    const text = readQuoted(content);
    return text == null ? null : { role: 'text', name: normalizeName(text), attributes: {}, children: [] };
  }

  const roleMatch = content.match(/^([a-zA-Z][\w-]*)/);
  if (!roleMatch) return null;
  const role = roleMatch[1]!;
  let rest = content.slice(role.length).trim();

  let name: string | null = null;
  if (rest.startsWith('"')) {
    name = readQuoted(rest);
    // Advance past the closing quote of the name.
    const closing = findClosingQuote(rest);
    rest = closing >= 0 ? rest.slice(closing + 1).trim() : '';
  }

  const attributes: Record<string, string | true> = {};
  for (const attr of rest.matchAll(ATTRIBUTE)) {
    const key = attr[1]!.trim();
    if (VOLATILE_ATTRIBUTES.has(key)) continue;
    attributes[key] = attr[2] !== undefined ? attr[2] : true;
  }

  // `role: inline value` (no quotes) — treat the value as the name when none was quoted.
  const inline = rest.replace(ATTRIBUTE, '').trim();
  if (!name && inline.startsWith(':')) {
    const value = inline.slice(1).trim();
    if (value) name = normalizeName(value.startsWith('"') ? (readQuoted(value) ?? value) : value);
  }

  return { role, name: normalizeName(name), attributes, children: [] };
}

/** Read the first double-quoted string, honoring `\"` escapes. */
function readQuoted(s: string): string | null {
  const end = findClosingQuote(s);
  if (end < 0) return null;
  return s.slice(1, end).replace(/\\(.)/g, '$1');
}

/** Index of the closing quote of a string that starts at index 0, or -1. */
function findClosingQuote(s: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === '\\') {
      i++;
      continue;
    }
    if (s[i] === '"') return i;
  }
  return -1;
}

/** Identity key for pairing nodes: role plus normalized name. */
function keyOf(node: AriaNode): string {
  return `${node.role}\x00${normalizeName(node.name) ?? ''}`;
}

/** Human breadcrumb entry for a node, e.g. `button "Pay now"`. */
function label(node: AriaNode): string {
  return node.name ? `${node.role} "${node.name}"` : node.role;
}

/** Count of descendant nodes under a node (excluding the node itself). */
function subtreeSize(node: AriaNode): number {
  let count = node.children.length;
  for (const child of node.children) count += subtreeSize(child);
  return count;
}

/** Compare attribute maps, returning every marker that appeared, vanished or changed. */
function diffAttributes(before: AriaNode, after: AriaNode): AttributeChange[] {
  const changes: AttributeChange[] = [];
  const keys = new Set([...Object.keys(before.attributes), ...Object.keys(after.attributes)]);
  for (const key of [...keys].sort()) {
    const b = key in before.attributes ? before.attributes[key]! : null;
    const a = key in after.attributes ? after.attributes[key]! : null;
    if (b !== a) changes.push({ key, before: b, after: a });
  }
  return changes;
}

/**
 * Longest strictly-increasing subsequence of `seq` by value, returned as the
 * set of indices that belong to it. Sibling pairs outside this set are the ones
 * that actually moved.
 */
function stableIndices(seq: number[]): Set<number> {
  const n = seq.length;
  const best = new Array<number>(n).fill(1);
  const prev = new Array<number>(n).fill(-1);
  let bestEnd = -1;
  let bestLen = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      if (seq[j]! < seq[i]! && best[j]! + 1 > best[i]!) {
        best[i] = best[j]! + 1;
        prev[i] = j;
      }
    }
    if (best[i]! > bestLen) {
      bestLen = best[i]!;
      bestEnd = i;
    }
  }
  const keep = new Set<number>();
  for (let i = bestEnd; i >= 0; i = prev[i]!) {
    keep.add(i);
    if (prev[i] === -1) break;
  }
  return keep;
}

/** Recursively diff two sibling lists, appending hunks in document order. */
function diffChildren(before: AriaNode[], after: AriaNode[], path: string[], hunks: PageDiffHunk[]): void {
  const afterByKey = new Map<string, number[]>();
  after.forEach((node, i) => {
    const key = keyOf(node);
    const bucket = afterByKey.get(key);
    if (bucket) bucket.push(i);
    else afterByKey.set(key, [i]);
  });

  const afterUsed = new Array<boolean>(after.length).fill(false);
  // beforeIndex → matched afterIndex, for the ones paired by identity.
  const pairs: Array<{ beforeIndex: number; afterIndex: number }> = [];
  const beforeMatched = new Array<boolean>(before.length).fill(false);

  before.forEach((node, bi) => {
    const bucket = afterByKey.get(keyOf(node));
    if (bucket && bucket.length > 0) {
      const ai = bucket.shift()!;
      afterUsed[ai] = true;
      beforeMatched[bi] = true;
      pairs.push({ beforeIndex: bi, afterIndex: ai });
    }
  });

  // Sibling reorder: pairs whose after-order breaks the before-order moved.
  const orderedPairs = [...pairs].sort((a, b) => a.beforeIndex - b.beforeIndex);
  const stable = stableIndices(orderedPairs.map((p) => p.afterIndex));
  const movedAfterIndices = new Set<number>();
  orderedPairs.forEach((pair, i) => {
    if (!stable.has(i)) movedAfterIndices.add(pair.afterIndex);
  });

  // Rename: leftover before/after of the same role, paired by name similarity.
  const unmatchedBefore = before.map((node, i) => ({ node, i })).filter(({ i }) => !beforeMatched[i]);
  const unmatchedAfter = after.map((node, i) => ({ node, i })).filter(({ i }) => !afterUsed[i]);
  const renamePairs = new Map<number, number>(); // afterIndex → beforeIndex
  for (const b of unmatchedBefore) {
    let bestAfter = -1;
    let bestScore = RENAME_SIMILARITY;
    for (const a of unmatchedAfter) {
      if (afterUsed[a.i] || a.node.role !== b.node.role) continue;
      const sameRoleCount = unmatchedAfter.filter((x) => x.node.role === b.node.role && !afterUsed[x.i]).length;
      // A lone same-role survivor on each side is a confident rename even when
      // the name changed completely.
      const score = sameRoleCount === 1 ? 1 : textSimilarity(b.node.name, a.node.name);
      if (score >= bestScore) {
        bestScore = score;
        bestAfter = a.i;
      }
    }
    if (bestAfter >= 0) {
      afterUsed[bestAfter] = true;
      beforeMatched[b.i] = true;
      renamePairs.set(bestAfter, b.i);
    }
  }

  // Emit hunks in after-document order so the diff reads top to bottom, with
  // removed nodes anchored where they used to sit.
  let beforeCursor = 0;
  const pairByBefore = new Map<number, number>(pairs.map((p) => [p.beforeIndex, p.afterIndex]));

  const emitBeforeGap = (upto: number): void => {
    for (; beforeCursor < upto; beforeCursor++) {
      if (beforeMatched[beforeCursor]) continue;
      const node = before[beforeCursor]!;
      hunks.push({
        type: 'removed',
        path,
        role: node.role,
        name: node.name,
        subtreeSize: subtreeSize(node),
      });
    }
  };

  for (let ai = 0; ai < after.length; ai++) {
    const node = after[ai]!;
    if (afterUsed[ai] && renamePairs.has(ai)) {
      const bi = renamePairs.get(ai)!;
      emitBeforeGap(bi);
      const beforeNode = before[bi]!;
      hunks.push({
        type: 'renamed',
        path,
        role: node.role,
        name: node.name,
        oldName: beforeNode.name,
        attributeChanges: diffAttributes(beforeNode, node),
      });
      diffChildren(beforeNode.children, node.children, [...path, label(node)], hunks);
      beforeCursor = Math.max(beforeCursor, bi + 1);
      continue;
    }

    if (pairByBefore.size > 0 && [...pairByBefore.values()].includes(ai)) {
      const bi = [...pairByBefore.entries()].find(([, v]) => v === ai)![0];
      emitBeforeGap(bi);
      const beforeNode = before[bi]!;
      const attributeChanges = diffAttributes(beforeNode, node);
      if (movedAfterIndices.has(ai)) {
        hunks.push({ type: 'moved', path, role: node.role, name: node.name });
      } else if (attributeChanges.length > 0) {
        hunks.push({ type: 'changed', path, role: node.role, name: node.name, attributeChanges });
      }
      diffChildren(beforeNode.children, node.children, [...path, label(node)], hunks);
      beforeCursor = Math.max(beforeCursor, bi + 1);
      continue;
    }

    // Purely new node (not a rename target, not an identity match).
    if (!afterUsed[ai]) {
      hunks.push({ type: 'added', path, role: node.role, name: node.name, subtreeSize: subtreeSize(node) });
    }
  }

  // Anything left in the baseline after the last matched node was removed.
  emitBeforeGap(before.length);
}

/**
 * Diff two ARIA snapshots. `before` is the baseline (last green) snapshot,
 * `after` is the failing snapshot. When `locator` is given, the hunk whose node
 * the locator names is flagged `matchesLocator` so the UI can highlight it.
 */
export function diffAriaSnapshots(
  before: string | null | undefined,
  after: string | null | undefined,
  locator?: LocatorTarget,
): PageDiffResult {
  const hunks: PageDiffHunk[] = [];
  diffChildren(parseAriaSnapshot(before), parseAriaSnapshot(after), [], hunks);

  if (locator) markLocatorHunk(hunks, locator);

  const summary: PageDiffSummary = { added: 0, removed: 0, changed: 0, renamed: 0, moved: 0 };
  for (const hunk of hunks) summary[hunk.type]++;

  return { summary, hunks };
}

/** Flag the single hunk that best matches the failing locator's role + name. */
function markLocatorHunk(hunks: PageDiffHunk[], locator: LocatorTarget): void {
  const wantRole = locator.role?.toLowerCase() ?? null;
  const wantName = normalizeName(locator.name ?? null)?.toLowerCase() ?? null;
  if (!wantRole && !wantName) return;

  let best: PageDiffHunk | null = null;
  let bestScore = 0;
  // A locator most often points at what broke: prefer removed and renamed nodes.
  const typeWeight: Record<PageDiffHunkType, number> = { removed: 3, renamed: 3, changed: 2, moved: 1, added: 1 };

  for (const hunk of hunks) {
    if (wantRole && hunk.role.toLowerCase() !== wantRole) continue;
    const candidateNames = [hunk.name, hunk.oldName].map((n) => normalizeName(n ?? null)?.toLowerCase() ?? null);
    let nameScore = 1;
    if (wantName) {
      nameScore = 0;
      for (const candidate of candidateNames) {
        if (candidate === null) continue;
        if (candidate === wantName) nameScore = Math.max(nameScore, 1);
        else nameScore = Math.max(nameScore, textSimilarity(candidate, wantName));
      }
      if (nameScore < RENAME_SIMILARITY) continue;
    }
    const score = nameScore + typeWeight[hunk.type];
    if (score > bestScore) {
      bestScore = score;
      best = hunk;
    }
  }

  if (best) best.matchesLocator = true;
}

/** The compact `+3 −1 ~2` header. `~` folds changed, renamed and moved together. */
export function formatPageDiffSummary(summary: PageDiffSummary): string {
  const tilde = summary.changed + summary.renamed + summary.moved;
  const parts: string[] = [];
  if (summary.added) parts.push(`+${summary.added}`);
  if (summary.removed) parts.push(`−${summary.removed}`);
  if (tilde) parts.push(`~${tilde}`);
  return parts.length > 0 ? parts.join(' ') : 'no changes';
}

/** One-line prose summary for the Clues card and the MCP evidence bundle. */
export function describePageDiff(summary: PageDiffSummary): string {
  const bits: string[] = [];
  if (summary.added) bits.push(`${summary.added} added`);
  if (summary.removed) bits.push(`${summary.removed} removed`);
  if (summary.renamed) bits.push(`${summary.renamed} renamed`);
  if (summary.changed) bits.push(`${summary.changed} changed`);
  if (summary.moved) bits.push(`${summary.moved} moved`);
  if (bits.length === 0) return 'No structural changes since the last passing run.';
  return `Page structure changed since the last passing run: ${bits.join(', ')}.`;
}
