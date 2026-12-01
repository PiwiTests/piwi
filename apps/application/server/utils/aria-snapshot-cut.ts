/**
 * The parts of a stored ARIA snapshot that fit what an MCP answer or a model's prompt has room for. A snapshot is
 * Playwright's `ariaSnapshot()` text: one node per line, two spaces of indent per level (`shared/page-diff.ts`).
 *
 * - `ariaSnapshotPart` pages through the snapshot in whole lines, for an agent that reads the rest.
 * - `focusAriaSnapshot` keeps what the failure is about when the whole does not fit: the lines around the element
 *   the failing locator names (or its closest match), the layers drawn over the page (a dialog, menu, listbox or
 *   tooltip, which UI libraries render at the end of `<body>`, so last in the snapshot), the `main` landmark, then the
 *   page from the top. Each run of lines left out becomes one `# … N lines left out` line.
 */
import { parsePlaywrightError } from '#shared/error-parse';
import { parseLeafLocatorCall, type LocatorArg } from '#shared/locator-chain';
import { significantWordSimilarity, textSimilarity } from '#shared/locator-fingerprint';
import { parseNodeContent } from '#shared/page-diff';

/** A part of a snapshot, in whole lines unless one line alone is longer than the part. */
interface AriaSnapshotPart {
  text: string;
  /** The characters of the whole snapshot. */
  total: number;
  /** Where the part starts in the snapshot. */
  offset: number;
  /** Where the next part starts, or null when this one reaches the end. */
  nextOffset: number | null;
}

/** The part of `snapshot` that starts at `offset` and holds at most `maxChars` characters. */
export function ariaSnapshotPart(snapshot: string, offset: number, maxChars: number): AriaSnapshotPart {
  const total = snapshot.length;
  const start = Math.min(Math.max(0, Math.floor(offset)), total);
  maxChars = Math.max(1, Math.floor(maxChars));
  if (total - start <= maxChars) return { text: snapshot.slice(start), total, offset: start, nextOffset: null };
  const lineEnd = snapshot.lastIndexOf('\n', start + maxChars);
  if (lineEnd > start) {
    return { text: snapshot.slice(start, lineEnd), total, offset: start, nextOffset: lineEnd + 1 };
  }
  return { text: snapshot.slice(start, start + maxChars), total, offset: start, nextOffset: start + maxChars };
}

/** Roles of a layer drawn over the page. */
const LAYER_ROLES: ReadonlySet<string> = new Set(['dialog', 'alertdialog', 'menu', 'listbox', 'tooltip']);
/** Locator methods that find an element by its accessible name or text. */
const NAME_METHODS: ReadonlySet<string> = new Set([
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByAltText',
  'getByTitle',
]);
const MAX_TARGETS = 3;
const MAX_LAYERS = 4;
/** The most characters of one line a focused cut keeps. */
const LINE_CHARS = 400;
/** The least name similarity of a closest match to the failing locator's name. */
const CLOSE_NAME = 0.5;
/** The most characters set aside for the `# … left out` lines. */
const MARKER_ROOM = 240;

interface Line {
  /** The line as a focused cut shows it. */
  text: string;
  /** Where the line starts in the snapshot. */
  offset: number;
  indent: number;
  /** The line it is nested under, or -1. */
  parent: number;
  /** The last line of its subtree. */
  end: number;
  role: string | null;
  name: string | null;
}

function normalized(name: string | null | undefined): string | null {
  const s = name?.replace(/\s+/g, ' ').trim().toLowerCase();
  return s ? s : null;
}

/** The lines of `snapshot`, a line longer than `LINE_CHARS` shortened, with where to read it whole when `offsets`. */
function readLines(snapshot: string, offsets: boolean): Line[] {
  const lines: Line[] = [];
  const open: number[] = [];
  let offset = 0;
  for (const raw of snapshot.split('\n')) {
    const body = raw.trimStart();
    const indent = raw.length - body.length;
    // A blank line nests under the line above it.
    const depth = body ? indent : Infinity;
    while (open.length > 0 && lines[open[open.length - 1]!]!.indent >= depth)
      lines[open.pop()!]!.end = lines.length - 1;
    const item = /^-\s+(.*)$/s.exec(body);
    const node = item ? parseNodeContent(item[1]!.trim()) : null;
    const where = offsets ? ` (ariaOffset ${offset})` : '';
    lines.push({
      text: raw.length > LINE_CHARS ? `${raw.slice(0, LINE_CHARS)} …${where}` : raw,
      offset,
      indent: body ? indent : Infinity,
      parent: open.length > 0 ? open[open.length - 1]! : -1,
      end: lines.length,
      role: node?.role ?? null,
      name: node?.name ?? null,
    });
    open.push(lines.length - 1);
    offset += raw.length + 1;
  }
  for (const i of open) lines[i]!.end = lines.length - 1;
  return lines;
}

/** A locator argument as the text it matches: a string, or a regex with no special characters. */
function textOf(arg: LocatorArg | undefined): string | null {
  if (arg?.type === 'string') return arg.value;
  if (arg?.type === 'regex' && !/[\\^$.*+?()[\]{}|]/.test(arg.source)) return arg.source;
  return null;
}

/**
 * The role and name the failing locator's last locating call names, from the error text. Null when it names neither,
 * or names the element by a pattern this cannot read.
 */
function locatorTarget(error: string | null | undefined): { role: string | null; name: string | null } | null {
  if (!error) return null;
  const parsed = parsePlaywrightError(error);
  const call =
    (parsed.locator ? parseLeafLocatorCall(parsed.locator) : null) ??
    (parsed.leafLocator ? parseLeafLocatorCall(parsed.leafLocator) : null);
  if (!call) return null;
  const [first, options] = call.args;
  if (call.method === 'getByRole') {
    if (first?.type !== 'string') return null;
    const name = options?.type === 'object' ? options.entries.find(([key]) => key === 'name')?.[1] : undefined;
    if (!name) return { role: first.value, name: null };
    const text = textOf(name);
    return text ? { role: first.value, name: text } : null;
  }
  const text = NAME_METHODS.has(call.method) ? textOf(first) : null;
  return text ? { role: null, name: text } : null;
}

/**
 * The lines the failing locator names: its exact matches, else the names holding its name, else the one sharing the
 * most significant words with it.
 */
function targetLines(lines: Line[], target: { role: string | null; name: string | null }): number[] {
  const candidates: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.role && (target.role ? line.role === target.role : line.name)) candidates.push(i);
  }
  const want = normalized(target.name);
  if (!want) return target.role ? candidates.slice(0, MAX_TARGETS) : [];
  const exact = candidates.filter((i) => normalized(lines[i]!.name) === want);
  if (exact.length > 0) return exact.slice(0, MAX_TARGETS);
  const holding = candidates.filter((i) => normalized(lines[i]!.name)?.includes(want));
  if (holding.length > 0) return holding.slice(0, MAX_TARGETS);
  if (!/[\p{L}\p{N}]/u.test(want)) return [];
  let closest = -1;
  let bestWords = CLOSE_NAME;
  let bestText = 0;
  for (const i of candidates) {
    const name = lines[i]!.name;
    const words = significantWordSimilarity(want, name);
    if (words < CLOSE_NAME) continue;
    const text = textSimilarity(want, name);
    if (closest < 0 || words > bestWords || (words === bestWords && text > bestText)) {
      closest = i;
      bestWords = words;
      bestText = text;
    }
  }
  return closest >= 0 ? [closest] : [];
}

function marker(first: Line, count: number, offsets: boolean): string {
  const indent = ' '.repeat(Number.isFinite(first.indent) ? Math.min(first.indent, 40) : 0);
  const what = count === 1 ? '1 line' : `${count} lines`;
  return `${indent}# … ${what} left out${offsets ? ` (ariaOffset ${first.offset})` : ''}`;
}

function assemble(lines: Line[], kept: Uint8Array, offsets: boolean): string {
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (kept[i]) {
      out.push(lines[i]!.text);
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !kept[j]) j++;
    out.push(marker(lines[i]!, j - i, offsets));
    i = j;
  }
  return out.join('\n');
}

/**
 * `snapshot` as is when it fits `budget` characters, else the lines a failure is about, at most `budget` characters
 * with the `# … left out` lines, or nothing when not even those fit. `error` is the execution's error, which names the failing locator. With `offsets`, each
 * left-out line also gives where the lines it stands for start in the snapshot (`ariaOffset`), for
 * `ariaSnapshotPart`.
 */
export function focusAriaSnapshot(
  snapshot: string,
  budget: number,
  opts: { error?: string | null; offsets?: boolean } = {},
): string {
  if (snapshot.length <= budget) return snapshot;
  const lines = readLines(snapshot, opts.offsets ?? false);
  const kept = new Uint8Array(lines.length);
  // Every line goes in after its ancestors, so dropping lines from the end never leaves one without its parent.
  const order: number[] = [];
  let used = 0;
  const room = budget - Math.min(MARKER_ROOM, Math.floor(budget / 5));

  const missing = (i: number): number[] => {
    const chain: number[] = [];
    for (let at = i; at >= 0 && !kept[at]; at = lines[at]!.parent) chain.push(at);
    return chain.reverse();
  };
  /** Keeps line `j` with its ancestors when the cut stays within `limit`. */
  const keepLine = (j: number, limit: number): boolean => {
    const chain = missing(j);
    const cost = chain.reduce((sum, at) => sum + lines[at]!.text.length + 1, 0);
    if (used + cost > limit) return false;
    for (const at of chain) {
      kept[at] = 1;
      order.push(at);
    }
    used += cost;
    return true;
  };
  /** Keeps the first lines of the subtree of `i` while the cut stays within `limit`. */
  const keepSubtree = (i: number, limit: number): void => {
    for (let j = i; j <= lines[i]!.end && keepLine(j, limit); j++);
  };
  /** Keeps the lines nearest to line `i`, below and above in turn, while the cut stays within `limit`. */
  const keepAround = (i: number, limit: number): void => {
    let below = i + 1;
    let above = i - 1;
    let down = below < lines.length;
    let up = above >= 0;
    while (down || up) {
      if (down) down = keepLine(below, limit) && ++below < lines.length;
      if (up) up = keepLine(above, limit) && --above >= 0;
    }
  };

  // Each focus keeps its own line first, against the whole room, then what is around it within its share.
  const target = locatorTarget(opts.error);
  const targets = target ? targetLines(lines, target) : [];
  const share = Math.floor(room / 2 / Math.max(1, targets.length));
  for (const i of targets) {
    const limit = used + share;
    if (keepLine(i, room)) keepAround(i, limit);
  }

  const layers = lines
    .map((line, i) => (line.role && LAYER_ROLES.has(line.role) ? i : -1))
    .filter((i) => i >= 0)
    .slice(-MAX_LAYERS)
    .reverse();
  const main = lines.findIndex((line) => line.role === 'main');
  for (const i of [...layers, ...(main >= 0 ? [main] : [])]) {
    const limit = used + Math.floor((room - used) / 2);
    if (keepLine(i, room)) keepSubtree(i, limit);
  }

  // From the top, every line above `j` is kept by the time `j` is reached, its ancestors among them.
  for (let j = 0; j < lines.length; j++) {
    if (kept[j]) continue;
    const cost = lines[j]!.text.length + 1;
    if (used + cost > room) break;
    kept[j] = 1;
    order.push(j);
    used += cost;
  }

  let text = assemble(lines, kept, opts.offsets ?? false);
  while (text.length > budget && order.length > 0) {
    let over = text.length - budget;
    while (over > 0 && order.length > 0) {
      const i = order.pop()!;
      kept[i] = 0;
      over -= lines[i]!.text.length + 1;
    }
    text = assemble(lines, kept, opts.offsets ?? false);
  }
  return text.length <= budget ? text : '';
}
