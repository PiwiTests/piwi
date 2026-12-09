import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';
import { CUE, CUES_ENV, CUE_WAIT_MS, Cues, WATCHED_TEST, callAfterCue } from '../lib/cues.mjs';
import { REPO_ROOT } from '../lib/workspace.mjs';
import {
  SHOWCASE_CUES_ENV,
  SHOWCASE_CUE_WAIT_MS,
  showcaseCue,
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
  test('are the showcase’s, and only those', () => {
    const called = ['shop-fixtures.ts', 'pages/checkout-page.ts', 'shop.spec.ts']
      .flatMap((file) => [...sample(file).matchAll(/showcaseCue\('([^']+)'\)/g)].map((match) => match[1]))
      .sort();
    assert.deepEqual(called, Object.values(CUE).sort());
  });

  test('hold the watched test alone at `watched`, by its title', () => {
    const fixtures = sample('shop-fixtures.ts');
    assert.match(
      fixtures,
      new RegExp(`testInfo\\.title === '${WATCHED_TEST}'\\) await showcaseCue\\('${CUE.watched}'\\)`),
    );
    assert.match(sample('shop.spec.ts'), new RegExp(`test\\('${WATCHED_TEST}'`));
  });

  test('stop the Pause at checkout’s first call, the fill of the name', () => {
    const source = sample('pages/checkout-page.ts');
    const { line, locator } = callAfterCue(source, CUE.pause);
    assert.equal(locator, "getByLabel('Full name')");
    assert.match(source.split('\n')[line - 1], /getByLabel\('Full name'\)\.fill\(/);
  });
});

describe('the call after a cue', () => {
  test('is the next line’s, with the locator it acts on', () => {
    const source = ['  async go() {', "    await showcaseCue('pause');", "    await this.page.getByText('A').click();"];
    assert.deepEqual(callAfterCue(source.join('\n'), 'pause'), { line: 3, locator: "getByText('A')" });
  });

  test('is none without the cue, and acts on no locator when the next line has none', () => {
    assert.equal(callAfterCue("await this.page.getByText('A').click();", 'pause'), null);
    assert.deepEqual(callAfterCue("await showcaseCue('pause');\nawait wait();", 'pause'), { line: 2, locator: null });
  });
});
