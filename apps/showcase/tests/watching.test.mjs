import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { laneLogProblems, pauseTaken, tileProblems } from '../lib/watching.mjs';

/**
 * A lane panel's log: an image every second through two tests, the calls it named and its filmstrip, then the run's
 * end, said as the view says it.
 */
function laneLog({
  frames = [],
  said = ['', 'The run ended.', 'The run passed: 3 tests.'],
  calls = ["At Click getByRole('link', { name: 'Cart' }) · shop.spec.ts:23", "At Fill getByLabel('City')"],
  strip = 4,
} = {}) {
  const shown = frames.length ? frames : Array.from({ length: 12 }, (_, i) => ({ t: 1000 * i, ended: i < 6 ? 0 : 1 }));
  const end = shown[shown.length - 1].t;
  return { frames: shown, calls, strip, statuses: said.map((text, i) => ({ t: end + i, text, ended: 2 })) };
}

describe('the dashboard’s live view of a CI run’s lane', () => {
  test('has no problem when images came through each test until the view said the run passed', () => {
    assert.deepEqual(laneLogProblems(laneLog()), []);
  });

  test('ended before the run, or never said the run passed', () => {
    assert.match(laneLogProblems(laneLog({ said: ['', 'The test ended.'] })).join('\n'), /never said how the run/);
    assert.match(laneLogProblems(laneLog({ said: ['', 'The test ended.'] })).join('\n'), /ended before the run/);
    const failed = laneLogProblems(laneLog({ said: ['', 'The run failed: 1 of 3 tests failed.'] }));
    assert.match(failed.join('\n'), /did not pass/);
  });

  test('showed no image, or none of a test of its lane, or none for a long while', () => {
    assert.match(laneLogProblems({ ...laneLog(), frames: [] }).join('\n'), /showed 0 images/);
    const firstTestOnly = Array.from({ length: 6 }, (_, i) => ({ t: 1000 * i, ended: 0 }));
    assert.match(laneLogProblems(laneLog({ frames: firstTestOnly })).join('\n'), /no image of the lane's test 2 of 2/);
    const paused = laneLog().frames.map((f, i) => ({ ...f, t: f.t + (i >= 6 ? 20_000 : 0) }));
    assert.match(laneLogProblems(laneLog({ frames: paused })).join('\n'), /no image for 21 s/);
  });

  test('froze before the run ended, though it showed each test', () => {
    const log = laneLog();
    const frozen = { ...log, statuses: log.statuses.map((status) => ({ ...status, t: status.t + 16_000 })) };
    assert.match(laneLogProblems(frozen).join('\n'), /no image for 16.001 s/);
  });

  test('watched a lane that ran a single test, through to the run’s end', () => {
    const one = Array.from({ length: 4 }, (_, i) => ({ t: 1000 * i, ended: 0 }));
    const statuses = [
      { t: 0, text: '', ended: 0 },
      { t: 4000, text: 'The run ended.', ended: 1 },
      { t: 4001, text: 'The run passed: 3 tests.', ended: 1 },
    ];
    assert.deepEqual(laneLogProblems({ ...laneLog(), frames: one, statuses }), []);
  });

  test('named no call under the image, or showed no filmstrip', () => {
    assert.match(laneLogProblems(laneLog({ calls: [''] })).join('\n'), /named 0 calls under the image/);
    assert.match(laneLogProblems(laneLog({ strip: 0 })).join('\n'), /no filmstrip/);
  });
});

describe('Watch all’s tiles of a CI run', () => {
  const title = 'places an order';
  const image = (t, label = 'Show worker 1 in full') => ({ t, src: `data:${t}`, label });
  const watched = (t) => image(t, `Show worker 2 in full: ${title}`);
  const problems = (tiles) => tileProblems({ tiles }, { test: title }).join('\n');

  test('have no problem when the watched test’s page changed, and another worker’s page showed once', () => {
    assert.equal(problems({ '0:0': [image(1)], '0:1': [image(1), watched(2)], '0:2': [] }), '');
  });

  test('showed the page of one worker alone, or of none', () => {
    assert.match(problems({ '0:0': [], '0:1': [watched(1), watched(2)], '0:2': [] }), /page of 1 of 3 workers/);
    assert.match(problems({}), /page of 0 of 0 workers/);
  });

  test('froze on the watched test’s first image, whatever the other workers showed', () => {
    const frozen = problems({ '0:0': [image(1), image(2), image(3)], '0:1': [watched(1)], '0:2': [image(4)] });
    assert.match(frozen, /showed 1 image of the page of "places an order" \(2 at least/);
  });

  test('named the watched test on no tile', () => {
    assert.match(problems({ '0:0': [image(1), image(2)], '0:1': [image(1), image(2)] }), /no tile .* named/);
  });
});

describe('a Pause a CI worker took', () => {
  /** A worker as the instance lists it, its pause state changed `seq` times. */
  const worker = (lane, seq, asked = false) => ({
    shard: null,
    worker: lane,
    slot: lane,
    pauseSeq: seq,
    ...(asked ? { pauseAsked: { by: 'Camille' } } : {}),
  });
  const before = [worker(0, 3), worker(1, 0)];

  test('is the worker’s once it said it took the Pause the instance sent it', () => {
    assert.deepEqual(pauseTaken(before, [worker(0, 3), worker(1, 2, true)]), worker(1, 2, true));
  });

  test('is none while the instance has only sent it, nor once the worker dropped it', () => {
    assert.equal(pauseTaken(before, [worker(0, 3), worker(1, 1, true)]), null, 'sent, not taken yet');
    assert.equal(pauseTaken(before, [worker(0, 3), worker(1, 2)]), null, 'dropped');
    assert.equal(pauseTaken(before, [worker(0, 4, true), worker(1, 0)]), null, 'another worker sent one, not taken');
  });
});
