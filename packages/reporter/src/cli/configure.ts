/**
 * The deterministic edits `init` makes to a project: wrapping the Playwright
 * config, creating the capture-fixtures file, recording connection details
 * in `.env` / `.gitignore`, and recording the reporter in `package.json`.
 *
 * Every function here is pure — string in, string out — so the risky part
 * (rewriting someone's config) is unit-tested without touching disk, and the
 * command layer only owns reading and writing files. Each transform is
 * idempotent: running it against already-configured input reports `already`
 * rather than doubling anything up.
 */
import { quoteJsString } from '@piwitests/core/locator-chain';

export interface WrapOptions {
  /** Written into the config; omitted when empty so the reporter reads the env instead. */
  serverUrl?: string;
  projectName: string;
  /** Written into the config when set: when results go to the desktop app instead of `serverUrl`. */
  desktopApp?: 'prefer' | 'fallback' | 'off';
}

export interface ConfigEdit {
  text: string;
  status: 'updated' | 'already' | 'manual';
  detail: string;
}

const REPORTER_IMPORT = "import { wrapConfig } from '@piwitests/reporter'";

/** The manual step for a config `wrapPlaywrightConfig` cannot rewrite, with the options it would have written. */
function manualHint(opts: WrapOptions): string {
  const options = optionsLiteral(opts).replace(/\s+/g, ' ');
  return (
    'Could not find `export default defineConfig(...)`. Wrap your exported config by hand: ' +
    "import { wrapConfig } from '@piwitests/reporter', then " +
    `export default wrapConfig(defineConfig({ ... }), ${options}).`
  );
}

/** Single-quote a value for embedding in a config literal. */
const quote = quoteJsString;

/**
 * Index of the `)` that closes the `(` at `openIndex`, or -1 if unbalanced.
 * Skips parentheses that appear inside strings and comments so a URL or a
 * commented-out block can't throw the count off.
 */
function matchClosingParen(src: string, openIndex: number): number {
  let depth = 0;
  let quoteChar: string | null = null;
  for (let i = openIndex; i < src.length; i++) {
    const c = src[i];
    if (quoteChar) {
      if (c === quoteChar && src[i - 1] !== '\\') quoteChar = null;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quoteChar = c;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Where the comment starting at `i` ends (the index past it), or -1 when none starts there. */
function commentEnd(src: string, i: number): number {
  if (src[i] !== '/') return -1;
  if (src[i + 1] === '/') {
    const nl = src.indexOf('\n', i);
    return nl === -1 ? src.length : nl;
  }
  if (src[i + 1] === '*') {
    const end = src.indexOf('*/', i + 2);
    return end === -1 ? src.length : end + 2;
  }
  return -1;
}

/** `src` with its comments blanked out, every other character (and each line break) in its place. */
function withoutComments(src: string): string {
  let out = '';
  let quoteChar: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoteChar) {
      if (c === '\\') {
        out += src.slice(i, i + 2);
        i++;
        continue;
      }
      if (c === quoteChar) quoteChar = null;
      out += c;
      continue;
    }
    const end = commentEnd(src, i);
    if (end !== -1) {
      out += src.slice(i, end).replace(/[^\n]/g, ' ');
      i = end - 1;
      continue;
    }
    if (c === '/' && startsRegex(out)) {
      const end = regexEnd(src, i);
      if (end !== -1) {
        out += src.slice(i, end);
        i = end - 1;
        continue;
      }
    }
    if (c === '"' || c === "'" || c === '`') quoteChar = c;
    out += c;
  }
  return out;
}

/** Whether a `/` that opens no comment, after `before`, opens a regex literal rather than a division. */
function startsRegex(before: string): boolean {
  const trimmed = before.trimEnd();
  return trimmed === '' || '(,=:[!&|?{};+-*%<>~^'.includes(trimmed[trimmed.length - 1]!);
}

/** The index just past the regex literal that opens at `start`, or -1 when it does not close on its line. */
function regexEnd(src: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < src.length; i++) {
    const c = src[i]!;
    if (c === '\n') return -1;
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return i + 1;
  }
  return -1;
}

/**
 * The Piwi options object, printed multi-line to sit inside the wrapped call. The server URL defers to
 * `PIWI_DASHBOARD_URL`, since an option set in the config wins over the environment: a CI job that sets the variable
 * reports there, and a run without it reports to the URL given to `init`.
 */
function optionsLiteral(opts: WrapOptions): string {
  const lines: string[] = [];
  if (opts.serverUrl) lines.push(`    serverUrl: process.env.PIWI_DASHBOARD_URL || ${quote(opts.serverUrl)},`);
  lines.push(`    projectName: ${quote(opts.projectName)},`);
  if (opts.desktopApp) lines.push(`    desktopApp: ${quote(opts.desktopApp)},`);
  return `{\n${lines.join('\n')}\n  }`;
}

/**
 * Add the `wrapConfig` import next to the file's existing imports — after the
 * last complete single-line `import ... from '...'` (or side-effect import), so
 * the two land together. Falls back to prepending when the head has no import
 * the insertion can safely anchor to (e.g. only multi-line imports). `code` is
 * `head` with its comments blanked, so an import inside a comment is no anchor.
 */
function withReporterImport(head: string, code: string): string {
  const importLine = /^import\b.*$/gm;
  let insertAt = -1;
  let match: RegExpExecArray | null;
  while ((match = importLine.exec(code))) {
    const line = match[0];
    const complete = /from\s*['"][^'"]+['"]\s*;?\s*$/.test(line) || /^import\s+['"][^'"]+['"]\s*;?\s*$/.test(line);
    if (complete) insertAt = match.index + line.length;
  }
  if (insertAt === -1) return `${REPORTER_IMPORT}\n${head}`;
  return `${head.slice(0, insertAt)}\n${REPORTER_IMPORT}${head.slice(insertAt)}`;
}

/**
 * Wrap a Playwright config's `export default defineConfig(...)` with
 * `wrapConfig(...)` and add the import. Returns `already` when the reporter is
 * present, and `manual` (with the exact snippet in `detail`) when the config
 * uses a shape this cannot rewrite safely.
 */
export function wrapPlaywrightConfig(source: string, opts: WrapOptions): ConfigEdit {
  const code = withoutComments(source);
  if (/@piwitests\/reporter/.test(code)) {
    return { text: source, status: 'already', detail: 'Piwi reporter is already wired into the config' };
  }

  const match = /export\s+default\s+defineConfig\s*\(/.exec(code);
  if (!match) return { text: source, status: 'manual', detail: manualHint(opts) };

  const openParen = match.index + match[0].length - 1;
  const closeParen = matchClosingParen(source, openParen);
  const callStart = source.indexOf('defineConfig', match.index);
  if (closeParen === -1 || callStart === -1) return { text: source, status: 'manual', detail: manualHint(opts) };

  const callExpr = source.slice(callStart, closeParen + 1);
  let before = withReporterImport(source.slice(0, match.index), code.slice(0, match.index));
  const after = source.slice(closeParen + 1);
  if (before.length && !before.endsWith('\n')) before += '\n';

  const wrapped = `export default wrapConfig(\n  ${callExpr},\n  ${optionsLiteral(opts)},\n)`;
  const text = `${before}${wrapped}${after}`;
  return { text, status: 'updated', detail: 'Wrapped defineConfig(...) with wrapConfig(...) and added the import' };
}

/** Contents of the capture-fixtures file — identical for TS and JS projects. */
export function fixturesContents(): string {
  return [
    "import { test as base, expect } from '@playwright/test'",
    "import { piwiFixtures } from '@piwitests/reporter'",
    '',
    'export const test = base.extend(piwiFixtures)',
    'export { expect }',
    '',
  ].join('\n');
}

/**
 * Add each `KEY=value` line that is not already present. Existing keys are left
 * untouched (a value already set by the user is never overwritten), in each form
 * `@piwitests/core/dotenv` reads: `KEY=`, `KEY =` and `export KEY=`.
 */
export function upsertEnvKeys(
  existing: string,
  entries: ReadonlyArray<readonly [string, string]>,
): {
  text: string;
  added: string[];
} {
  let text = existing;
  const added: string[] = [];
  for (const [key, value] of entries) {
    if (new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, 'm').test(text)) continue;
    if (text.length && !text.endsWith('\n')) text += '\n';
    text += `${key}=${value}\n`;
    added.push(key);
  }
  return { text, added };
}

/**
 * Record `name` at `range` in a `package.json`'s `devDependencies`, sorted as the package managers sort them, for the
 * package manager to install later. The file keeps its indentation, line endings and final newline. `already` when it
 * lists `name` among its dependencies, `manual` when it is not a JSON object.
 */
export function recordDevDependency(
  source: string,
  name: string,
  range: string,
): { text: string; status: 'updated' | 'already' | 'manual' } {
  let pkg: unknown;
  try {
    pkg = JSON.parse(source);
  } catch {
    return { text: source, status: 'manual' };
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return { text: source, status: 'manual' };
  const record = pkg as Record<string, unknown>;
  const listed = (field: string): Record<string, unknown> => {
    const value = record[field];
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  };
  if (name in listed('dependencies') || name in listed('devDependencies')) return { text: source, status: 'already' };
  record.devDependencies = Object.fromEntries(
    Object.entries({ ...listed('devDependencies'), [name]: range }).sort(([a], [b]) => a.localeCompare(b, 'en')),
  );
  const indent = /^[ \t]+(?=")/m.exec(source)?.[0] ?? '  ';
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const text = JSON.stringify(record, null, indent).replace(/\n/g, eol) + (source.endsWith('\n') ? eol : '');
  return { text, status: 'updated' };
}

/** Ensure `entry` (default `.env`) appears in a `.gitignore`'s contents. */
export function ensureGitignoreEntry(existing: string, entry = '.env'): { text: string; added: boolean } {
  const present = existing.split(/\r?\n/).some((line) => line.trim() === entry);
  if (present) return { text: existing, added: false };
  let text = existing;
  if (text.length && !text.endsWith('\n')) text += '\n';
  text += `${entry}\n`;
  return { text, added: true };
}
