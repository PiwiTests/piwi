import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import { WATCHED_TEST } from '../lib/cues.mjs';
import { PAGE_OBJECT, REPO_ROOT, SPEC, firstCall, testLine } from '../lib/workspace.mjs';

/** A file of the sample app, which the shop's checkout copies. */
const sample = (file) => fs.readFileSync(path.join(REPO_ROOT, 'examples', 'sample-app', file), 'utf8');

describe('the shop’s code, as the checks read it', () => {
  test('places the watched test at its declaration in the spec', () => {
    const spec = sample(SPEC);
    const line = testLine(spec, WATCHED_TEST);
    assert.ok(line > 0);
    assert.match(spec.split('\n')[line - 1], new RegExp(`^\\s*test\\('${WATCHED_TEST}'`));
    assert.equal(testLine(spec, 'no such test'), 0);
  });

  test('finds the first call of `placeOrder`, the fill of the name, where the Pause stops it', () => {
    const source = sample(PAGE_OBJECT);
    const { line, locator } = firstCall(source, 'placeOrder');
    assert.equal(locator, "getByLabel('Full name')");
    assert.match(source.split('\n')[line - 1], /this\.page\.getByLabel\('Full name'\)\.fill\(/);
  });

  test('reads a method’s own calls alone, past a line that calls none', () => {
    const source = [
      'class Shop {',
      '  async open(): Promise<void> {',
      "    console.log('opening');",
      "    await this.page.getByRole('link', { name: 'Shop' }).click();",
      '  }',
      '',
      '  async idle(): Promise<void> {',
      '    await wait();',
      '  }',
      '',
      '  async after(): Promise<void> {',
      "    await this.page.getByText('A').click();",
      '  }',
      '}',
    ].join('\n');
    assert.deepEqual(firstCall(source, 'open'), { line: 4, locator: "getByRole('link', { name: 'Shop' })" });
    assert.equal(firstCall(source, 'idle'), null, 'never a call of the method after it');
    assert.equal(firstCall(source, 'missing'), null);
  });
});
