import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Gestures, contentOnScreen, lineGroups, lintLines, play } from '../lib/script.mjs';

describe('a page’s content on the screen', () => {
  // As Chromium told them on a 3840 × 2160 screen at scale 2, its toolbar 87 CSS pixels high.
  const window = { screenX: 0, screenY: 0, outerWidth: 1920, outerHeight: 1080 };

  test('at the browser’s scale, below its toolbar', () => {
    const content = contentOnScreen({ ...window, innerWidth: 1920, innerHeight: 993, dpr: 2 }, 2);
    assert.deepEqual(content, { x: 0, y: 174, width: 3840, height: 1986, dpr: 2 });
  });

  test('zoomed to 125 %, the same place on the screen, at 2.5 device pixels a CSS pixel', () => {
    const content = contentOnScreen({ ...window, innerWidth: 1536, innerHeight: 794, dpr: 2.5 }, 2);
    assert.deepEqual(content, { x: 0, y: 175, width: 3840, height: 1985, dpr: 2.5 });
  });

  test('a window placed on the screen, its page unzoomed', () => {
    const runs = { screenX: 1080, screenY: 540, outerWidth: 800, outerHeight: 500, innerWidth: 800, innerHeight: 500 };
    assert.deepEqual(contentOnScreen({ ...runs, dpr: 2 }, 2), { x: 2160, y: 1080, width: 1600, height: 1000, dpr: 2 });
  });
});

describe('a gesture’s point', () => {
  // VS Code's window, 1080 × 720 CSS pixels at scale 2, and an element whose box is `rect` in it.
  const vscode = {
    evaluate: async () => ({
      screenX: 0,
      screenY: 0,
      outerWidth: 1080,
      outerHeight: 720,
      innerWidth: 1080,
      innerHeight: 720,
      dpr: 2,
    }),
  };
  const pointOf = async (rect, options) => {
    const gestures = new Gestures({ windows: { vscode: () => vscode }, scale: 2 });
    const locator = { waitFor: async () => {}, boundingBox: async () => rect };
    await gestures.record('click', 'vscode', locator, {}, options);
    return gestures.log[0].point;
  };

  test('is the middle of an element inside the window', async () => {
    assert.deepEqual(await pointOf({ x: 100, y: 200, width: 40, height: 20 }), { x: 240, y: 420 });
  });

  test('is the middle of the part inside the window of an element that runs past it, as Playwright clicks', async () => {
    // An editor’s lines, scrolled far down: from 681 CSS pixels above the window to 391 into it, and past its right.
    assert.deepEqual(await pointOf({ x: 426, y: -681, width: 1198, height: 1072 }), { x: 1506, y: 391 });
  });

  test('is the given position in the element', async () => {
    assert.deepEqual(await pointOf({ x: 100, y: 200, width: 40, height: 20 }, { position: { x: 5, y: 6 } }), {
      x: 210,
      y: 412,
    });
  });
});

describe('the parts’ lint', () => {
  const played = (id, part) => ({ id, title: id, seconds: 10, lines: { en: ['A line.'] }, run: () => {}, part });
  const card = { id: 'title', title: 'Piwi', seconds: 4, lines: { en: ['Hello.'] } };

  test('passes a story whose first beat opens a part', () => {
    const part = { title: 'CI is red', what: 'The failure page names the locator that broke.' };
    assert.deepEqual(lintLines([card, played('a', part), played('b')]), []);
  });

  test('names a first beat that opens no part, and a part too long for the rail or its card', () => {
    const problems = lintLines([
      played('a'),
      played('b', { title: 'A part whose title runs on', what: 'Short.' }),
      played('c', { title: 'Short', what: 'x'.repeat(61) }),
    ]);
    assert.equal(problems.length, 3, problems.join('\n'));
    assert.match(problems[0], /^a: no part/);
    assert.match(problems[1], /^b: its part's title/);
    assert.match(problems[2], /^c: its part's line/);
  });
});

describe('a beat’s lines', () => {
  test('are said from its start up to its first moment, then each moment with the lines after it', () => {
    const groups = lineGroups(['A.', 'B.', { text: 'C.', at: 'stopped' }, 'D.', { text: 'E.', at: 'done' }]);
    assert.deepEqual(groups.start, ['A.', 'B.']);
    assert.deepEqual(
      [...groups.at],
      [
        ['stopped', ['C.', 'D.']],
        ['done', ['E.']],
      ],
    );
  });

  test('may all wait for a moment', () => {
    const groups = lineGroups([{ text: 'A.', at: 'now' }]);
    assert.deepEqual(groups.start, []);
    assert.deepEqual([...groups.at], [['now', ['A.']]]);
  });

  test('name a moment once', () => {
    const played = { id: 'b', title: 'B', seconds: 10, run: () => {}, part: { title: 'P', what: 'Short.' } };
    const problems = lintLines([
      {
        ...played,
        lines: {
          en: [
            { text: 'A.', at: 'x' },
            { text: 'B.', at: 'x' },
          ],
        },
      },
    ]);
    assert.deepEqual(problems, ['b: two lines are said at the moment "x"']);
  });
});

describe('a beat that fails', () => {
  test('past its budget, tells what it keeps when its run, still going, stops acting', async () => {
    let finish;
    const run = () => new Promise((resolve) => (finish = resolve));
    const beat = { id: 'slow', title: 'Slow', budget: 20, focus: [], lines: { en: ['A line.'] }, run };
    const kept = [];
    const outcomes = await play({
      beats: [beat],
      context: { gesture: {} },
      out: 'results',
      say: () => {},
      keep: async (b, dir, settled) => kept.push({ id: b.id, dir, settled }),
    });
    assert.equal(outcomes[0].outcome, 'failed');
    assert.match(outcomes[0].error, /past its budget/);
    assert.equal(kept.length, 1);
    let done = false;
    kept[0].settled.then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(done, false, 'not while the run goes on');
    finish();
    await kept[0].settled;
    assert.equal(done, true);
  });

  test('that throws, tells its run has stopped', async () => {
    const beat = {
      id: 'broken',
      title: 'Broken',
      budget: 1000,
      focus: [],
      lines: { en: ['A line.'] },
      run: () => {
        throw new Error('no such button');
      },
    };
    let settled = null;
    await play({
      beats: [beat],
      context: { gesture: {} },
      out: 'results',
      say: () => {},
      keep: async (_b, _dir, s) => {
        settled = s;
      },
    });
    await settled;
  });
});
