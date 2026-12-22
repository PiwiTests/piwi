/**
 * The deterministic edits `init` makes to a project: wrapping the Playwright
 * config, creating the capture-fixtures file, recording connection details
 * in `.env` / `.gitignore`, and recording the reporter in `package.json`.
 *
 * Every function here is pure — string in, string out — so the risky part
 * (rewriting someone's config) is unit-tested without touching disk, and the
 * command layer only owns reading and writing files. Each transform is
 * idempotent: running it against already-configured input reports `already`
 * rather than doubling anything up. An edited file keeps its line endings.
 */
import { quoteJsString } from '@piwitests/core/locator-chain';
import { PIWI_REPORTER_MODULE } from '../internal/support/reporter-entry.js';
import { escapeRegex } from '../internal/support/escape-regex.js';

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

const REPORTER_IMPORT = `import { wrapConfig } from '${PIWI_REPORTER_MODULE}'`;

/**
 * The manual step for a config `wrapPlaywrightConfig` cannot rewrite, with the options it would have written, in the
 * module system of `code`, the config without its comments.
 */
function manualHint(opts: WrapOptions, code: string): string {
  const options = optionsLiteral(opts).replace(/\s+/g, ' ');
  const commonJs = /\bmodule\s*\.\s*exports\b/.test(code) && !/^\s*(?:export|import)\b/m.test(code);
  const [importLine, exported] = commonJs
    ? [`const { wrapConfig } = require('${PIWI_REPORTER_MODULE}')`, 'module.exports =']
    : [REPORTER_IMPORT, 'export default'];
  return (
    'Could not find `export default defineConfig(...)`. Wrap your exported config by hand: ' +
    `${importLine}, then ${exported} wrapConfig(defineConfig({ ... }), ${options}).`
  );
}

/** Single-quote a value for embedding in a config literal. */
const quote = quoteJsString;

/** The line ending a file uses. */
function lineEnding(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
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

/** A config's source, its characters in their places in both. */
interface ReadSource {
  /** The source with its comments blanked. */
  code: string;
  /** The code alone: the comments, the strings, the text of the templates and the regex literals blanked. */
  bare: string;
}

/** Read a source apart: what is code, and what a parenthesis or a quote in a comment, a string or a regex is not. */
function readSource(src: string): ReadSource {
  let code = '';
  let bare = '';
  let at = 0;
  /** For each `${` being read, innermost last, the braces open within it. */
  const substitutions: number[] = [];
  const take = (end: number, kind: 'code' | 'text' | 'comment') => {
    const part = src.slice(at, end);
    const blank = part.replace(/[^\r\n]/g, ' ');
    code += kind === 'comment' ? blank : part;
    bare += kind === 'code' ? part : blank;
    at += part.length;
  };
  /** Take a template's text, up to the backtick that closes it or its next `${`. */
  const takeTemplate = (from: number) => {
    for (let i = from; i < src.length; i++) {
      if (src[i] === '\\') i++;
      else if (src[i] === '`') return take(i + 1, 'text');
      else if (src[i] === '$' && src[i + 1] === '{') {
        substitutions.push(0);
        return take(i + 2, 'text');
      }
    }
    take(src.length, 'text');
  };
  while (at < src.length) {
    const c = src[at]!;
    const comment = commentEnd(src, at);
    const regex = comment === -1 && c === '/' && startsRegex(code) ? regexEnd(src, at) : -1;
    const open = substitutions.length - 1;
    if (comment !== -1) take(comment, 'comment');
    else if (regex !== -1) take(regex, 'text');
    else if (c === '"' || c === "'") take(stringEnd(src, at), 'text');
    else if (c === '`') takeTemplate(at + 1);
    else if (c === '}' && substitutions[open] === 0) {
      substitutions.pop();
      takeTemplate(at + 1);
    } else {
      if (open >= 0 && (c === '{' || c === '}')) substitutions[open]! += c === '{' ? 1 : -1;
      take(at + 1, 'code');
    }
  }
  return { code, bare };
}

/** The index past the quote that closes the string opening at `start`, or the end of its line when none does. */
function stringEnd(src: string, start: number): number {
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === src[start]) return i + 1;
    else if (src[i] === '\n') return i;
  }
  return src.length;
}

/** Index of the `)` that closes the `(` at `openIndex` of a source's bare code, or -1 when none does. */
function matchClosingParen(bare: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < bare.length; i++) {
    if (bare[i] === '(') depth++;
    else if (bare[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** The words a regex literal follows, as an operator does; after any other word a `/` divides. */
const BEFORE_REGEX = /(?:^|[^.\w$])(?:return|typeof|case|in|of|do|else|delete|void|throw|new|instanceof|await|yield)$/;

/** Whether a `/` that opens no comment, after `before`, opens a regex literal rather than a division. */
function startsRegex(before: string): boolean {
  const trimmed = before.trimEnd();
  return trimmed === '' || '(,=:[!&|?{};+-*%<>~^'.includes(trimmed[trimmed.length - 1]!) || BEFORE_REGEX.test(trimmed);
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
 * `head` with its comments blanked, so an import inside a comment is no anchor; `eol` ends the line it adds.
 */
function withReporterImport(head: string, code: string, eol: string): string {
  const importLine = /^import\b.*$/gm;
  let insertAt = -1;
  let match: RegExpExecArray | null;
  while ((match = importLine.exec(code))) {
    const line = match[0];
    const complete = /from\s*['"][^'"]+['"]\s*;?\s*$/.test(line) || /^import\s+['"][^'"]+['"]\s*;?\s*$/.test(line);
    if (complete) insertAt = match.index + line.length;
  }
  if (insertAt === -1) return `${REPORTER_IMPORT}${eol}${head}`;
  return `${head.slice(0, insertAt)}${eol}${REPORTER_IMPORT}${head.slice(insertAt)}`;
}

/**
 * Wrap a Playwright config's `export default defineConfig(...)` with
 * `wrapConfig(...)` and add the import. Returns `already` when the reporter is
 * present, and `manual` (with the exact snippet in `detail`) when the config
 * uses a shape this cannot rewrite safely.
 */
export function wrapPlaywrightConfig(source: string, opts: WrapOptions): ConfigEdit {
  const { code, bare } = readSource(source);
  if (code.includes(PIWI_REPORTER_MODULE)) {
    return { text: source, status: 'already', detail: 'Piwi reporter is already wired into the config' };
  }

  const match = /export\s+default\s+(defineConfig\s*\()/.exec(bare);
  const openParen = match ? match.index + match[0].length - 1 : -1;
  const closeParen = match ? matchClosingParen(bare, openParen) : -1;
  if (!match || closeParen === -1) return { text: source, status: 'manual', detail: manualHint(opts, code) };

  const eol = lineEnding(source);
  const callStart = openParen + 1 - match[1]!.length;
  const callExpr = source.slice(callStart, closeParen + 1);
  let before = withReporterImport(source.slice(0, match.index), code.slice(0, match.index), eol);
  const after = source.slice(closeParen + 1);
  if (before.length && !before.endsWith('\n')) before += eol;

  const options = optionsLiteral(opts).replace(/\n/g, eol);
  const wrapped = ['export default wrapConfig(', `  ${callExpr},`, `  ${options},`, ')'].join(eol);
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
 * Add each `KEY=value` line that is not already present, in each form `@piwitests/core/dotenv` reads: `KEY=`, `KEY =`
 * and `export KEY=`. A key already set keeps its value, unless `replace` names it.
 */
export function upsertEnvKeys(
  existing: string,
  entries: ReadonlyArray<readonly [string, string]>,
  replace: ReadonlyArray<string> = [],
): {
  text: string;
  added: string[];
  replaced: string[];
} {
  const eol = lineEnding(existing);
  let text = existing;
  const added: string[] = [];
  const replaced: string[] = [];
  for (const [key, value] of entries) {
    const line = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${escapeRegex(key)}[ \\t]*=).*$`, 'gm');
    if (line.test(text)) {
      if (!replace.includes(key)) continue;
      const edited = text.replace(line, (_line, start: string) => `${start}${value}`);
      if (edited !== text) replaced.push(key);
      text = edited;
      continue;
    }
    if (text.length && !text.endsWith('\n')) text += eol;
    text += `${key}=${value}${eol}`;
    added.push(key);
  }
  return { text, added, replaced };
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
  const eol = lineEnding(source);
  const text = JSON.stringify(record, null, indent).replace(/\n/g, eol) + (source.endsWith('\n') ? eol : '');
  return { text, status: 'updated' };
}

/** Ensure `entry` (default `.env`) appears in a `.gitignore`'s contents. */
export function ensureGitignoreEntry(existing: string, entry = '.env'): { text: string; added: boolean } {
  const present = existing.split(/\r?\n/).some((line) => line.trim() === entry);
  if (present) return { text: existing, added: false };
  let text = existing;
  const eol = lineEnding(existing);
  if (text.length && !text.endsWith('\n')) text += eol;
  text += `${entry}${eol}`;
  return { text, added: true };
}
