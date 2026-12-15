import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { folderConfig, listFolderTests, parseJsonListing } from '../src/json-listing';

const NODE_MODULES = path.join(__dirname, '..', '..', '..', 'node_modules');

let dir = '';

beforeAll(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-json-listing-')));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A project folder that resolves this repository's Playwright, with these files. */
function project(name: string, files: Record<string, string>): string {
  const root = path.join(dir, name);
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(NODE_MODULES, path.join(root, 'node_modules'), 'dir');
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe('the JSON listing', () => {
  test('reads each test once with its projects, describe blocks and tags, after what a config printed', () => {
    const report = {
      suites: [
        {
          title: 'tests/cart.spec.ts',
          file: 'tests/cart.spec.ts',
          line: 0,
          specs: [
            {
              title: 'adds',
              file: 'tests/cart.spec.ts',
              line: 3,
              column: 5,
              tags: ['smoke'],
              tests: [{ projectName: 'chromium' }, { projectName: 'firefox' }],
            },
          ],
          suites: [
            {
              title: 'checkout',
              line: 6,
              specs: [
                {
                  title: 'pays',
                  file: 'tests/cart.spec.ts',
                  line: 7,
                  column: 3,
                  tags: [],
                  tests: [{ projectName: 'chromium' }],
                },
              ],
            },
          ],
        },
      ],
      errors: [{ message: 'Error: boom\n  at x', location: { file: '/repo/tests/broken.spec.ts', line: 2 } }],
    };
    const listing = parseJsonListing(`{ config logged this\n${JSON.stringify(report, null, 2)}`);
    expect(listing).toEqual({
      tests: [
        {
          file: 'tests/cart.spec.ts',
          line: 3,
          column: 5,
          title: 'adds',
          suites: [],
          projects: ['chromium', 'firefox'],
          tags: ['@smoke'],
        },
        {
          file: 'tests/cart.spec.ts',
          line: 7,
          column: 3,
          title: 'pays',
          suites: [{ title: 'checkout', line: 6 }],
          projects: ['chromium'],
          tags: [],
        },
      ],
      errors: ['broken.spec.ts:2: Error: boom'],
    });
    expect(parseJsonListing('no report')).toBeNull();
  });

  test("lists a folder's tests with its own Playwright, and says so of a folder with no config", async () => {
    const root = project('listed', {
      'playwright.config.js': "module.exports = { testDir: 'tests', projects: [{ name: 'a' }, { name: 'b' }] };",
      'tests/one.spec.js': [
        "const { test } = require('@playwright/test');",
        "test('first @fast', async () => {});",
        "test.describe('group', () => {",
        "  test('second', { tag: '@slow' }, async () => {});",
        '});',
      ].join('\n'),
    });
    expect(folderConfig(root)).toBe(path.join(root, 'playwright.config.js'));
    const listing = await listFolderTests(root);
    expect(listing.errors).toEqual([]);
    expect(
      listing.tests.map((t) => [t.file, t.line, t.suites.map((s) => s.title), t.title, t.projects, t.tags]),
    ).toEqual([
      ['tests/one.spec.js', 2, [], 'first @fast', ['a', 'b'], ['@fast']],
      ['tests/one.spec.js', 4, ['group'], 'second', ['a', 'b'], ['@slow']],
    ]);
    await expect(listFolderTests(path.join(dir, 'missing'))).rejects.toThrow('No Playwright config in');
  }, 90_000);
});
