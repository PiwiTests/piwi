/**
 * Code reach: the application source files whose functions ran during a test,
 * from V8's function coverage, read through a CDP session on the page.
 * Opt-in (`captureCodeReach`), Chromium-only; other browsers record nothing.
 *
 * The session keeps the debugger on for the test, every pause released at once, to
 * learn each parsed script's URL and V8 content hash, and reads a script's
 * source as soon as it is parsed, only for a version (URL and hash) the worker
 * has not resolved yet: a script seen in an earlier test is never read again.
 * Chromium reports no coverage for a document the page's main frame has left,
 * so the coverage is also read as each document is left: the debugger stops on
 * its `beforeunload`, from a listener the capture adds in an isolated world, and,
 * for a navigation the test starts (`goto`, `reload`, `goBack`, `goForward`), as
 * the call is about to run, heard through Playwright's in-process server
 * instrumentation: Chrome Headless Shell 160 and later stop at no
 * `beforeunload` of a navigation the browser starts. The reads add up: a test
 * that navigates reaches the files of every document it went through. An iframe's earlier documents stay covered, their sources read
 * before they go.
 *
 * Each covered script is resolved to original files in one of two ways:
 *
 * - a module served by path (Vite's `/src/components/Pay.vue`, `/@fs/<abs>`):
 *   the URL's path, tried against the code reach roots, when the file exists;
 *   the roots of the script's origin, or of its page's, come first.
 *   A Vite dev server's `base` (Nuxt's `/_nuxt/`), read from the address its
 *   `@vite/client` script loads from, is dropped from the path first.
 *   When the module has a source map (Vite serves one inline), only functions
 *   that map to its source count, not the hot-reload code the server adds;
 * - a bundle with a source map: the map named by the script's
 *   `sourceMappingURL` comment (inline, or fetched once per worker through the
 *   page's request context, 20 MB and 5 s at most), whose sources resolve
 *   against the roots.
 *
 * A file counts when a function starting in it ran, not counting a script's
 * top-level code. With `coverage.browser: 'lines'`, V8 records block coverage
 * (`detailed`, with call counts), each read's ran offsets added up per script
 * version, and each file also gets its executable lines and those that ran,
 * through the same map (`scriptLines` of `@piwitests/core/code-reach`).
 * Paths go out relative to the repository root; files outside it and under
 * `node_modules` are dropped, and so are the scripts React
 * evaluates in development to replay server component stacks
 * (`about://React/Server/…`), which stand for code that ran on the server. Decoded maps, resolved paths and the
 * length and line starts of the scripts they are read against are cached per worker by script URL, for the latest
 * version seen at that URL only, and for at most `MAX_CACHED_SCRIPTS` URLs, the least recently used going first.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { CDPSession, Page } from '@playwright/test';
import {
  executedOffsets,
  finalizeCodeReach,
  knownFunctionLines,
  reachedFunctionLines,
  scriptLines,
  scriptRan,
  scriptText,
  unionOffsets,
  type JsCoverageEntry,
  type OffsetRange,
  type ScriptText,
} from '@piwitests/core/code-reach';
import { normalizeLineRanges, type LineRange } from '@piwitests/core/coverage';
import {
  decodeDataUrl,
  decodeSourceMap,
  normalizeSourcePath,
  sourceMappingUrl,
  type SourceMapLookup,
} from '@piwitests/core/source-map';
import {
  browserCoverageInWorker,
  browserFunctionsInWorker,
  browserLinesInWorker,
  cssCoverageInWorker,
} from '../collect/coverage-settings.js';
import { internalCall, internalCallWithin } from './quiet-capture.js';
import { hookCall, inProcessImpl, serverInstrumentationOf } from './live-call-log.js';

/** Largest source map fetched, in bytes. */
const MAX_MAP_BYTES = 20 * 1024 * 1024;
const MAP_TIMEOUT_MS = 5000;
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|marko|html?)$/i;
/** Script URLs that stand for code run elsewhere: React's replayed server component stacks. */
const REPLAYED_SCRIPT = /^(?:about|rsc):/i;
/** Script URLs whose code counts for no file: dependencies and a Vite dev server's own client. */
const NEVER_REACHED = /\/node_modules\/|\/@vite\//;
/** Directories a served file is build output in, not source: a bundle there is resolved through its map. */
const BUILD_DIRS = /(?:^|\/)(?:dist|build|out|\.output|\.next|\.nuxt|\.svelte-kit|public|static|wwwroot)\//;

/** Where code reach resolves paths. */
export interface CodeReachRoots {
  /** Directories a module path or a map source is tried against, first match wins; the repository root is last. */
  roots: string[];
  /**
   * Directories tried before `roots` for the scripts an origin serves, or, when the script's own origin has none,
   * that a page at the origin loads: an application served by several dev servers (one per portal) resolves each
   * one's modules against its own directory.
   */
  byOrigin?: Map<string, string[]>;
  /** Paths go out relative to it. */
  repoRoot: string;
}

/** The `codeReachRoots` option: directories for every script, or directories per origin, `*` for the rest. */
export type CodeReachRootsOption = string[] | Record<string, string | string[]>;

/** Fetches a source map's text; null when it cannot. */
export type MapFetcher = (url: string) => Promise<string | null>;

/**
 * One covered script: its function coverage (one range per function), V8's
 * content hash, and its source, which is left out when the worker has already
 * resolved that version of the script.
 */
export interface CoveredScript extends JsCoverageEntry {
  /** V8's content hash of the script; without it, the version is a hash of `source`. */
  hash?: string;
  /** The address of the page's document as it parsed the script, whose origin's roots it falls back on. */
  pageUrl?: string;
  /** With block coverage, the offsets of the script that ran in any read. */
  executed?: OffsetRange[];
}

/**
 * What one script resolves to, cached per worker with the text its function offsets are read against (its length
 * and line starts, not the source itself).
 */
type ScriptResolution =
  | { kind: 'file'; file: string | null; lookup: SourceMapLookup | null; text: ScriptText | undefined }
  | { kind: 'map'; lookup: SourceMapLookup; files: Array<string | null | undefined>; text: ScriptText | undefined }
  | { kind: 'none' };

/**
 * Script and map URLs cached per worker at most: more than the modules a large application's dev server serves to
 * one page, so a test that navigates between its pages finds every script it has already resolved.
 */
export const MAX_CACHED_SCRIPTS = 4000;

/**
 * A per-worker cache holding, for each URL, the value of the latest version
 * (content hash) seen there only, and at most `MAX_CACHED_SCRIPTS` URLs: a dev
 * server that rebuilds between tests replaces its entries instead of adding.
 */
class LatestByUrl<T> {
  private readonly entries = new Map<string, { version: string; value: T }>();

  get(url: string, version: string): T | undefined {
    const entry = this.entries.get(url);
    if (!entry || entry.version !== version) return undefined;
    this.entries.delete(url);
    this.entries.set(url, entry);
    return entry.value;
  }

  set(url: string, version: string, value: T): void {
    this.entries.delete(url);
    this.entries.set(url, { version, value });
    if (this.entries.size > MAX_CACHED_SCRIPTS) this.entries.delete(this.entries.keys().next().value!);
  }

  clear(): void {
    this.entries.clear();
  }
}

const scriptCache = new LatestByUrl<ScriptResolution>();
const mapCache = new LatestByUrl<Promise<SourceMapLookup | null>>();
let cachedRepoRoot: { from: string; root: string } | null = null;

/** The repository root above `from` (`git rev-parse --show-toplevel`, once per worker); `from` when not in a repository. */
export function repositoryRoot(from: string): string {
  if (cachedRepoRoot?.from === from) return cachedRepoRoot.root;
  let root = from;
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: from,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Not a git checkout: paths are relative to `from`.
  }
  cachedRepoRoot = { from, root: path.resolve(root) };
  return cachedRepoRoot.root;
}

/**
 * The roots for a test: `codeReachRoots` when set (an array, or the `*` entry of
 * an object), else the Playwright config's directory; the repository root always
 * comes last, since bundlers name sources from the project root (Turbopack's
 * `[project]/`). An object's other keys are origins, each with the directories
 * tried first for its scripts. Relative directories resolve against the config's.
 */
export function codeReachRoots(configDir: string, configured: CodeReachRootsOption | null | undefined): CodeReachRoots {
  const repoRoot = repositoryRoot(configDir);
  const resolve = (dirs: string | string[] | undefined) =>
    (Array.isArray(dirs) ? dirs : dirs ? [dirs] : []).filter(Boolean).map((r) => path.resolve(configDir, r));
  const global = Array.isArray(configured) ? resolve(configured) : resolve(configured?.['*']);
  const byOrigin = new Map<string, string[]>();
  if (configured && !Array.isArray(configured)) {
    for (const [key, dirs] of Object.entries(configured)) {
      const origin = key === '*' ? null : originOf(key);
      const resolved = resolve(dirs);
      if (origin && resolved.length) byOrigin.set(origin, resolved);
    }
  }
  const roots = global.length ? global : [configDir];
  return { roots: [...new Set([...roots, repoRoot])], byOrigin, repoRoot };
}

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const origin = new URL(url).origin;
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/** The directories a script resolves against: its origin's, else its page's origin's, then the test's roots. */
export function scriptRoots(roots: CodeReachRoots, scriptUrl: string, pageUrl: string | undefined): string[] {
  if (!roots.byOrigin?.size) return roots.roots;
  const own = roots.byOrigin.get(originOf(scriptUrl) ?? '') ?? roots.byOrigin.get(originOf(pageUrl) ?? '');
  return own ? [...new Set([...own, ...roots.roots])] : roots.roots;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The existing file a source path names, absolute, or null. */
export function resolveSourcePath(source: string, roots: string[]): string | null {
  const normalized = normalizeSourcePath(source);
  if (!normalized || /(?:^|\/)node_modules\//.test(normalized)) return null;
  if (path.isAbsolute(normalized) && isFile(normalized)) return path.resolve(normalized);
  const relative = normalized.replace(/^\/+/, '');
  for (const root of roots) {
    const candidate = path.resolve(root, relative);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/** Vite dev servers' `base` paths by origin, from the address of their `@vite/client` script. */
type ViteBases = Map<string, string>;

function viteBases(entries: JsCoverageEntry[]): ViteBases {
  const bases: ViteBases = new Map();
  for (const entry of entries) {
    const match = /^(https?:\/\/[^/]+)(\/.*?)@vite\/client$/.exec(entry.url.replace(/[?#].*$/, ''));
    if (match && match[2] !== '/') bases.set(match[1]!, match[2]!);
  }
  return bases;
}

/** The source file a served module's URL names, when it exists and is not build output. */
function fileForUrl(url: string, roots: string[], bases: ViteBases): string | null {
  let pathname: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'file:') return null;
    pathname = parsed.pathname;
    const base = bases.get(parsed.origin);
    if (base && pathname.startsWith(base)) pathname = pathname.slice(base.length - 1);
  } catch {
    return null;
  }
  if (!SOURCE_EXTENSIONS.test(pathname) || pathname.startsWith('/@vite/') || pathname.includes('/node_modules/')) {
    return null;
  }
  const file = resolveSourcePath(pathname, roots);
  if (!file || BUILD_DIRS.test(file.replace(/\\/g, '/'))) return null;
  return file;
}

export function relativeToRepo(file: string, repoRoot: string): string {
  return path.relative(repoRoot, file).split(path.sep).join('/');
}

/** Query parameters a dev server adds to a module served as it is written: cache stamps, an import marker. */
const SERVED_AS_WRITTEN_PARAMS = new Set(['t', 'v', 'import']);

/**
 * Whether a module served by path is the file as written, not a part of it the server generates (a component's
 * style block, `App.vue?vue&type=style&index=0&lang.css`): its URL has no query but the server's cache stamps.
 */
function servedAsWritten(url: string): boolean {
  try {
    return [...new URL(url).searchParams.keys()].every((key) => SERVED_AS_WRITTEN_PARAMS.has(key));
  } catch {
    return false;
  }
}

/** A script's version: V8's content hash when known, else a hash of its source. */
function scriptVersion(entry: CoveredScript): string {
  return (
    entry.hash ??
    crypto
      .createHash('sha1')
      .update(entry.source ?? '')
      .digest('hex')
  );
}

async function loadMap(entry: CoveredScript, fetchMap: MapFetcher): Promise<SourceMapLookup | null> {
  const ref = entry.source ? sourceMappingUrl(entry.source) : null;
  if (!ref) return null;
  if (ref.startsWith('data:')) {
    const text = decodeDataUrl(ref);
    return text ? parseMap(text) : null;
  }
  let absolute: string;
  try {
    absolute = new URL(ref, entry.url).href;
  } catch {
    return null;
  }
  // Versioned by the script's content: a rebuilt bundle keeps its map's URL but not its mappings.
  const version = scriptVersion(entry);
  let pending = mapCache.get(absolute, version);
  if (!pending) {
    pending = fetchMap(absolute).then((text) => (text ? parseMap(text) : null));
    mapCache.set(absolute, version, pending);
  }
  return pending;
}

function parseMap(text: string): SourceMapLookup | null {
  try {
    return decodeSourceMap(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Resolve a script, from the cache when the worker has resolved its version.
 * A resolution is cached only when the script's source was read: without it,
 * the URL is all there is to go on.
 */
async function resolveScript(
  entry: CoveredScript,
  roots: string[],
  bases: ViteBases,
  fetchMap: MapFetcher,
): Promise<ScriptResolution> {
  const version = scriptVersion(entry);
  const cached = scriptCache.get(entry.url, version);
  if (cached) return cached;
  const file = fileForUrl(entry.url, roots, bases);
  const lookup = await loadMap(entry, fetchMap);
  let resolution: ScriptResolution;
  // At line granularity, a module read without a map keeps where each line's code is, one read through a map the code
  // under each of the map's segments.
  const lines = browserLinesInWorker();
  const code = !!file && !lookup && lines && servedAsWritten(entry.url);
  const text = entry.source === undefined ? undefined : scriptText(entry.source, { code, map: lines ? lookup : null });
  if (file) resolution = { kind: 'file', file, lookup, text };
  else resolution = lookup ? { kind: 'map', lookup, files: [], text } : { kind: 'none' };
  if (text) scriptCache.set(entry.url, version, resolution);
  return resolution;
}

/** The text a script's offsets are read against: its resolution's, else its own source's. */
function textOf(entry: CoveredScript, resolution: { text: ScriptText | undefined }): ScriptText | undefined {
  return resolution.text ?? (entry.source === undefined ? undefined : scriptText(entry.source));
}

/**
 * The repository-relative files the covered scripts reached, sorted and capped.
 * A script whose own origin has no roots takes those of its page's origin: the
 * page's address as it parsed the script, else `pageUrl`.
 */
export async function resolveCodeReach(
  entries: CoveredScript[],
  roots: CodeReachRoots,
  fetchMap: MapFetcher,
  pageUrl?: string,
): Promise<string[]> {
  return finalizeCodeReach((await resolveReach(entries, roots, fetchMap, pageUrl)).keys());
}

/** What the covered scripts of a test resolve to: the functions that ran, and every function V8 lists. */
export interface ResolvedFunctions {
  /** The files reached, repository-relative, each with the start and end line of every function that ran in it. */
  reached: Map<string, LineRange[]>;
  /**
   * With `known`, every file a covered script resolves to, with the start and end line of every function V8 lists
   * in it, run or not; empty otherwise.
   */
  known: Map<string, LineRange[]>;
  /**
   * With `lines`, every file a script with block coverage resolves to, with the lines that ran in it, its top-level
   * code's included, whether a function of it ran or not; empty otherwise.
   */
  lines: Map<string, LineRange[]>;
  /** With `lines`, the same files with their executable lines; empty otherwise. */
  executable: Map<string, LineRange[]>;
}

/**
 * The repository-relative files the covered scripts reached, each with the
 * start and end line of every function that ran in it (none when the lines are
 * not known: a script whose source was not read); with `known`, also every
 * function the scripts declare, run or not; with `lines`, the executable lines
 * of the files scripts with block coverage resolve to, and those that ran.
 */
export async function resolveCodeReachFunctions(
  entries: CoveredScript[],
  roots: CodeReachRoots,
  fetchMap: MapFetcher,
  pageUrl?: string,
  options: { known?: boolean; lines?: boolean } = {},
): Promise<ResolvedFunctions> {
  return resolveFunctions(entries, roots, fetchMap, pageUrl, options.known === true, options.lines === true);
}

/** The files the covered scripts reached, repository-relative, with the line ranges of their functions that ran. */
async function resolveReach(
  entries: CoveredScript[],
  roots: CodeReachRoots,
  fetchMap: MapFetcher,
  pageUrl: string | undefined,
): Promise<Map<string, LineRange[]>> {
  return (await resolveFunctions(entries, roots, fetchMap, pageUrl, false, false)).reached;
}

/**
 * The known function lines of a script version per original file, as last resolved, with the number of functions V8
 * listed then: V8 lists more of a script's functions as it compiles them, and a larger list resolves again.
 */
const knownCache = new LatestByUrl<{ count: number; files: Map<string, LineRange[]> }>();

async function resolveFunctions(
  entries: CoveredScript[],
  roots: CodeReachRoots,
  fetchMap: MapFetcher,
  pageUrl: string | undefined,
  withKnown: boolean,
  withLines: boolean,
): Promise<ResolvedFunctions> {
  const files = new Map<string, LineRange[]>();
  const known = new Map<string, LineRange[]>();
  const lines = new Map<string, LineRange[]>();
  const executable = new Map<string, LineRange[]>();
  const addLines = (into: Map<string, LineRange[]>, file: string, ranges: LineRange[]) => {
    const path = relativeToRepo(file, roots.repoRoot);
    into.set(path, normalizeLineRanges([...(into.get(path) ?? []), ...ranges]));
  };
  const addTo = (into: Map<string, LineRange[]>, file: string, functions: LineRange[]) => {
    const path = relativeToRepo(file, roots.repoRoot);
    const listed = into.get(path);
    if (listed) listed.push(...functions);
    else into.set(path, [...functions]);
  };
  const add = (file: string, functions: LineRange[]) => addTo(files, file, functions);
  const bases = viteBases(entries);
  const scripts = entries.filter((entry) => entry.url && entry.functions?.length && !REPLAYED_SCRIPT.test(entry.url));
  // Every script is looked up before the first is resolved: caching one may evict another this test still needs.
  const cached = scripts.map((entry) => scriptCache.get(entry.url, scriptVersion(entry)));
  for (const [i, covered] of scripts.entries()) {
    const dirs = scriptRoots(roots, covered.url, covered.pageUrl ?? pageUrl);
    const resolution = cached[i] ?? (await resolveScript(covered, dirs, bases, fetchMap));
    /** The file a map's source resolves to, resolved once per script version. */
    const mapFile = (resolved: Extract<ScriptResolution, { kind: 'map' }>, index: number): string | null => {
      if (resolved.files[index] === undefined) {
        const source = resolved.lookup.sources[index] ?? '';
        let absolute = resolveSourcePath(source, dirs);
        // A source relative to the map: resolve it as a URL path, then against the roots.
        if (!absolute && !/^[a-z][\w+.-]*:/i.test(source)) {
          try {
            absolute = fileForUrl(new URL(source, covered.url).href, dirs, bases);
          } catch {
            absolute = null;
          }
        }
        resolved.files[index] = absolute;
      }
      return resolved.files[index] ?? null;
    };
    if (resolution.kind === 'file') {
      if (!resolution.file) continue;
      const text = textOf(covered, resolution);
      if (resolution.lookup) {
        // A module with its own map counts for the functions that map to its source, at the lines they map to.
        const reached = reachedFunctionLines(covered, resolution.lookup, text);
        if (reached.size > 0) add(resolution.file, [...reached.values()].flat());
      } else if (scriptRan(covered, text)) {
        add(resolution.file, reachedFunctionLines(covered, null, text).get(-1) ?? []);
      }
    } else if (resolution.kind === 'map') {
      for (const [index, functions] of reachedFunctionLines(covered, resolution.lookup, textOf(covered, resolution))) {
        const file = mapFile(resolution, index);
        if (file) add(file, functions);
      }
    }
    // A module with no map counts its own lines only when it is the file as written.
    const ownLines =
      resolution.kind === 'map' ||
      (resolution.kind === 'file' && (!!resolution.lookup || servedAsWritten(covered.url)));
    if (withLines && covered.executed && resolution.kind !== 'none' && ownLines) {
      const text = textOf(covered, resolution);
      const lookup = resolution.lookup;
      for (const [index, sourceLines] of scriptLines(covered, covered.executed, lookup, text)) {
        // A module's own map names the module itself; a bundle's, the sources it was built from.
        const file = resolution.kind === 'file' ? resolution.file : mapFile(resolution, index);
        if (!file) continue;
        addLines(executable, file, sourceLines.executable);
        addLines(lines, file, sourceLines.lines);
      }
    }
    if (!withKnown || resolution.kind === 'none') continue;
    const version = scriptVersion(covered);
    let listed = knownCache.get(covered.url, version);
    if (!listed || listed.count < covered.functions.length) {
      const byFile = new Map<string, LineRange[]>();
      const text = textOf(covered, resolution);
      if (resolution.kind === 'file' && resolution.file) {
        const lines = knownFunctionLines(covered, resolution.lookup, text);
        const all = resolution.lookup ? [...lines.values()].flat() : (lines.get(-1) ?? []);
        if (all.length > 0) byFile.set(resolution.file, all);
      } else if (resolution.kind === 'map') {
        for (const [index, functions] of knownFunctionLines(covered, resolution.lookup, text)) {
          const file = mapFile(resolution, index);
          if (file) byFile.set(file, [...(byFile.get(file) ?? []), ...functions]);
        }
      }
      listed = { count: covered.functions.length, files: byFile };
      knownCache.set(covered.url, version, listed);
    }
    for (const [file, functions] of listed.files) addTo(known, file, functions);
  }
  return { reached: files, known, lines, executable };
}

/** A map fetcher through the page's request context, bounded in size and time. */
export function pageMapFetcher(page: Page): MapFetcher {
  return async (url) => {
    try {
      const response = await internalCall(page, () => page.request.get(url, { timeout: MAP_TIMEOUT_MS }));
      if (!response.ok()) return null;
      const length = Number(response.headers()['content-length'] ?? 0);
      if (length > MAX_MAP_BYTES) return null;
      const body = await response.body();
      return body.length > MAX_MAP_BYTES ? null : body.toString('utf-8');
    } catch {
      return null;
    }
  };
}

/** Whether a page runs in Chromium, the only browser with JavaScript coverage. */
function isChromiumPage(page: Page): boolean {
  try {
    return page.context().browser()?.browserType().name() === 'chromium';
  } catch {
    return false;
  }
}

/** A script the page parsed: its URL, V8's content hash, and the address of the page's document then. */
export interface ParsedScript {
  url: string;
  hash: string;
  pageUrl?: string;
}

/** One script's function coverage, as `Profiler.takePreciseCoverage` reports it. */
export interface ScriptCoverage {
  scriptId: string;
  functions: CoveredScript['functions'];
}

/** What ran in one version of a script since a capture started, its reads merged. */
export interface RanScript {
  script: ParsedScript;
  functions: CoveredScript['functions'];
  /** The functions above by their range, for the next read to merge into. */
  byRange: Map<string, CoveredScript['functions'][number]>;
  /** With block coverage, the offsets that ran in any read. */
  executed?: OffsetRange[];
}

/** A style sheet a page added while the capture ran, as `CSS.styleSheetAdded` describes it. */
export interface CapturedSheet {
  /** The address it was loaded from, or the page's for a `<style>` element. */
  sourceURL: string;
  sourceMapURL?: string;
  isInline: boolean;
  isConstructed?: boolean;
  /** Where its text starts in the file that holds it, 0-based: a `<style>` element's place in its page. */
  startLine: number;
  /** Its owner element's `data-vite-dev-id`: the file a Vite dev server injected it from. */
  devId?: string;
  /** The address of the page's document as it added the sheet. */
  pageUrl?: string;
  /** Its text, read as it was added; undefined when it could not be read. */
  text?: string;
  /** The ranges of its rules that matched an element, as offsets in its text, each once. */
  used: Map<string, { startOffset: number; endOffset: number }>;
}

/** The CSS rule usage running on one page, beside its JavaScript coverage, with `coverage.css: 'rules'`. */
interface CssCapture {
  /** The sheets added since the capture started, by style sheet id. */
  sheets: Map<string, CapturedSheet>;
  /** The reads of the sheets' text and owner, still running. */
  reading: Set<Promise<void>>;
}

/** The function coverage running on one page, through its own CDP session. */
interface CoverageCapture {
  cdp: CDPSession;
  /** Whether it records JavaScript: off when only the style sheets record. */
  js: boolean;
  /** The style sheets' rule usage, with `coverage.css: 'rules'`. */
  css: CssCapture | null;
  /** The scripts parsed since the capture started, by script id. */
  scripts: Map<string, ParsedScript>;
  /** The sources read, by script version; a failed read is dropped, so a later parse of that version reads again. */
  sources: Map<string, Promise<string | null>>;
  /** What ran since the capture started, by script version: each read is merged in as it arrives. */
  ran: Map<string, RanScript>;
  /** Whether the functions that did not run are kept too, for `coverage.browser: 'functions'` and `'lines'`. */
  keepIdle: boolean;
  /** Whether V8 records block coverage, whose ran offsets are kept, for `coverage.browser: 'lines'`. */
  blocks: boolean;
  /** The reads taken as documents were left, not merged yet. */
  reading: Set<Promise<void>>;
  /** The address of the page's current document. */
  pageUrl: string;
  /** Stops hearing the page's navigation calls (`hearLeavingCalls`). */
  unhear: () => void;
}

const captures = new WeakMap<Page, CoverageCapture>();

/** The isolated world the capture marks each document from, out of the page's reach. */
const MARK_WORLD = 'piwi-code-reach';

/**
 * A `beforeunload` listener that does nothing: the debugger pauses on it as its
 * document is being left, while the document is still there, and the coverage is
 * read during the pause. A command sent once the navigation started would only
 * reach the next document.
 */
const MARK_FUNCTION = 'piwiCodeReachMark';
const MARK_SOURCE = `addEventListener('beforeunload', function ${MARK_FUNCTION}() {});`;

/** The documents of each page that carry the mark, by loader id; a document keeps it from one test to the next. */
const markedDocuments = new WeakMap<Page, Set<string>>();

function marksOf(page: Page): Set<string> {
  let marks = markedDocuments.get(page);
  if (!marks) {
    marks = new Set();
    markedDocuments.set(page, marks);
  }
  return marks;
}

/** Mark the page's current document, unless it already carries the mark; best-effort. */
async function markCurrentDocument(page: Page, cdp: CDPSession): Promise<void> {
  try {
    const { frameTree } = await internalCall(page, () => cdp.send('Page.getFrameTree'));
    const marks = marksOf(page);
    if (marks.has(frameTree.frame.loaderId)) return;
    const world = await internalCall(page, () =>
      cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: MARK_WORLD }),
    );
    await internalCall(page, () =>
      cdp.send('Runtime.evaluate', { expression: MARK_SOURCE, contextId: world.executionContextId }),
    );
    marks.add(frameTree.frame.loaderId);
  } catch {
    // The document stays unmarked: what it ran is read when the capture stops, if it is still there.
  }
}

/**
 * Release every pause: the debugger runs only to learn the scripts and to stop
 * as a document is left, when the coverage is read first.
 */
function onPaused(
  page: Page,
  capture: CoverageCapture,
  event: { reason: string; data?: unknown; callFrames?: Array<{ functionName: string }> },
): void {
  // The page's own `beforeunload` listeners stop the debugger too: only the mark's stop reads.
  const leaving =
    event.reason === 'EventListener' &&
    (event.data as { eventName?: string } | undefined)?.eventName === 'listener:beforeunload' &&
    (event.callFrames?.[0]?.functionName ?? MARK_FUNCTION) === MARK_FUNCTION;
  // The page resumes only once the reads have answered.
  const read = leaving ? readLeftDocument(page, capture) : Promise.resolve();
  void read.finally(() => {
    internalCall(page, () => capture.cdp.send('Debugger.resume')).catch(() => {});
  });
}

/**
 * Read what the page's current document reached, while it is still there, and merge it against the page's scripts as
 * it knows them now. Settles once both reads answered, and the texts of its style sheets being read, `READ_WAIT_MS`
 * at most; never rejects.
 */
function readLeftDocument(page: Page, capture: CoverageCapture): Promise<void> {
  const css = capture.css;
  const read = Promise.all([
    capture.js ? readCoverage(page, capture.cdp) : Promise.resolve([]),
    css ? readCssUsage(page, capture.cdp, css).then(() => settledWithin(Promise.all(css.reading))) : Promise.resolve(),
  ]);
  const merging = read.then(([coverage]) =>
    mergeCoverageRead(capture.ran, capture.scripts, coverage, capture.keepIdle, capture.blocks),
  );
  capture.reading.add(merging);
  void merging.finally(() => capture.reading.delete(merging));
  return merging.catch(() => undefined);
}

/** Settles once `run` did, or `ms` passed (`READ_WAIT_MS` by default); never rejects. */
function settledWithin(run: Promise<unknown>, ms = READ_WAIT_MS): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    run.then(done, done);
  });
}

/** The calls that leave a page's document: its main frame's `goto`, and the page's `reload`, `goBack` and `goForward`. */
const LEAVING_CALLS = new Set(['goto', 'reload', 'goBack', 'goForward']);

/** How long a navigation call of the test waits for the read of the document it leaves, at most. */
const LEAVING_HOLD_MS = 3000;

/**
 * Read the page's document before a navigation call of the test leaves it (`LEAVING_CALLS`), as the call is about to
 * run, through the context's in-process server instrumentation: the listener holds the call until the reads answered,
 * `LEAVING_HOLD_MS` at most, and the reads go on after it. A no-op for a browser of another process, which has no
 * in-process server. It stops hearing as the page closes, or when what it returns is called; never throws.
 */
function hearLeavingCalls(page: Page, capture: CoverageCapture): () => void {
  const server = serverInstrumentationOf(page.context());
  const pageImpl = inProcessImpl(page);
  if (!server || !pageImpl) return () => undefined;
  const leavesPage = (target: unknown, method: string): boolean => {
    if (target === pageImpl) return method !== 'goto';
    const frame = target as { _page?: unknown; _parentFrame?: unknown } | null;
    return method === 'goto' && frame?._page === pageImpl && !frame._parentFrame;
  };
  const listener = {
    onBeforeCall: async (...args: unknown[]): Promise<void> => {
      let read: Promise<void> | null = null;
      try {
        const call = hookCall(args);
        if (!call || !LEAVING_CALLS.has(call.meta.method)) return;
        // Playwright 1.63 and later hand the hook the call's progress, then its object; an earlier one the object first.
        const target = call.meta === args[1] ? args[0] : args[1];
        if (captures.get(page) === capture && leavesPage(target, call.meta.method))
          read = readLeftDocument(page, capture);
      } catch {
        // A call is heard, or not, but never broken.
      }
      if (read) await settledWithin(read, LEAVING_HOLD_MS);
    },
  };
  try {
    server.instrumentation.addListener(listener, server.impl);
  } catch {
    return () => undefined;
  }
  let hearing = true;
  const stop = (): void => {
    if (!hearing) return;
    hearing = false;
    page.off('close', stop);
    try {
      server.instrumentation.removeListener(listener);
    } catch {
      // The context's server object went with it.
    }
  };
  page.once('close', stop);
  return stop;
}

function versionKey(url: string, hash: string): string {
  return `${hash} ${url}`;
}

/**
 * Record a parsed script, and read its source now, while its document is
 * still there, when the worker has not resolved this version of it yet.
 * Scripts without a URL (the page's inline handlers, Playwright's own
 * evaluations) are left out, and so are replayed server stacks. The source of a
 * dependency (`node_modules`, a dev server's own client) is never read: it counts
 * for no file.
 */
function onScriptParsed(
  page: Page,
  capture: CoverageCapture,
  event: { scriptId: string; url: string; hash: string },
): void {
  if (!capture.js || !event.url || REPLAYED_SCRIPT.test(event.url)) return;
  capture.scripts.set(event.scriptId, { url: event.url, hash: event.hash, pageUrl: capture.pageUrl });
  if (NEVER_REACHED.test(event.url)) return;
  const key = versionKey(event.url, event.hash);
  if (capture.sources.has(key) || scriptCache.get(event.url, event.hash)) return;
  const source: Promise<string | null> = internalCall(page, () =>
    capture.cdp.send('Debugger.getScriptSource', { scriptId: event.scriptId }),
  ).then(
    (response) => response.scriptSource,
    () => {
      if (capture.sources.get(key) === source) capture.sources.delete(key);
      return null;
    },
  );
  capture.sources.set(key, source);
}

/** How long the page stays paused on leaving a document while its coverage is read, at most, in ms. */
const READ_WAIT_MS = 5000;

/**
 * Read the coverage gathered since the last read: V8 resets what it reports at
 * each read. A read that does not answer in time counts as empty, and ends
 * there on a Playwright whose DevTools calls take a timeout.
 */
function readCoverage(page: Page, cdp: CDPSession): Promise<ScriptCoverage[]> {
  // A Playwright whose DevTools calls take a timeout reads it from a third argument; an older one ignores it.
  const timed = cdp as unknown as {
    send(
      method: 'Profiler.takePreciseCoverage',
      params: undefined,
      options: { timeout: number },
    ): Promise<{ result: unknown }>;
  };
  return internalCallWithin(page, READ_WAIT_MS, (options) =>
    timed.send('Profiler.takePreciseCoverage', undefined, options),
  ).then(
    (answer) => answer.result as ScriptCoverage[],
    () => [],
  );
}

/**
 * Record a style sheet the page added, and read its text and its owner's
 * `data-vite-dev-id` now, while its document is still there. A constructed
 * sheet (`adoptedStyleSheets`, CSS-in-JS) has no file and is left out.
 */
function onStyleSheetAdded(
  page: Page,
  cdp: CDPSession,
  css: CssCapture,
  pageUrl: string,
  header: {
    styleSheetId: string;
    sourceURL: string;
    sourceMapURL?: string;
    isInline: boolean;
    isConstructed?: boolean;
    startLine: number;
    ownerNode?: number;
  },
): void {
  if (header.isConstructed) return;
  const sheet: CapturedSheet = {
    sourceURL: header.sourceURL,
    ...(header.sourceMapURL ? { sourceMapURL: header.sourceMapURL } : {}),
    isInline: header.isInline,
    startLine: header.startLine,
    pageUrl,
    used: new Map(),
  };
  css.sheets.set(header.styleSheetId, sheet);
  const reading = (async () => {
    try {
      // A `<style>` element's sheet has no address of its own: its owner names the file a dev server injected.
      if (header.ownerNode !== undefined && !/\.css(?:[?#]|$)/i.test(header.sourceURL)) {
        const { node } = await internalCall(page, () =>
          cdp.send('DOM.describeNode', { backendNodeId: header.ownerNode! }),
        );
        const attributes = node.attributes ?? [];
        const at = attributes.indexOf('data-vite-dev-id');
        if (at >= 0 && typeof attributes[at + 1] === 'string') sheet.devId = attributes[at + 1];
      }
      // A dependency's sheet counts for no file: its text is never read.
      if (/\/node_modules\//.test(sheet.devId ?? header.sourceURL)) return;
      const { text } = await internalCall(page, () =>
        cdp.send('CSS.getStyleSheetText', { styleSheetId: header.styleSheetId }),
      );
      sheet.text = text;
    } catch {
      // The sheet counts for no file without its text.
    }
  })();
  css.reading.add(reading);
  void reading.finally(() => css.reading.delete(reading));
}

/** Add the rules that matched since the last read to their sheets: Chromium resets what it reports at each read. */
async function readCssUsage(page: Page, cdp: CDPSession, css: CssCapture): Promise<void> {
  try {
    const { coverage } = await internalCall(page, () => cdp.send('CSS.takeCoverageDelta'));
    for (const rule of coverage) {
      if (!rule.used) continue;
      css.sheets.get(rule.styleSheetId)?.used.set(`${rule.startOffset}:${rule.endOffset}`, {
        startOffset: rule.startOffset,
        endOffset: rule.endOffset,
      });
    }
  } catch {
    // The rules matched since the last read are lost.
  }
}

/**
 * Merge one coverage read into what a capture ran, by script version: a script
 * id is looked up in the scripts the page parsed as the read was taken, since a
 * renderer a cross-site navigation starts numbers its scripts afresh. With
 * `keepIdle`, every function V8 lists is kept, with a count above zero once any
 * read saw it run: V8 lists every function it knows at every read, and a later
 * read that saw it run raises the count of one an earlier read saw idle;
 * without, only the functions a read saw run. Functions keep the order of their
 * first read, so a script's top-level function stays its first, and keep their
 * whole range only. With `blocks`, the offsets each read saw run are added up
 * (`executedOffsets`): V8 counts afresh from each read.
 */
export function mergeCoverageRead(
  ran: Map<string, RanScript>,
  scripts: ReadonlyMap<string, ParsedScript>,
  read: readonly ScriptCoverage[],
  keepIdle = true,
  blocks = false,
): void {
  for (const covered of read) {
    const script = scripts.get(covered.scriptId);
    if (!script) continue;
    const key = versionKey(script.url, script.hash);
    let known = ran.get(key);
    if (!known) {
      known = { script, functions: [], byRange: new Map() };
      ran.set(key, known);
    }
    if (blocks) known.executed = unionOffsets(known.executed ?? [], executedOffsets(covered.functions));
    for (const fn of covered.functions) {
      const whole = fn.ranges[0];
      if (!whole) continue;
      if (!keepIdle && whole.count <= 0) continue;
      const range = `${whole.startOffset}:${whole.endOffset}`;
      const seen = known.byRange.get(range);
      if (seen) {
        if (whole.count > 0 && seen.ranges[0]!.count <= 0) seen.ranges[0]!.count = whole.count;
        continue;
      }
      const copy = { ...fn, ranges: [{ ...whole }] };
      known.byRange.set(range, copy);
      known.functions.push(copy);
    }
  }
}

async function detach(page: Page, cdp: CDPSession): Promise<void> {
  try {
    await internalCall(page, () => cdp.detach());
  } catch {
    // The page or its context is already gone, and the session with it.
  }
}

/**
 * Start function coverage on a page, with the debugger on to learn each
 * script's version and to stop as each document is left (its `beforeunload`,
 * from a listener the capture adds in an isolated world); false when the
 * browser has none or it fails.
 */
export async function startCodeReach(page: Page): Promise<boolean> {
  if (!isChromiumPage(page) || captures.has(page)) return false;
  // Scripts record unless only the style sheets are asked for.
  const withCss = cssCoverageInWorker();
  const js = browserCoverageInWorker() || !withCss;
  const blocks = js && browserLinesInWorker();
  let cdp: CDPSession | null = null;
  try {
    cdp = await internalCall(page, () => page.context().newCDPSession(page));
    const capture: CoverageCapture = {
      cdp,
      js,
      css: withCss ? { sheets: new Map(), reading: new Set() } : null,
      scripts: new Map(),
      sources: new Map(),
      ran: new Map(),
      keepIdle: browserFunctionsInWorker(),
      blocks,
      reading: new Set(),
      pageUrl: page.url(),
      unhear: () => undefined,
    };
    const marks = marksOf(page);
    cdp.on('Debugger.scriptParsed', (event) => onScriptParsed(page, capture, event));
    const css = capture.css;
    if (css)
      cdp.on('CSS.styleSheetAdded', (event) => onStyleSheetAdded(page, cdp!, css, capture.pageUrl, event.header));
    cdp.on('Debugger.paused', (event) => onPaused(page, capture, event));
    // A document the main frame commits while the capture runs gets the mark from the script added below.
    cdp.on('Page.frameNavigated', (event) => {
      if (event.frame.parentId) return;
      marks.add(event.frame.loaderId);
      capture.pageUrl = event.frame.url;
    });
    await internalCall(page, () =>
      Promise.all([
        capture.cdp.send('Debugger.enable'),
        ...(js
          ? [
              capture.cdp.send('Profiler.enable'),
              capture.cdp.send('Profiler.startPreciseCoverage', { callCount: blocks, detailed: blocks }),
            ]
          : []),
        // The style sheets' rule usage records nothing without the DOM and CSS domains. A failure there leaves the
        // scripts' coverage running.
        ...(css
          ? [
              capture.cdp
                .send('DOM.enable')
                .then(() => capture.cdp.send('CSS.enable'))
                .then(() => capture.cdp.send('CSS.startRuleUsageTracking'))
                .catch(() => {
                  capture.css = null;
                }),
            ]
          : []),
        capture.cdp.send('Page.enable'),
        capture.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: MARK_SOURCE, worldName: MARK_WORLD }),
        capture.cdp.send('DOMDebugger.setEventListenerBreakpoint', { eventName: 'beforeunload' }),
      ]),
    );
    await markCurrentDocument(page, capture.cdp);
    captures.set(page, capture);
    capture.unhear = hearLeavingCalls(page, capture);
    return true;
  } catch {
    if (cdp) await detach(page, cdp);
    return false;
  }
}

/**
 * Stop the page's coverage and return the scripts parsed since it started,
 * each with its functions and version; null when it cannot be read.
 */
export async function stopCodeReach(page: Page): Promise<CoveredScript[] | null> {
  return (await stopPageCoverage(page)).scripts;
}

/** What a page's capture recorded: its scripts (null when they cannot be read, or JavaScript is not recorded), and its sheets. */
export interface PageCoverage {
  scripts: CoveredScript[] | null;
  /** The style sheets the page added, each with its matched rules; empty unless `coverage.css: 'rules'`. */
  sheets: CapturedSheet[];
}

/** Stop the page's coverage and return what it recorded, scripts and style sheets. Never throws. */
export async function stopPageCoverage(page: Page): Promise<PageCoverage> {
  const capture = captures.get(page);
  if (!capture) return { scripts: null, sheets: [] };
  captures.delete(page);
  capture.unhear();
  const { cdp } = capture;
  const sheets = async (): Promise<CapturedSheet[]> => {
    if (!capture.css) return [];
    await readCssUsage(page, cdp, capture.css);
    await Promise.all(capture.css.reading);
    await internalCall(page, () => cdp.send('CSS.stopRuleUsageTracking')).catch(() => {});
    return [...capture.css.sheets.values()].filter((sheet) => sheet.used.size > 0 || sheet.text !== undefined);
  };
  const scripts = async (): Promise<CoveredScript[] | null> => {
    if (!capture.js) return null;
    const last = await internalCall(page, async () => {
      const taken = await cdp.send('Profiler.takePreciseCoverage');
      await cdp.send('Profiler.stopPreciseCoverage');
      return taken.result as ScriptCoverage[];
    });
    mergeCoverageRead(capture.ran, capture.scripts, last, capture.keepIdle, capture.blocks);
    const entries: CoveredScript[] = [];
    for (const [key, { script, functions, executed }] of capture.ran) {
      const entry: CoveredScript = { url: script.url, hash: script.hash, functions, pageUrl: script.pageUrl };
      if (executed) entry.executed = executed;
      const source = await capture.sources.get(key);
      if (source != null) entry.source = source;
      entries.push(entry);
    }
    return entries;
  };
  try {
    await Promise.all(capture.reading);
    const [read, styles] = await Promise.all([scripts().catch(() => null), sheets().catch(() => [])]);
    return { scripts: read, sheets: styles };
  } finally {
    await detach(page, cdp);
  }
}

/** Forget the per-worker caches (tests only). */
export function resetCodeReachCaches(): void {
  scriptCache.clear();
  mapCache.clear();
  knownCache.clear();
  cachedRepoRoot = null;
}
