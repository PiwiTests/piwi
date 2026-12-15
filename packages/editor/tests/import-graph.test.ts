import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { ImportGraph, importSpecifiers, withoutComments } from '../src/import-graph';

let dir: string;

function write(file: string, text: string) {
  const at = path.join(dir, file);
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
  return at;
}

const at = (file: string) => path.join(dir, file);
const relative = (files: Iterable<string>) =>
  [...files].map((f) => path.relative(dir, f).split(path.sep).join('/')).sort();

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-import-graph-')));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the specifiers a module imports', () => {
  test('reads imports, re-exports, dynamic imports and require calls, each once, and none in a comment', () => {
    const text = [
      "import { test } from '@playwright/test';",
      "import type { Page } from './pages/page';",
      "import './setup';",
      "export * from './helpers';",
      "export { login } from './helpers';",
      "const data = await import('./data.json');",
      'const legacy = require("../legacy");',
      "// import { gone } from './commented';",
      "/* require('./also-commented') */",
      "const text = '// not a comment';",
      "const url = 'https://example.com/from';",
    ].join('\n');
    expect(importSpecifiers(text)).toEqual([
      '@playwright/test',
      './pages/page',
      './setup',
      './helpers',
      './data.json',
      '../legacy',
    ]);
  });

  test('keeps strings and template literals while comments go, lines kept in place', () => {
    const text = "const a = '/* kept */'; // gone\nconst b = `// kept`;/* gone\n too */";
    const out = withoutComments(text);
    expect(out).toContain("'/* kept */'");
    expect(out).toContain('`// kept`');
    expect(out).not.toContain('gone');
    expect(out.split('\n')).toHaveLength(text.split('\n').length);
  });
});

describe('the import graph', () => {
  test('follows relative imports with or without an extension, a .js naming a .ts file, and a folder index', () => {
    const spec = write(
      'e2e/login.spec.ts',
      "import { login } from './helpers/login.js';\nimport { pages } from '../pages';",
    );
    write('e2e/helpers/login.ts', "import { user } from './user';\nimport { expect } from '@playwright/test';");
    write('e2e/helpers/user.ts', 'export const user = 1;');
    write('pages/index.ts', "export * from './home.mjs';");
    write('pages/home.mts', 'export const home = 1;');
    const graph = new ImportGraph(dir);
    expect(relative(graph.reach(spec))).toEqual([
      'e2e/helpers/login.ts',
      'e2e/helpers/user.ts',
      'e2e/login.spec.ts',
      'pages/home.mts',
      'pages/index.ts',
    ]);
  });

  test('follows a paths alias of the tsconfig nearest each file, its extends followed, with comments and trailing commas', () => {
    write(
      'alias/tsconfig.base.json',
      '{\n  // the aliases\n  "compilerOptions": { "baseUrl": ".", "paths": { "@fixtures/*": ["support/*",], }, },\n}',
    );
    write('alias/tsconfig.json', '{ "extends": "./tsconfig.base" }');
    const spec = write('alias/tests/cart.spec.ts', "import { cart } from '@fixtures/cart';");
    write('alias/support/cart.ts', "import { money } from '@fixtures/money';");
    write('alias/support/money.ts', 'export const money = 1;');
    const graph = new ImportGraph(dir);
    expect(relative(graph.reach(spec))).toEqual([
      'alias/support/cart.ts',
      'alias/support/money.ts',
      'alias/tests/cart.spec.ts',
    ]);
  });

  test('leaves out packages, files outside the folder and files under node_modules', () => {
    const root = path.join(dir, 'kept');
    write('outside.ts', 'export const outside = 1;');
    write('kept/node_modules/lib/index.ts', 'export const lib = 1;');
    const spec = write('kept/a.spec.ts', "import '../outside';\nimport './node_modules/lib';\nimport 'left-pad';");
    expect(relative(new ImportGraph(root).reach(spec))).toEqual(['kept/a.spec.ts']);
  });

  test('names the specs that reach a changed file, and reads a module again once it changed', () => {
    const one = write('watch/one.spec.ts', "import { shared } from './shared';");
    const two = write('watch/two.spec.ts', "import { other } from './other';");
    const shared = write('watch/shared.ts', 'export const shared = 1;');
    const other = write('watch/other.ts', 'export const other = 1;');
    const graph = new ImportGraph(path.join(dir, 'watch'));
    expect(graph.affected([one, two], [shared])).toEqual([one]);
    expect(graph.affected([one, two], [two])).toEqual([two]);
    expect(graph.affected([one, two], [])).toEqual([]);
    fs.writeFileSync(other, "import { shared } from './shared';\nexport const other = 2;");
    expect(graph.affected([one, two], [other, shared])).toEqual([one, two]);
  });

  test('reaches a module the spec imported before it was there, once it appears', () => {
    const spec = write('later/a.spec.ts', "import { help } from './helpers';");
    const graph = new ImportGraph(path.join(dir, 'later'));
    expect(relative(graph.reach(spec))).toEqual(['later/a.spec.ts']);
    const helpers = write('later/helpers.ts', 'export const help = 1;');
    expect(graph.affected([spec], [helpers])).toEqual([spec]);
  });

  test('stops at an import cycle', () => {
    const spec = write('cycle/a.spec.ts', "import './b';");
    write('cycle/b.ts', "import './c';");
    write('cycle/c.ts', "import './b';\nimport './a.spec';");
    expect(relative(new ImportGraph(at('cycle')).reach(spec))).toEqual(['cycle/a.spec.ts', 'cycle/b.ts', 'cycle/c.ts']);
  });
});
