/**
 * The import graph of a folder's specs, for watch mode: the files a spec reaches through its imports, as Playwright's
 * loader resolves them. A module's imports are its `import` and `export … from` statements, its `import()` and
 * `require()` calls with a string, read from its text with comments left out. A specifier resolves as Node and
 * TypeScript resolve one: a relative path, with its extension or without (`.js` naming a `.ts` file too) or to a
 * folder's `index`, or a `paths` alias of the nearest `tsconfig.json` (its `extends` followed). A package, and any file
 * outside the folder or under a `node_modules`, is left out. Each module's imports are kept until it changes on disk
 * (its modification time and size) or `forget` names it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The extensions a specifier without one is tried with, in order. */
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

/** The TypeScript file an ESM specifier's JavaScript extension names. */
const SOURCE_OF: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

/** The modules read: past it a module's text is not read, and it imports nothing. */
const MAX_MODULE_BYTES = 2_000_000;

/** The `extends` a tsconfig follows, at most. */
const MAX_EXTENDS = 8;

/** What the graph reads from disk. */
export interface ImportGraphFs {
  readFile(file: string): string | null;
  /** A file's modification time and size; null when it is not a file. */
  stat(file: string): { mtimeMs: number; size: number } | null;
}

const diskFs: ImportGraphFs = {
  readFile(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  stat(file) {
    try {
      const stat = fs.statSync(file);
      return stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
    } catch {
      return null;
    }
  },
};

/**
 * The text of a module with its comments replaced by spaces, its strings and template literals kept: a specifier in a
 * comment is not an import.
 */
export function withoutComments(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      out += ' '.repeat(stop - i);
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) {
        if (text[j] === '\\') j++;
        else if (c !== '`' && text[j] === '\n') break;
        j++;
      }
      out += text.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** `from 'x'`, `import 'x'`, `import('x')`, `require('x')`: the specifier is the second group. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

/** The specifiers a module's text imports, in order, each once. */
export function importSpecifiers(text: string): string[] {
  const found = new Set<string>();
  for (const match of withoutComments(text).matchAll(SPECIFIER)) found.add(match[2]!);
  return [...found];
}

/** A tsconfig's `paths`, with the folder its targets are relative to. */
interface PathAliases {
  base: string;
  paths: Array<{ pattern: string; targets: string[] }>;
}

/** A JSON text with comments and trailing commas, as a tsconfig is written; null when it does not parse. */
function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(withoutComments(text).replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The folder a `paths` pattern's `*` matches in `specifier`; null when it does not match. */
function aliasMatch(pattern: string, specifier: string): string | null {
  const star = pattern.indexOf('*');
  if (star === -1) return pattern === specifier ? '' : null;
  const head = pattern.slice(0, star);
  const tail = pattern.slice(star + 1);
  if (specifier.length < head.length + tail.length) return null;
  if (!specifier.startsWith(head) || !specifier.endsWith(tail)) return null;
  return specifier.slice(head.length, specifier.length - tail.length);
}

/** Whether `file` is inside `folder` (or is it). */
function inside(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export class ImportGraph {
  private readonly fs: ImportGraphFs;
  /** Each module's resolved imports, with the modification time and size they were read at. */
  /** What was read of each module: its imports, and whether one of its own files did not resolve (`missing`). */
  private readonly modules = new Map<string, { mtimeMs: number; size: number; imports: string[]; missing: boolean }>();
  /** Each folder's aliases, from its nearest tsconfig; null for none. */
  private readonly aliases = new Map<string, PathAliases | null>();

  constructor(
    /** The folder the graph keeps to: a file outside it is left out. */
    readonly root: string,
    options: { fs?: ImportGraphFs } = {},
  ) {
    this.fs = options.fs ?? diskFs;
  }

  /** Forgets what was read of `file`: its imports, and every folder's aliases when it is a tsconfig. */
  forget(file: string): void {
    this.modules.delete(file);
    if (/^tsconfig.*\.json$/.test(path.basename(file))) this.aliases.clear();
  }

  /**
   * The files `file` imports, resolved, each once; none for a file that is not one. A module that imports a file of the
   * project not there yet is read again each time, so the file counts once it appears.
   */
  importsOf(file: string): string[] {
    const stat = this.fs.stat(file);
    if (!stat) {
      this.modules.delete(file);
      return [];
    }
    const kept = this.modules.get(file);
    if (kept && !kept.missing && kept.mtimeMs === stat.mtimeMs && kept.size === stat.size) return kept.imports;
    const text = stat.size > MAX_MODULE_BYTES ? null : this.fs.readFile(file);
    const imports = new Set<string>();
    let missing = false;
    for (const specifier of text ? importSpecifiers(text) : []) {
      const candidates = this.candidatesOf(specifier, path.dirname(file));
      const resolved = this.resolveCandidates(candidates);
      if (resolved && resolved !== file) imports.add(resolved);
      else if (!resolved && candidates.length) missing = true;
    }
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, imports: [...imports], missing };
    this.modules.set(file, entry);
    return entry.imports;
  }

  /** Every file `spec` reaches through its imports, itself included. */
  reach(spec: string): Set<string> {
    const seen = new Set<string>([spec]);
    const queue = [spec];
    while (queue.length) {
      for (const imported of this.importsOf(queue.pop()!)) {
        if (seen.has(imported)) continue;
        seen.add(imported);
        queue.push(imported);
      }
    }
    return seen;
  }

  /** The specs among `specs` that reach one of `changed`, in the order given. */
  affected(specs: readonly string[], changed: readonly string[]): string[] {
    if (!changed.length) return [];
    for (const file of changed) this.forget(file);
    const wanted = new Set(changed);
    return specs.filter((spec) => {
      for (const file of this.reach(spec)) if (wanted.has(file)) return true;
      return false;
    });
  }

  /** The file a specifier names from `from`; null for a package, and a file outside the root or in `node_modules`. */
  resolve(specifier: string, from: string): string | null {
    return this.resolveCandidates(this.candidatesOf(specifier, from));
  }

  /** The paths a specifier can name from `from`: none for a package. */
  private candidatesOf(specifier: string, from: string): string[] {
    const candidates: string[] = [];
    if (specifier.startsWith('./') || specifier.startsWith('../') || specifier === '.' || specifier === '..') {
      candidates.push(path.resolve(from, specifier));
    } else if (path.isAbsolute(specifier)) {
      candidates.push(specifier);
    } else {
      const aliases = this.aliasesFor(from);
      for (const { pattern, targets } of aliases?.paths ?? []) {
        const star = aliasMatch(pattern, specifier);
        if (star === null) continue;
        for (const target of targets) candidates.push(path.resolve(aliases!.base, target.replace('*', star)));
      }
    }
    return candidates;
  }

  /** The first of `candidates` that is a file of the project, outside `node_modules`. */
  private resolveCandidates(candidates: readonly string[]): string | null {
    for (const candidate of candidates) {
      const file = this.fileOf(candidate);
      if (file && inside(this.root, file) && !file.split(path.sep).includes('node_modules')) return file;
    }
    return null;
  }

  /** The file a path names: itself, its TypeScript source, with an extension, or its folder's `index`. */
  private fileOf(target: string): string | null {
    const ext = path.extname(target);
    const tried = [target];
    for (const source of SOURCE_OF[ext] ?? []) tried.push(target.slice(0, -ext.length) + source);
    for (const extension of EXTENSIONS) tried.push(target + extension);
    for (const extension of EXTENSIONS) tried.push(path.join(target, `index${extension}`));
    return tried.find((file) => this.fs.stat(file)) ?? null;
  }

  /** The aliases of the nearest tsconfig above `folder`, within the root. */
  private aliasesFor(folder: string): PathAliases | null {
    if (this.aliases.has(folder)) return this.aliases.get(folder)!;
    let found: PathAliases | null = null;
    const config = path.join(folder, 'tsconfig.json');
    if (this.fs.stat(config)) found = this.readAliases(config);
    else if (folder !== this.root && inside(this.root, folder) && path.dirname(folder) !== folder) {
      found = this.aliasesFor(path.dirname(folder));
    }
    this.aliases.set(folder, found);
    return found;
  }

  /** The `paths` of a tsconfig and those it extends, its own first; null when it has none. */
  private readAliases(config: string, depth = 0): PathAliases | null {
    const json = parseJsonc(this.fs.readFile(config) ?? '');
    if (!isRecord(json)) return null;
    const options = isRecord(json.compilerOptions) ? json.compilerOptions : {};
    const dir = path.dirname(config);
    if (isRecord(options.paths)) {
      const base = typeof options.baseUrl === 'string' ? path.resolve(dir, options.baseUrl) : dir;
      const paths = Object.entries(options.paths).flatMap(([pattern, targets]) =>
        Array.isArray(targets) ? [{ pattern, targets: targets.filter((t): t is string => typeof t === 'string') }] : [],
      );
      return { base, paths };
    }
    if (typeof json.extends === 'string' && json.extends.startsWith('.') && depth < MAX_EXTENDS) {
      const parent = path.resolve(dir, json.extends);
      const file = parent.endsWith('.json') ? parent : `${parent}.json`;
      if (this.fs.stat(file)) return this.readAliases(file, depth + 1);
    }
    return null;
  }
}
