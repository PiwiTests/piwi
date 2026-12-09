import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';
import { CUES_ENV, CUE_WAIT_MS, Cues } from '../lib/cues.mjs';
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

describe('the cues of the fix’s CI run', () => {
  test('name the variable and the longest wait the sample app reads', () => {
    assert.equal(CUES_ENV, SHOWCASE_CUES_ENV);
    assert.equal(CUE_WAIT_MS, SHOWCASE_CUE_WAIT_MS);
  });

  test('cost a run that names no folder nothing: the test goes on at once', async () => {
    assert.equal(await settled(showcaseCue('pause')), true);
  });

  test('hold the test at a cue until the showcase gives it', async () => {
    const cues = new Cues(path.join(root, 'held'));
    Object.assign(process.env, cues.env);
    assert.equal(cues.standing('pause'), false);
    const waiting = showcaseCue('pause');
    assert.equal(cues.standing('pause'), true, 'the test says it stands at the cue');
    assert.equal(await settled(waiting), false, 'the test waits');
    cues.give('pause');
    await waiting;
    assert.equal(cues.standing('watched'), false, 'another cue is its own');
  });

  test('let the test past a cue given before it came to it', async () => {
    const cues = new Cues(path.join(root, 'early'));
    Object.assign(process.env, cues.env);
    cues.give('watched');
    assert.equal(await settled(showcaseCue('watched')), true);
  });

  test('start from an empty folder, whatever an earlier run left', () => {
    const dir = path.join(root, 'again');
    new Cues(dir).give('pause');
    fs.writeFileSync(path.join(dir, 'pause.waiting'), '');
    assert.equal(new Cues(dir).standing('pause'), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});
