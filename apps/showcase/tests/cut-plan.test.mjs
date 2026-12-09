import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { masterFrame } from '../lib/timeline.mjs';
import {
  AGENT,
  RAISE_PAINT_MS,
  STILL_END_MS,
  FAST,
  LOOK,
  PLATE_BAND,
  RAIL_BAND,
  SHEET,
  TITLE_BAR,
  agentPanel,
  partCardSeconds,
  partsOf,
  pieces,
  planCut,
  sheetLayout,
  world,
} from '../lib/cut-plan.mjs';

const WINDOWS = {
  vscode: { x: 0, y: 0, width: 2160, height: 1440 },
  dashboard: { x: 0, y: 174, width: 3840, height: 1986 },
  runs: { x: 2160, y: 1080, width: 1600, height: 1000 },
  'test-browser': { x: 2160, y: 174, width: 1600, height: 906 },
};

/** A take of one beat on the dashboard, a click at its start, between the two cards. */
const take = () => ({
  screen: { width: 3840, height: 2160, scale: 2 },
  windows: WINDOWS,
  master: { fps: 24 },
  flash: { t: 1000, box: { x: 0, y: 0, width: 10, height: 10 } },
  story: [
    { id: 'title', title: 'Piwi', card: true, seconds: 4, focus: ['card'], lines: ['Hello there.'] },
    { id: 'red-run', title: 'The red run', card: false, seconds: 10, focus: ['dashboard'], lines: ['A line.'] },
    { id: 'end', title: 'Get Piwi', card: true, seconds: 3, focus: ['card'], lines: ['Bye.'] },
  ],
  beats: [{ id: 'red-run', start: 2000, end: 12_000, lines: [{ text: 'A line.', start: 2000, ms: 867 }] }],
  gestures: [{ beat: 'red-run', kind: 'click', window: 'dashboard', t: 2050, act: 2950, point: { x: 800, y: 1400 } }],
  raises: [{ t: 1500, up: 'dashboard', window: 'dashboard' }],
  presence: [],
});

describe('a beat’s pace', () => {
  test('a quiet stretch past its limit plays fast, but for its ends', () => {
    const parts = pieces(0, 10_000, [
      [0, 1000],
      [9000, 10_000],
    ]);
    assert.deepEqual(parts, [
      { a: 0, b: 1000 + FAST.keepMs, rate: 1 },
      { a: 1000 + FAST.keepMs, b: 9000 - FAST.keepMs, rate: FAST.rate },
      { a: 9000 - FAST.keepMs, b: 10_000, rate: 1 },
    ]);
  });

  test('a short quiet stretch, and overlapping busy ones, play as they were', () => {
    const parts = pieces(0, 5000, [
      [0, 2000],
      [1500, 3000],
      [4000, 5000],
    ]);
    assert.deepEqual(parts, [{ a: 0, b: 5000, rate: 1 }]);
  });
});

describe('the stage’s world', () => {
  test('moves the right column off VS Code, and the Runs window off the test’s browser, with room for the bar', () => {
    const placed = world(WINDOWS);
    const vscode = placed.vscode.frame;
    const test = placed['test-browser'].frame;
    const runs = placed.runs.frame;
    assert.ok(test.x > vscode.x + vscode.width, 'a gap right of VS Code');
    assert.ok(runs.y > test.y + test.height, 'a gap under the test’s browser');
    assert.equal(placed.runs.content.y - runs.y, TITLE_BAR);
    assert.deepEqual(placed.runs.crop, WINDOWS.runs);
  });

  test('keeps VS Code’s own title bar, where Quick Open and the command palette drop', () => {
    assert.deepEqual(world(WINDOWS).vscode.crop, WINDOWS.vscode);
  });

  test('gives a test’s browser no beat reached its tile', () => {
    const { 'test-browser': missing, ...rest } = WINDOWS;
    assert.ok(missing);
    const { crop } = world(rest)['test-browser'];
    assert.deepEqual(crop, { x: 2160, y: 174, width: 1600, height: 906 });
  });
});

describe('the plan', () => {
  const plan = planCut(take(), { flashFrame: 24, frames: 10_000 });
  const beat = plan.segments.find((s) => s.id === 'red-run');
  const at = (t) => plan.frames[Math.round(t * 30)];

  test('is the title card, the beat, the end card, the beat’s quiet stretch fast', () => {
    assert.deepEqual(
      plan.segments.map((s) => [s.kind, s.id]),
      [
        ['card', 'title'],
        ['beat', 'red-run'],
        ['card', 'end'],
      ],
    );
    assert.equal(beat.start, 4);
    assert.ok(beat.end - beat.start < 10, `the beat lasts ${beat.end - beat.start} s of its 10`);
    assert.equal(plan.frames.length, Math.round(plan.duration * 30));
  });

  test('shows the master’s frames in order, the flash’s frame at the flash', () => {
    const frames = plan.frames.map((s) => s.frame);
    for (let i = 1; i < frames.length; i++) assert.ok(frames[i] >= frames[i - 1], `frame ${i} goes back`);
    // The flash is drawn half a frame before frame 24 shows it; the beat starts 1 s, 24 frames, after it.
    assert.equal(at(4).frame, 48);
    assert.equal(at(0).frame, 48, 'the title card holds the beat’s first frame');
  });

  test('shows the window whole for a click whose zoom it would leave at once', () => {
    // The zoom in, and back out 1.4 s after the click, are one move at most: the window whole.
    for (const t of [3, 5.1, 7.5]) assert.ok(at(t).scale < 0.5, `the dashboard whole at ${t} s (${at(t).scale})`);
    assert.equal(plan.moves.kept.length, 0);
    assert.ok(plan.moves.planned.length >= 2, 'the plan had the zoom in and out');
  });

  test('draws the pointer to the click, a ring as it clicks, and the window over the card’s fade', () => {
    assert.ok(at(5).pointer, 'the pointer');
    assert.equal(at(5.1).rings.length, 1);
    assert.deepEqual(
      at(1).cards.map((c) => c.id),
      ['title'],
    );
    assert.deepEqual(
      at(5).windows.map((w) => w.id),
      ['dashboard'],
    );
  });

  test('badges the fast stretch, and draws no rail without parts', () => {
    assert.equal(at(7).fast?.rate, FAST.rate);
    assert.equal(at(4.5).fast, null);
    assert.equal(at(5).rail, null);
  });

  test('refuses a master that ends before the take’s last beat', () => {
    assert.throws(() => planCut(take(), { flashFrame: 24, frames: 200 }), /its capture stopped early/);
    assert.doesNotThrow(() => planCut(take(), { flashFrame: 24, frames: 288 }));
  });

  test('refuses a take none of whose beats ended, or none of the beats asked for', () => {
    const failed = take();
    delete failed.beats[0].end;
    assert.throws(() => planCut(failed, { flashFrame: 24, frames: 10_000 }), /no beat of the take ended/);
    assert.throws(
      () => planCut(take(), { flashFrame: 24, frames: 10_000, only: ['paused'] }),
      /none of the beats paused ended in the take/,
    );
  });

  test('times the cues, the cards’ marked as such', () => {
    assert.deepEqual(
      plan.cues.map((c) => [c.text, c.card]),
      [
        ['Hello there.', true],
        ['A line.', false],
        ['Bye.', true],
      ],
    );
    const line = plan.cues[1];
    assert.equal(line.start, 4);
    assert.ok(Math.abs(line.end - (4 + 0.867 - 0.1)) < 1e-9);
  });
});

describe('the key strip', () => {
  const log = take();
  log.gestures.push(
    { beat: 'red-run', kind: 'key', window: 'dashboard', t: 2050, act: 2100, key: 'F9' },
    { beat: 'red-run', kind: 'command', window: 'dashboard', t: 9000, act: 9100, title: 'File: Save All' },
  );
  const plan = planCut(log, { flashFrame: 24, frames: 10_000 });
  const strips = plan.frames.map((f) => f.keys).filter(Boolean);

  test('stands above the subtitle’s band while a line is read, the burned subtitle under it', () => {
    const pressed = strips.filter((k) => k.caps.includes('F9'));
    assert.ok(pressed.length > 0, 'the key shows');
    assert.ok(pressed.every((k) => k.bottom > PLATE_BAND));
  });

  test('stays at the bottom with no line read', () => {
    const command = strips.filter((k) => k.label === 'File: Save All');
    assert.ok(command.length > 0, 'the command shows');
    assert.ok(command.every((k) => k.bottom === null));
  });
});

describe('a look', () => {
  const log = take();
  const box = { x: 1000, y: 800, width: 900, height: 160 };
  log.gestures.push({ beat: 'red-run', kind: 'look', window: 'dashboard', t: 4000, act: 4750, until: 8000, box });
  const plan = planCut(log, { flashFrame: 24, frames: 10_000 });
  const at = (t) => plan.frames[Math.round(t * 30)];
  // The beat plays as it was, from the cut's 4 s: a wall ms `w` is the cut's 4 + (w - 2000) / 1000.
  const cut = (w) => 4 + (w - 2000) / 1000;

  test('frames its box closely while it lasts, at the beat’s pace', () => {
    for (const w of [5000, 7900]) {
      assert.ok(at(cut(w)).scale > 0.95, `close at ${w} (${at(cut(w)).scale})`);
      assert.equal(at(cut(w)).fast, null, `not fast at ${w}`);
    }
    const view = at(cut(6000)).windows[0].frame;
    // The box's middle, moved by the dashboard's place on the stage, is in the middle of the output.
    const middle = { x: view.x + (box.x + box.width / 2) * at(cut(6000)).scale, y: 0 };
    assert.ok(Math.abs(middle.x - 960) < 1, `the box in the middle (${middle.x})`);
  });

  test('comes closer than the master’s own pixels, up to its upscale', () => {
    // The box, 900 master pixels wide with its margin, takes the output's 1920 at no more than `LOOK.upscale` a pixel.
    assert.ok(Math.abs(at(cut(6000)).scale - LOOK.upscale) < 1e-6, `${at(cut(6000)).scale}`);
    const wide = take();
    wide.gestures.push({ ...log.gestures.at(-1), box: { x: 400, y: 600, width: 2600, height: 160 } });
    const plan = planCut(wide, { flashFrame: 24, frames: 10_000 });
    const scale = plan.frames[Math.round(cut(6000) * 30)].scale;
    assert.ok(scale < 1 && scale > 0.45, `a wide box framed whole (${scale})`);
  });

  test('holds through a gesture in its window while it lasts, then moves back', () => {
    const inner = take();
    inner.gestures.push({ ...log.gestures.at(-1) });
    inner.gestures.push({
      beat: 'red-run',
      kind: 'click',
      window: 'dashboard',
      t: 6000,
      act: 6600,
      point: { x: 1400, y: 880 },
    });
    const plan = planCut(inner, { flashFrame: 24, frames: 10_000 });
    const scale = (w) => plan.frames[Math.round(cut(w) * 30)].scale;
    for (const w of [6500, 7500])
      assert.ok(Math.abs(scale(w) - LOOK.upscale) < 1e-6, `still close at ${w} (${scale(w)})`);
    assert.ok(scale(9500) < 0.5, `the dashboard whole after it (${scale(9500)})`);
  });

  test('moves back to the beat’s windows once it ends, and moves no pointer', () => {
    assert.ok(at(cut(9500)).scale < 0.5, `the dashboard whole after it (${at(cut(9500)).scale})`);
    assert.ok(plan.moves.kept.length >= 2, 'in and out');
  });

  test('of the agent’s chat frames its newest messages', () => {
    const chat = take();
    chat.story[1] = { ...chat.story[1], focus: ['vscode', 'agent'] };
    chat.raises = [{ t: 1500, up: 'tiles', window: 'vscode' }];
    chat.gestures = [
      { t: 3000, beat: 'red-run', kind: 'note', what: 'the agent', agent: { user: 'Finish it.' } },
      { t: 4000, beat: 'red-run', kind: 'look', window: 'agent', box: null, act: 4750, until: 8000 },
    ];
    const plan = planCut(chat, { flashFrame: 24, frames: 10_000 });
    const frame = plan.frames[Math.round(cut(7000) * 30)];
    const agent = frame.windows.find((w) => w.id === 'agent');
    assert.ok(agent, 'the chat is up');
    assert.ok(frame.scale > 0.65, `closer than the tiles whole (${frame.scale})`);
    assert.ok(agent.content.y + agent.content.height <= 1080 + 1, 'its bottom on screen, where the messages stack');
  });
});

describe('a raise', () => {
  const log = take();
  log.raises.push({ from: 6000, t: 6300, up: 'tiles', window: 'vscode' });
  const plan = planCut(log, { flashFrame: 24, frames: 10_000 });
  const frameOf = (w) => masterFrame(23.5 / 24 + (w - 1000) / 1000, { fps: 24 });
  const before = frameOf(6000 - 1000 / 24);
  const held = plan.frames.filter((f) => f.frame === before);

  test('holds the frame before it until its windows are painted, never one of the raise', () => {
    const after = frameOf(6300 + RAISE_PAINT_MS);
    assert.ok(!plan.frames.some((f) => f.frame > before && f.frame < after), 'no frame of the windows coming up');
    assert.ok(held.length >= 15, `held through the raise (${held.length} frames)`);
  });

  test('shows the layer below whole while it holds, and lets it go once the windows are painted', () => {
    const dashboard = (f) => f.windows.find((w) => w.id === 'dashboard')?.opacity ?? 0;
    assert.ok(
      held.every((f) => dashboard(f) === 1),
      'the dashboard whole over the held frames',
    );
    const next = plan.frames[plan.frames.indexOf(held.at(-1)) + 1];
    assert.ok(dashboard(next) < 1, 'then fading out');
  });
});

describe('a raise at a beat’s start', () => {
  /** The red run, then a beat in VS Code right after it, no part card between them, its tiles raised as it starts. */
  const log = take();
  const next = {
    id: 'in-editor',
    title: 'In the editor',
    card: false,
    seconds: 10,
    focus: ['vscode'],
    lines: ['Code.'],
  };
  log.story.splice(2, 0, next);
  log.beats.push({ id: 'in-editor', start: 12_002, end: 20_000, lines: [{ text: 'Code.', start: 12_002, ms: 733 }] });
  log.raises.push({ from: 12_005, t: 12_400, up: 'tiles', window: 'vscode' });
  const plan = planCut(log, { flashFrame: 24, frames: 10_000 });
  const frameOf = (w) => masterFrame(23.5 / 24 + (w - 1000) / 1000, { fps: 24 });

  test('holds the beat before it still, whose last frames show nothing of the raise', () => {
    const still = frameOf(12_000 - STILL_END_MS);
    const painted = frameOf(12_400 + RAISE_PAINT_MS);
    const between = plan.frames.filter((f) => f.frame > still && f.frame < painted).map((f) => f.frame);
    assert.deepEqual([...new Set(between)], [], 'no frame between the still and the windows painted');
    const segment = plan.segments.find((s) => s.id === 'in-editor');
    assert.equal(plan.frames[Math.round(segment.start * 30)].frame, still, 'the beat opens on the still');
  });
});

describe('two raises at a beat’s start', () => {
  /** The red run, then a beat in VS Code right after it, its tiles raised as it starts, the dashboard soon after. */
  const log = take();
  const next = {
    id: 'in-editor',
    title: 'In the editor',
    card: false,
    seconds: 10,
    focus: ['vscode'],
    lines: ['Code.'],
  };
  log.story.splice(2, 0, next);
  log.beats.push({ id: 'in-editor', start: 12_002, end: 20_000, lines: [{ text: 'Code.', start: 12_002, ms: 733 }] });
  log.raises.push(
    { from: 12_005, t: 12_010, up: 'tiles', window: 'vscode' },
    { from: 12_380, t: 12_390, up: 'dashboard', window: 'dashboard' },
  );
  const plan = planCut(log, { flashFrame: 24, frames: 10_000 });
  const frameOf = (w) => masterFrame(23.5 / 24 + (w - 1000) / 1000, { fps: 24 });

  test('hold the beat before still for the first alone, the second the frame before it', () => {
    const still = frameOf(12_000 - STILL_END_MS);
    const first = frameOf(12_010 + RAISE_PAINT_MS);
    const second = frameOf(12_380 - 1000 / 24);
    const between = plan.frames.filter((f) => f.frame >= first && f.frame <= second);
    assert.ok(between.length > 0, 'the first raise’s windows show until the second raise');
    assert.ok(
      between.every((f) => f.windows.some((w) => w.id === 'vscode')),
      'the tiles the first raised, not the layer before it',
    );
    const segment = plan.segments.find((s) => s.id === 'in-editor');
    const beat = plan.frames.filter((f) => f.t >= segment.start && f.t < segment.end).map((f) => f.frame);
    for (let i = 1; i < beat.length; i++) {
      assert.ok(beat[i] >= beat[i - 1], `frame ${i} of the beat goes back, to ${beat[i]} (the still is ${still})`);
    }
  });
});

describe('the parts', () => {
  const CI_IS_RED = { title: 'CI is red', what: 'A short line.' };
  const FIX_IT = { title: 'Fix it', what: 'Another short line.' };
  /** The take of one beat, then a second on the dashboard, each opening a part. */
  const parted = () => {
    const log = take();
    const fixed = { id: 'fixed', title: 'Fixed', card: false, seconds: 10, focus: ['dashboard'], lines: ['More.'] };
    log.story = [log.story[0], { ...log.story[1], part: CI_IS_RED }, { ...fixed, part: FIX_IT }, log.story[2]];
    log.beats.push({ id: 'fixed', start: 13_000, end: 23_000, lines: [{ text: 'More.', start: 13_000, ms: 733 }] });
    return log;
  };
  const plan = planCut(parted(), { flashFrame: 24, frames: 10_000 });
  const segment = (id) => plan.segments.find((s) => s.id === id);
  const at = (t) => plan.frames[Math.round(t * 30)];
  const [title, first, red, second, fixed, end] = ['title', 'part-1', 'red-run', 'part-2', 'fixed', 'end'].map(segment);

  test('are the beats from one that names a part to the next, cards and beats before any part left out', () => {
    const story = [
      { id: 'title', card: true },
      { id: 'warm-up' },
      { id: 'a', part: CI_IS_RED },
      { id: 'b' },
      { id: 'c', part: FIX_IT },
    ];
    assert.deepEqual(partsOf(story), [
      { number: 1, ...CI_IS_RED, beats: ['a', 'b'] },
      { number: 2, ...FIX_IT, beats: ['c'] },
    ]);
  });

  test('a beat shows clear of its part card once the card has faded, its clip and teaser part from there', () => {
    for (const beat of [red, fixed]) {
      assert.ok(beat.clear > beat.start, `${beat.id} starts under its card`);
      const shown = (t) =>
        at(t)
          .cards.filter((c) => c.opacity > 0)
          .map((c) => c.id);
      assert.ok(shown(beat.start).length > 0, `${beat.id}'s card shows at its start`);
      assert.deepEqual(shown(beat.clear + 1 / 30), [], `${beat.id} clear of its card`);
    }
  });

  test('each open with their card, the first longer as it lists them all', () => {
    assert.deepEqual(
      plan.segments.map((s) => [s.kind, s.id]),
      [
        ['card', 'title'],
        ['part', 'part-1'],
        ['beat', 'red-run'],
        ['part', 'part-2'],
        ['beat', 'fixed'],
        ['card', 'end'],
      ],
    );
    assert.equal(first.end - first.start, partCardSeconds({ number: 1, ...CI_IS_RED }, 2));
    assert.ok(partCardSeconds({ number: 1, ...FIX_IT }, 5) > partCardSeconds({ number: 2, ...FIX_IT }, 5));
  });

  test('show a part’s card under the fading title card, and fade the next in over the beat before it', () => {
    const crossing = at(title.end + 0.3).cards;
    assert.deepEqual(
      crossing.map((c) => [c.id, c.part ?? null]),
      [
        ['title', null],
        ['part', 1],
      ],
    );
    assert.equal(crossing[1].opacity, 1);
    assert.equal(crossing[1].content, 0, 'its words wait until the title card is gone');
    assert.ok(at(title.end + 0.9).cards[0].content > 0.4, 'then fade in');
    assert.equal(at(title.end + 0.9).cards.length, 1);
    assert.ok(at(second.start + 0.3).cards[0].opacity < 0.6, 'the second part’s card fades in');
    assert.equal(at(second.start + 0.3).cards[0].content, 1, 'whole, over the beat before it');
    assert.equal(at((second.start + second.end) / 2).cards[0].opacity, 1);
    assert.ok(at(fixed.start + 0.3).cards[0].opacity < 0.6, 'and fades out over its beat');
  });

  test('hold the beat before a part’s card for its first half, the beat after it for the rest', () => {
    assert.equal(at(second.start + 0.1).frame, at(second.start + 0.4).frame);
    assert.ok(at(second.start + 0.1).frame >= at(second.start - 0.1).frame);
    assert.equal(at(second.end - 0.1).frame, at(fixed.start).frame);
    assert.ok(at(second.end - 0.1).frame > at(second.start + 0.1).frame);
  });

  test('still a beat’s last frames before the next one raises its windows, the card after it holding them', () => {
    // The red run ends at 12 s of the take, the flash at 1 s on the master's frame 24 of 24 a second.
    const still = masterFrame(23.5 / 24 + (12_000 - STILL_END_MS - 1000) / 1000, { fps: 24 });
    assert.equal(at(red.end - 0.1).frame, still);
    assert.equal(at(second.start + 0.1).frame, still);
    assert.ok(at(red.end - STILL_END_MS / 1000 - 0.2).frame < still, 'the beat plays up to them');
  });

  test('keep the rail on screen through the beats, the part’s progress and the beat’s title in it', () => {
    assert.equal(at(1).rail, null, 'none over the title card');
    const shown = at(red.start + 1).rail;
    assert.equal(shown.part, 1);
    assert.equal(shown.beat.title, 'The red run');
    assert.ok(shown.progress > 0 && shown.progress < 1, `its progress (${shown.progress})`);
    assert.equal(at((second.start + second.end) / 2).rail, null, 'none under a card shown whole');
    assert.equal(at(fixed.start + 1).rail.part, 2);
    assert.ok(at(fixed.end - 0.1).rail.progress > 0.95);
    const fading = at(end.start + 0.3).rail;
    assert.equal(fading.part, 2);
    assert.ok(fading.opacity < 0.6, 'fades out under the end card');
  });

  test('frame the windows below the rail', () => {
    const [dashboard] = at(red.start + 0.2).windows;
    assert.ok(dashboard.frame.y >= RAIL_BAND, `the dashboard's top at ${dashboard.frame.y}`);
  });

  test('keep a part’s card whole until a slow raise at its beat’s start has painted its windows', () => {
    const log = parted();
    log.story[2].focus = ['vscode'];
    // The tiles come up over the dashboard as the beat starts, slower than the card's fade.
    log.raises.push({ from: 13_005, t: 13_900, up: 'tiles', window: 'vscode' });
    const slow = planCut(log, { flashFrame: 24, frames: 10_000 });
    const beat = slow.segments.find((s) => s.id === 'fixed');
    const card = (f) => Math.max(0, ...f.cards.map((c) => c.opacity));
    const empty = slow.frames.filter(
      (f) => f.t >= beat.start && f.t <= beat.start + 3 && card(f) < 1 && !f.windows.some((w) => w.opacity > 0),
    );
    assert.deepEqual(
      empty.map((f) => f.t),
      [],
      'no frame shows the stage bare under the fading card',
    );
    const shown = slow.frames.find((f) => f.t > beat.clear);
    assert.deepEqual(shown.cards, [], 'the card gone once the beat shows clear');
    assert.ok(beat.clear > beat.start + 0.6, `the beat shows clear later (${beat.clear - beat.start} s in)`);
  });

  test('are the chapters, from each part’s card', () => {
    assert.deepEqual(
      plan.chapters.map((c) => [c.title, c.card, c.start]),
      [
        ['Piwi', true, 0],
        ['CI is red', false, first.start],
        ['Fix it', false, second.start],
        ['Get Piwi', true, end.start],
      ],
    );
    assert.deepEqual(plan.parts, [
      { number: 1, ...CI_IS_RED },
      { number: 2, ...FIX_IT },
    ]);
  });
});

describe('the agent’s chat', () => {
  const PROMPT = 'Finish the test.';
  const notes = [
    { t: 3000, beat: 'agent', kind: 'note', agent: { user: PROMPT } },
    { t: 4000, beat: 'agent', kind: 'note', agent: { reply: 'I’ll look.' } },
    { t: 5000, beat: 'agent', kind: 'note', agent: { tool: 'run_list', detail: 'the runs', id: 1 } },
    { t: 5500, beat: 'agent', kind: 'note', agent: { done: 1, result: 'one stopped' } },
    { t: 6000, beat: 'agent', kind: 'note', agent: { tool: 'code_write', detail: 'the steps', id: 2 } },
    { t: 6500, beat: 'agent', kind: 'note', agent: { done: 2, result: 'written', code: ['await a();'] } },
  ];
  const at = (n) => n.t / 1000;

  test('types the person’s prompt into its box before it is sent', () => {
    assert.deepEqual(agentPanel(notes, 2000, 3 - AGENT.typeS / 2, at), { input: 'Finish t', entries: [] });
    assert.equal(agentPanel(notes, 1000, 3 - AGENT.typeS - 0.1, at).input, '');
    const sent = agentPanel(notes, 3000, 3.5, at);
    assert.equal(sent.input, null);
    assert.deepEqual(
      sent.entries.map((e) => [e.kind, e.text]),
      [['user', PROMPT]],
    );
  });

  test('shows each reply and call, a call running until its answer came back, then with what came back', () => {
    const running = agentPanel(notes, 5200, 10, at).entries;
    assert.deepEqual(
      running.map((e) => [e.kind, e.tool ?? e.text, e.done ?? null]),
      [
        ['user', PROMPT, null],
        ['reply', 'I’ll look.', null],
        ['tool', 'run_list', false],
      ],
    );
    const later = agentPanel(notes, 7000, 10, at).entries;
    assert.deepEqual(
      later.filter((e) => e.kind === 'tool').map((e) => [e.tool, e.done, e.result, e.code]),
      [
        ['run_list', true, 'one stopped', []],
        ['code_write', true, 'written', ['await a();']],
      ],
    );
  });

  test('fades each entry in from its time', () => {
    const fading = agentPanel(notes, 4000, 4.1, at).entries[1].opacity;
    assert.ok(fading > 0 && fading < 1, `the reply fades in (${fading})`);
  });

  test('docks over the right column, up as the prompt is typed, its calls off the key strip', () => {
    const placed = world(WINDOWS);
    assert.equal(placed.agent.crop, null);
    assert.equal(placed.agent.frame.x, placed.runs.frame.x);
    assert.equal(placed.agent.frame.y, placed['test-browser'].frame.y);
    assert.equal(placed.agent.frame.y + placed.agent.frame.height, placed.runs.frame.y + placed.runs.frame.height);
    const log = take();
    log.story[1] = { ...log.story[1], focus: ['vscode', 'agent'] };
    log.raises = [{ t: 1500, up: 'tiles', window: 'vscode' }];
    log.gestures = notes.map((n) => ({ ...n, beat: 'red-run', t: n.t + 3000, what: 'the agent' }));
    const plan = planCut(log, { flashFrame: 24, frames: 10_000 });
    const red = plan.segments.find((s) => s.id === 'red-run');
    const late = plan.frames[Math.round((red.end - 0.1) * 30)];
    const agent = late.windows.find((w) => w.id === 'agent');
    assert.ok(agent, 'the chat is up at the beat’s end');
    assert.equal(agent.name, 'Coding agent, scripted here · Claude Code, Cursor or any MCP agent');
    assert.deepEqual(
      agent.agent.entries.map((e) => e.kind),
      ['user', 'reply', 'tool', 'tool'],
    );
    const early = plan.frames[Math.round((red.start + 0.2) * 30)];
    assert.equal(
      early.windows.some((w) => w.id === 'agent'),
      false,
      'not before the prompt is typed',
    );
    assert.ok(
      plan.frames.every((f) => !f.keys),
      'no key strip for the agent’s calls',
    );
  });
});

describe('a card between the title card and the first part', () => {
  const INTRO = {
    id: 'intro',
    title: 'Introduction',
    card: true,
    seconds: 5,
    focus: ['card'],
    lines: ['One.', 'Two.'],
  };
  const withIntro = () => {
    const log = take();
    log.story = [
      log.story[0],
      INTRO,
      { ...log.story[1], part: { title: 'CI is red', what: 'A short line.' } },
      log.story[2],
    ];
    return log;
  };
  const plan = planCut(withIntro(), { flashFrame: 24, frames: 10_000 });
  const at = (t) => plan.frames[Math.round(t * 30)];
  const intro = plan.segments.find((s) => s.id === 'intro');

  test('shows where the story has it, under the title card as that one fades out', () => {
    assert.deepEqual(
      plan.segments.map((s) => s.id),
      ['title', 'intro', 'part-1', 'red-run', 'end'],
    );
    const crossing = at(intro.start + 0.3).cards;
    assert.deepEqual(
      crossing.map((c) => [c.id, c.opacity === 1]),
      [
        ['title', false],
        ['intro', true],
      ],
    );
  });

  test('shows each of its lines as it is read, and no rail', () => {
    const early = at(intro.start + 0.5).cards.find((c) => c.id === 'intro');
    assert.deepEqual(
      early.lines.map((l) => [l.text, l.opacity > 0]),
      [
        ['One.', true],
        ['Two.', false],
      ],
    );
    assert.equal(at(intro.start + 0.5).rail, null);
    assert.ok(
      at(intro.end - 0.1)
        .cards.find((c) => c.id === 'intro')
        .lines.every((l) => l.opacity === 1),
    );
  });

  test('is a chapter of its own, which the title card joins', () => {
    assert.deepEqual(
      plan.chapters.map((c) => [c.title, c.card]),
      [
        ['Piwi', true],
        ['Introduction', false],
        ['CI is red', false],
        ['Get Piwi', true],
      ],
    );
  });
});

describe('the contact sheet', () => {
  /** How tall the sheet's grid of `count` items stands in `layout`, in CSS pixels. */
  const height = (count, layout) => {
    const width = (layout.width - 2 * layout.pad - (layout.columns - 1) * layout.gapX) / layout.columns;
    const row = (width * 9) / 16 + 2 * layout.border + layout.captionGap + layout.captionLine;
    const rows = Math.ceil(count / layout.columns);
    return 2 * layout.pad + rows * row + (rows - 1) * layout.gapY;
  };

  test('keeps its fewest columns while their rows fit on the page', () => {
    assert.equal(sheetLayout(1).columns, SHEET.minColumns);
    assert.equal(sheetLayout(12).columns, SHEET.minColumns);
  });

  test('takes more columns when the rows would run off the page, every item on it', () => {
    for (const count of [13, 15, 20, 30]) {
      const layout = sheetLayout(count);
      assert.ok(layout.columns > SHEET.minColumns, `${count} items in ${layout.columns} columns`);
      assert.ok(height(count, layout) <= SHEET.height, `${count} items stand ${height(count, layout)} px tall`);
      assert.ok(height(count, { ...layout, columns: layout.columns - 1 }) > SHEET.height, 'no fewer columns fit');
    }
  });
});
