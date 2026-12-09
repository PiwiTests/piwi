import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';
import { CUE, CUES_ENV, CUE_WAIT_MS, Cues, WATCHED_TEST } from '../lib/cues.mjs';
import { REPO_ROOT } from '../lib/workspace.mjs';
import {
  SHOWCASE_CUES_ENV,
  SHOWCASE_CUE_WAIT_MS,
  SHOWCASE_TEST,
  showcaseCue,
  showcaseFilms,
} from '../../../examples/sample-app/tests/showcase-cue.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'showcase-cues-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
afterEach(() => delete process.env[CUES_ENV]);

/** Whether `promise` has settled once the timers and I/O pending now ran. */
async function settled(promise) {
  const pending = Symbol('pending');
  return (await Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(pending), 20))])) !== pending;
}

/** The cues of a run in a new folder, named to the test's environment. */
function cuesAt(name) {
  const cues = new Cues(path.join(root, name));
  Object.assign(process.env, cues.env);
  return cues;
}

/** A file of the sample app's shop suite. */
const sample = (file) => fs.readFileSync(path.join(REPO_ROOT, 'examples', 'sample-app', 'tests', file), 'utf8');

/** The fixture `name` of the shop's fixtures, from its first line to the one that closes it. */
function fixture(name) {
  const lines = sample('shop-fixtures.ts').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`  ${name}: async `));
  if (start < 0) return '';
  const end = lines.findIndex((line, at) => at > start && /^ {2}\}/.test(line));
  return lines.slice(start, end + 1).join('\n');
}

/** Asserts `text` holds each of `parts`, in that order. */
function inOrder(text, ...parts) {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    assert.ok(at >= 0, `${JSON.stringify(part)} after ${JSON.stringify(text.slice(0, from).slice(-60))} in:\n${text}`);
    from = at + part.length;
  }
}

describe('the cues of the fix’s CI run', () => {
  test('name the variable and the longest wait the sample app reads', () => {
    assert.equal(CUES_ENV, SHOWCASE_CUES_ENV);
    assert.equal(CUE_WAIT_MS, SHOWCASE_CUE_WAIT_MS);
  });

  test('cost a run that names no folder nothing: the test goes on at once', async () => {
    assert.equal(await settled(showcaseCue(CUE.pause)), true);
  });

  test('hold the test at a cue until the showcase gives it, then leave nothing behind', async () => {
    const cues = cuesAt('held');
    assert.equal(cues.standing(CUE.pause), false);
    const waiting = showcaseCue(CUE.pause);
    assert.equal(cues.standing(CUE.pause), true, 'the test says it stands at the cue');
    assert.equal(await settled(waiting), false, 'the test waits');
    cues.give(CUE.pause);
    assert.equal(cues.standing(CUE.pause), false, 'a cue given is no longer stood at');
    await waiting;
    assert.deepEqual(fs.readdirSync(cues.dir), []);
  });

  test('let the test past a cue given before it came to it, once: a retried attempt waits again', async () => {
    const cues = cuesAt('early');
    cues.give(CUE.watched);
    assert.equal(await settled(showcaseCue(CUE.watched)), true);
    const retried = showcaseCue(CUE.watched);
    assert.equal(await settled(retried), false, 'the retried attempt waits for a cue of its own');
    cues.give(CUE.watched);
    await retried;
  });

  test('fail the test once the longest wait passed, no longer standing at the cue', async () => {
    const cues = cuesAt('late');
    await assert.rejects(showcaseCue(CUE.pause, 150), /gave no cue "pause" within 150 ms/);
    assert.equal(cues.standing(CUE.pause), false);
  });

  test('start from an empty folder, whatever an earlier run left', () => {
    const dir = path.join(root, 'again');
    new Cues(dir).give(CUE.pause);
    fs.writeFileSync(path.join(dir, 'pause.waiting'), '');
    assert.equal(new Cues(dir).standing(CUE.pause), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('the cues in the sample app’s shop suite', () => {
  test('are the showcase’s, called by the fixtures alone', () => {
    const calls = (file) => [...sample(file).matchAll(/showcaseCue\('([^']+)'\)/g)].map((match) => match[1]);
    assert.deepEqual(calls('shop-fixtures.ts').sort(), Object.values(CUE).sort());
    assert.deepEqual([...calls('pages/checkout-page.ts'), ...calls('shop.spec.ts')], []);
  });

  test('hold the filmed test alone, in the showcase’s run alone', () => {
    assert.equal(WATCHED_TEST, SHOWCASE_TEST);
    assert.equal(showcaseFilms(WATCHED_TEST), false, 'no folder named: any run but the showcase’s');
    cuesAt('films');
    assert.equal(showcaseFilms(WATCHED_TEST), true);
    assert.equal(showcaseFilms('adds products to the cart'), false);
  });

  test('hold the filmed test at `watched` once `signedIn`, which it asks for, shows the products', () => {
    inOrder(
      fixture('signedIn'),
      "await page.goto('/shop');",
      `if (showcaseFilms(testInfo.title)) await showcaseCue('${CUE.watched}');`,
      'await use();',
    );
    const declared = sample('shop.spec.ts').match(new RegExp(`test\\('${WATCHED_TEST}'.*`))?.[0] ?? '';
    inOrder(declared, 'async ({', 'signedIn', '})');
  });

  test('hold the filmed test at `pause` as `placeOrder` starts, which it calls on `checkoutPage`', () => {
    inOrder(
      fixture('checkoutPage'),
      'if (showcaseFilms(testInfo.title)) {',
      'checkoutPage.placeOrder = async (shipping) => {',
      `await showcaseCue('${CUE.pause}');`,
      'await placeOrder(shipping);',
      'await use(checkoutPage);',
    );
    const declared = sample('shop.spec.ts').match(new RegExp(`test\\('${WATCHED_TEST}'.*`))?.[0] ?? '';
    inOrder(declared, 'async ({', 'checkoutPage', '})');
    assert.match(sample('shop.spec.ts'), /await checkoutPage\.placeOrder\(shopper\);/);
  });
});
