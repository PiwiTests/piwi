// The cut's plan, without I/O: from a take's log, the cut's timeline (the title card, each part's card before its
// beats, each beat the take played, the end card), each window's place on the stage, the camera's shots, the pointer's
// moves, the key strip, the parts' rail, the cues and the chapters; and, for every output frame, what the stage draws
// and which master frame it draws from.
import { CALM, around, calmShots, clamp, fit, union, viewAt, viewRect } from './camera.mjs';
import { KEYS, keyCaps, keysAt, pointerAt, ringsAt } from './cursor.mjs';
import { OUTPUT_FPS, frameCount, lineMs, masterFrame, spokenMs } from './timeline.mjs';

/** The stage's frame above each window's content, and the gap it leaves between windows, in master pixels. */
export const TITLE_BAR = 64;
const GAP = 80;

/** What the stage's frame names each window. */
export const WINDOW_NAMES = {
  dashboard: 'Piwi dashboard',
  vscode: 'VS Code',
  'test-browser': 'The test’s browser',
  runs: 'Piwi Picker · Runs',
  agent: 'Coding agent, scripted here · Claude Code, Cursor or any MCP agent',
};

/** Fades, in seconds: a window coming or going, a card, a beat's title in the rail, the fast-forward badge. */
const FADE = { window: 0.35, card: 0.6, chapter: 0.4, fast: 0.2 };

/**
 * A part's card lasts its line's reading (`lineMs`) and `hold`, `min` seconds at least; the first, which opens the
 * story's contents, `perPart` more for each part it lists.
 */
export const PART_CARD = { min: 1.8, hold: 0.2, perPart: 0.3 };

/**
 * A beat's last `STILL_END_MS` of the take, within its still `SETTLE_MS`, show the frame at their start, which a card
 * after it holds; no frame of the next beat's raise shows there.
 */
export const STILL_END_MS = 400;

/**
 * A raise's windows are painted this long after the take logs them up. From the raise's start (`from`) until then, the
 * cut holds the master's frame before it, the windows half drawn, white, on the frames between, and its layer shows
 * from then on. The first raise within `STILL_END_MS` of a beat's end holds that beat's still instead.
 */
export const RAISE_PAINT_MS = 200;

/** The band at the top of the output the parts' rail takes, in output pixels of 1080: the camera frames below it. */
export const RAIL_BAND = 78;

/**
 * The band at the bottom of the output a subtitle of two rows takes, in output pixels of 1080: a look, or a zoom on a
 * gesture, keeps what it frames above it.
 */
export const PLATE_BAND = 190;

/** A key strip shown with a subtitle stands this far above the subtitle's band, in output pixels of 1080. */
const KEYS_ABOVE_PLATE = 12;

/** A window shown whole smaller than `below` (output pixels a master pixel) zooms in on a gesture, to `scale`. */
const ZOOM = { below: 0.7, scale: 0.75, holdS: 1.4 };

/** The camera leads a gesture by `leadS`; gestures `groupS` apart in other tiles share a shot. */
const SHOT = { leadS: 0.15, groupS: 2.5 };

/**
 * A look frames its box with a margin of `pad` of its size on each side, closer than the window by `gain` at least, and
 * up to `upscale` output pixels a master pixel, past the master's own; a look at the agent's chat, which has no box,
 * its newest messages: the lower `chat` of its height.
 */
export const LOOK = { pad: 0.12, gain: 1.2, chat: 0.5, upscale: 1.5 };

/**
 * A quiet stretch of a beat (no line read, no gesture, no window coming or going) longer than `afterMs` plays at
 * `rate`, but for `keepMs` at each end.
 */
export const FAST = { rate: 10, afterMs: 2000, keepMs: 400 };

/** A cue ends this long before the next line starts, in seconds. */
const CUE_GAP_S = 0.1;

/** The tiles, which show together; the dashboard's window covers them. */
const TILES = ['vscode', 'test-browser', 'runs', 'agent'];

/** The last of `events` (`{ t }`, in order) at or before `t`, or null. */
function lastAt(events, t) {
  let found = null;
  for (const event of events) if (event.t <= t) found = event;
  return found;
}

/**
 * The stage's world: each window's content as the master holds it (`crop`; VS Code's with its own title bar, as its
 * command center drops Quick Open and the command palette over it), and where the stage draws its frame and content
 * (`frame`, `content`, in master pixels): the right column moved off VS Code, and the Runs window off the test's
 * browser, by `GAP` and the frame's bar. A test's browser the take never reached takes its tile. The agent's chat,
 * which the stage draws itself (no `crop`), takes the right column, beside the editor.
 */
export function world(windows) {
  const crop = { ...windows };
  crop['test-browser'] ??= {
    x: windows.vscode.x + windows.vscode.width,
    y: windows.dashboard.y,
    width: windows.runs.width,
    height: windows.runs.y - windows.dashboard.y,
  };
  const right = Math.max(0, windows.vscode.x + windows.vscode.width + GAP - crop['test-browser'].x);
  const testBottom = crop['test-browser'].y + crop['test-browser'].height;
  const below = Math.max(0, testBottom + GAP + TITLE_BAR - crop.runs.y);
  const offsets = { dashboard: { x: 0, y: 0 }, vscode: { x: 0, y: 0 }, 'test-browser': { x: right, y: 0 } };
  offsets.runs = { x: right, y: below };
  const placed = {};
  for (const [id, r] of Object.entries(crop)) {
    const content = { x: r.x + offsets[id].x, y: r.y + offsets[id].y, width: r.width, height: r.height };
    const frame = { x: content.x, y: content.y - TITLE_BAR, width: r.width, height: r.height + TITLE_BAR };
    placed[id] = { crop: r, content, frame, offset: offsets[id] };
  }
  // The agent's chat docks beside the editor, over the right column: the test's browser's place and the Runs window's.
  const column = union([placed['test-browser'].frame, placed.runs.frame]);
  placed.agent = {
    crop: null,
    frame: column,
    content: { ...column, y: column.y + TITLE_BAR, height: column.height - TITLE_BAR },
    offset: placed.runs.offset,
  };
  return placed;
}

/**
 * A beat's time cut into pieces (`{ a, b, rate }`, wall ms) from its `busy` stretches (`[a, b]`): each quiet stretch
 * longer than `FAST.afterMs` plays at `FAST.rate`, but for `FAST.keepMs` at each end.
 */
export function pieces(start, end, busy) {
  const spans = busy
    .map(([a, b]) => [Math.max(start, a), Math.min(end, b)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  const out = [];
  let at = start;
  const quiet = (a, b) => {
    if (b - a > FAST.afterMs) {
      out.push({ a, b: a + FAST.keepMs, rate: 1 });
      out.push({ a: a + FAST.keepMs, b: b - FAST.keepMs, rate: FAST.rate });
      out.push({ a: b - FAST.keepMs, b, rate: 1 });
    } else if (b > a) out.push({ a, b, rate: 1 });
  };
  for (const [a, b] of spans) {
    if (a > at) quiet(at, a);
    if (b > at) {
      out.push({ a: Math.max(a, at), b, rate: 1 });
      at = b;
    }
  }
  quiet(at, end);
  // Neighbours at the same rate become one piece.
  return out.reduce((merged, p) => {
    const last = merged.at(-1);
    if (last && last.rate === p.rate && last.b === p.a) last.b = p.b;
    else merged.push({ ...p });
    return merged;
  }, []);
}

/** The cut's seconds at the wall-clock `w` within `segment`'s pieces. */
function cutAt(segment, w) {
  const clamped = Math.min(Math.max(w, segment.wall.start), segment.wall.end);
  for (const p of segment.pieces) {
    if (clamped <= p.b) return p.cut + (clamped - p.a) / p.rate / 1000;
  }
  return segment.end;
}

/** The wall-clock ms at the cut's `t` within `segment`, and the rate it plays at. */
function wallAt(segment, t) {
  let piece = segment.pieces[0];
  for (const p of segment.pieces) if (p.cut <= t) piece = p;
  return { w: Math.min(piece.b, piece.a + (t - piece.cut) * piece.rate * 1000), rate: piece.rate };
}

/**
 * The story's parts (`{ number, title, what, beats }`) from a take log's `story`: a beat that names a `part`
 * (`{ title, what }`) opens one, and the beats after it join it until the next. None when no beat names one.
 */
export function partsOf(story) {
  const parts = [];
  for (const s of story) {
    if (s.card) continue;
    if (s.part) parts.push({ number: parts.length + 1, title: s.part.title, what: s.part.what, beats: [] });
    parts.at(-1)?.beats.push(s.id);
  }
  return parts;
}

/** How long `part`'s card lasts, of `count` parts, in seconds (`PART_CARD`). */
export function partCardSeconds(part, count) {
  const list = part.number === 1 ? count * PART_CARD.perPart : 0;
  return Math.max(PART_CARD.min, list + lineMs(part.what) / 1000 + PART_CARD.hold);
}

/** The windows a beat shows: those of its focus, then those its gestures act in. */
function beatWindows(story, gestures) {
  const ids = [...story.focus, ...gestures.map((g) => g.window)].filter((id) => id && id !== 'card');
  return [...new Set(ids)];
}

/** The agent's chat: how long the person's prompt takes to type into its box, in seconds. */
export const AGENT = { typeS: 1.6 };

/**
 * The agent's chat at the wall-clock `w`, in the cut's second `time`, from the take's notes with an `agent` (`notes`,
 * in order), each at `at(note)` in the cut: the person's prompt typed into its box over `AGENT.typeS` before it is sent;
 * then each message (the prompt, the agent's replies) and each tool call, running until its answer came back, then with
 * what came back (`result`, and the code it wrote); each fading in from its time.
 */
export function agentPanel(notes, w, time, at) {
  const fade = (n) => Math.max(0, Math.min(1, (time - at(n)) / FADE.window));
  const prompt = notes.find((n) => n.agent.user);
  let input = null;
  if (prompt && prompt.t > w) {
    const typed = Math.max(0, Math.min(1, 1 - (at(prompt) - time) / AGENT.typeS));
    input = prompt.agent.user.slice(0, Math.round(prompt.agent.user.length * typed));
  }
  const entries = [];
  for (const n of notes.filter((note) => note.t <= w)) {
    const { user, reply, tool, done } = n.agent;
    if (user) entries.push({ kind: 'user', text: user, opacity: fade(n) });
    else if (reply) entries.push({ kind: 'reply', text: reply, opacity: fade(n) });
    else if (tool)
      entries.push({ kind: 'tool', id: n.agent.id, tool, detail: n.agent.detail, done: false, opacity: fade(n) });
    else if (done) {
      const call = entries.find((e) => e.kind === 'tool' && e.id === done);
      if (call) Object.assign(call, { done: true, result: n.agent.result ?? null, code: n.agent.code ?? [] });
    }
  }
  return { input, entries };
}

/** What the key strip shows for a gesture or a note, or null: the agent's notes show in its panel. */
function strip(g) {
  if (g.agent) return null;
  if (g.kind === 'key') return { caps: keyCaps(g.key), label: null };
  if (g.kind === 'command') return { caps: ['F1'], label: g.title };
  if (g.kind === 'note' && g.call) {
    const detail = g.call.args?.action ?? g.call.args?.kind ?? null;
    return { caps: ['Agent'], label: detail ? `${g.call.name} · ${detail}` : g.call.name };
  }
  if (g.kind === 'note') return { caps: [], label: g.what };
  return null;
}

/**
 * The contact sheet's page and its grid, in CSS pixels: its padding, the gaps between items, each image at 16:9 with
 * its `border` on each side, and its caption's one row (`captionGap` above it, `captionLine` tall). `minColumns` at
 * least.
 */
export const SHEET = {
  width: 1920,
  height: 1080,
  pad: 26,
  gapX: 18,
  gapY: 22,
  border: 1,
  captionGap: 7,
  captionLine: 18,
  minColumns: 4,
};

/** The contact sheet's layout for `count` items: `SHEET`, with the fewest columns whose rows all fit on the page. */
export function sheetLayout(count, sheet = SHEET) {
  const fits = (columns) => {
    const width = (sheet.width - 2 * sheet.pad - (columns - 1) * sheet.gapX) / columns;
    const row = width * (9 / 16) + 2 * sheet.border + sheet.captionGap + sheet.captionLine;
    const rows = Math.ceil(count / columns);
    return 2 * sheet.pad + rows * row + (rows - 1) * sheet.gapY <= sheet.height;
  };
  let columns = sheet.minColumns;
  while (columns < count && !fits(columns)) columns++;
  return { ...sheet, columns };
}

/**
 * The plan of the cut of `log` (a take's `take.json`), whose master's first frame showing the sync flash is
 * `flashFrame` and which holds `frames` frames, for an output `width` CSS pixels wide at `dpr` device pixels each.
 * `only` keeps those beats alone, without the cards.
 */
export function planCut(log, { flashFrame, frames, width = 1920, dpr = 1, only = null }) {
  const fps = log.master.fps;
  const masterSeconds = (w) => (flashFrame - 0.5) / fps + (w - log.flash.t) / 1000;
  const placed = world(log.windows);
  const limits = { minWidth: width * dpr };
  const span = viewRect(fit(union(Object.values(placed).map((p) => p.frame)))).width;
  const raises = log.raises ?? [];
  // The agent's chat comes up as a window does, as the person starts typing to it.
  const agentNotes = log.gestures.filter((g) => g.kind === 'note' && g.agent);
  const presence = [
    ...(log.presence ?? []),
    ...agentNotes.slice(0, 1).map((n) => ({ t: n.t - AGENT.typeS * 1000 - 300, window: 'agent', open: true })),
  ].sort((a, b) => a.t - b.t);
  // A raise logged with its start holds the frame before it until its windows are painted, its layer up from then.
  // The first raise at a beat's edge (the next beat's, as it starts) holds the still the ending beat's last frames
  // show; a raise after it, the frame before it, its windows up by then.
  const edgeStill = (from) => {
    const ended = log.beats.find((b) => b.end && Math.abs(from - b.end) < STILL_END_MS);
    if (!ended) return Infinity;
    const still = ended.end - STILL_END_MS;
    return raises.some((r) => r.from && r.from > still && r.from < from) ? Infinity : still;
  };
  const raising = raises
    .filter((r) => r.from)
    .map((r) => ({ a: Math.min(r.from - 1000 / fps, edgeStill(r.from)), b: r.t + RAISE_PAINT_MS }));
  const layers = raises.map((r) => (r.from ? { ...r, t: r.t + RAISE_PAINT_MS } : r));
  const layerAt = (w) => lastAt(layers, w)?.up ?? 'dashboard';
  const openAt = (id, w) =>
    lastAt(
      presence.filter((p) => p.window === id),
      w,
    )?.open ?? false;
  const showable = (id, w) =>
    id === 'dashboard'
      ? layerAt(w) === 'dashboard'
      : layerAt(w) === 'tiles' && (!['test-browser', 'agent'].includes(id) || openAt(id, w));
  const parts = partsOf(log.story);
  const partOf = new Map(parts.flatMap((part) => part.beats.map((id) => [id, part])));
  // The rail's band, which the camera leaves free above the windows it frames whole.
  const band = parts.length ? RAIL_BAND / 1080 : 0;
  const fitOf = (ids) => fit(union(ids.map((id) => placed[id].frame)), undefined, band);
  const toWorld = (g) => ({ x: g.point.x + placed[g.window].offset.x, y: g.point.y + placed[g.window].offset.y });
  // A view's center `v` along an axis, so that the view, `w` long there, stays within a window's frame from `lo`, `size`
  // long, but for the bands of `top` and `bottom` of it at its ends (the rail's, a subtitle's), which may lie past it;
  // the frame's middle when the view is the longer.
  const keepIn = (v, lo, size, w, top = 0, bottom = 0) =>
    w >= size ? lo + size / 2 : Math.min(Math.max(v, lo + w / 2 - top * w), lo + size - w / 2 + bottom * w);
  // A look's view: its box in the world with `LOOK.pad` around it, within its window's frame where the view fits in
  // it; none for a look without a box, or one barely closer than its window whole.
  const lookView = (g) => {
    if (!placed[g.window]) return null;
    const { offset, frame, content } = placed[g.window];
    const chat = { ...content, y: content.y + content.height * (1 - LOOK.chat), height: content.height * LOOK.chat };
    const given = g.box
      ? { ...g.box, x: g.box.x + offset.x, y: g.box.y + offset.y }
      : g.window === 'agent'
        ? chat
        : null;
    if (!given) return null;
    // The part of the box inside its window: an editor's line runs far past it.
    const x = Math.max(given.x, content.x);
    const y = Math.max(given.y, content.y);
    const right = Math.min(given.x + given.width, content.x + content.width);
    const bottom = Math.min(given.y + given.height, content.y + content.height);
    if (right <= x || bottom <= y) return null;
    const box = { x, y, width: right - x, height: bottom - y };
    const close = { ...limits, minWidth: limits.minWidth / LOOK.upscale };
    const plate = PLATE_BAND / 1080;
    const view = { ...clamp(fit(box, LOOK.pad, band, plate), close), minWidth: close.minWidth };
    if (fitOf([g.window]).width / view.width < LOOK.gain) return null;
    const height = view.width / (16 / 9);
    return {
      ...view,
      cx: keepIn(view.cx, frame.x, frame.width, view.width),
      cy: keepIn(view.cy, frame.y, frame.height, height, band, plate),
    };
  };

  // The timeline.
  const segments = [];
  let t = 0;
  const card = (story) => {
    let at = t;
    const lines = story.lines.map((text) => {
      const ms = spokenMs(text, log.voice?.readings);
      const line = { text, start: at, end: at + ms / 1000 - CUE_GAP_S };
      at += ms / 1000;
      return line;
    });
    const seconds = Math.max(story.seconds ?? 0, at - t);
    segments.push({ kind: 'card', id: story.id, title: story.title, start: t, end: t + seconds, lines });
    t += seconds;
  };
  const partCard = (part) => {
    const end = t + partCardSeconds(part, parts.length);
    segments.push({
      kind: 'part',
      id: `part-${part.number}`,
      title: part.title,
      part: part.number,
      start: t,
      end,
      lines: [],
    });
    t = end;
  };
  const opened = new Set();
  let number = 0;
  for (const story of log.story) {
    // A card shows where the story has it: the title card first, the end card last.
    if (story.card) {
      if (!only) card(story);
      continue;
    }
    number++;
    const beat = log.beats.find((b) => b.id === story.id);
    if (!beat?.end || (only && !only.includes(story.id))) continue;
    // A part's card comes before the first of its beats the take played.
    const part = partOf.get(story.id) ?? null;
    if (part && !only && !opened.has(part)) {
      opened.add(part);
      partCard(part);
    }
    const gestures = log.gestures.filter((g) => g.beat === story.id);
    const changes = [...raises, ...presence].filter((e) => e.t > beat.start && e.t < beat.end);
    const busy = [
      [beat.start, beat.start + 1000],
      [beat.end - 1200, beat.end],
      ...beat.lines.map((l) => [l.start, l.start + l.ms]),
      ...gestures.map((g) => {
        if (g.kind === 'note') return [g.t - 300, g.t + 1600];
        if (g.kind === 'look') return [g.t - 600, (g.until ?? g.act ?? g.t) + 1200];
        return [g.t - 600, (g.act ?? g.t) + 1200];
      }),
      ...changes.map((e) => [e.t - 400, e.t + 1600]),
    ];
    const segment = { kind: 'beat', id: story.id, title: story.title, number, story, beat, gestures, start: t };
    // When the beat shows clear of the part card before it, which fades out over its start.
    segment.clear = t + (segments.at(-1)?.kind === 'part' ? FADE.card : 0);
    segment.part = part?.number ?? null;
    segment.wall = { start: beat.start, end: beat.end };
    segment.pieces = pieces(beat.start, beat.end, busy);
    for (const p of segment.pieces) {
      p.cut = t;
      t += (p.b - p.a) / p.rate / 1000;
    }
    segment.end = t;
    segment.windows = beatWindows(story, gestures);
    segment.lines = beat.lines.map((l) => ({
      text: l.text,
      start: cutAt(segment, l.start),
      end: cutAt(segment, l.start + l.ms) - CUE_GAP_S,
    }));
    segments.push(segment);
  }
  const duration = t;
  const beats = segments.filter((s) => s.kind === 'beat');
  // A card fades out over the beat after it from its end (`out`), or, when that beat opens with a raise, once the
  // raise has painted its windows, which show from then on: the card never leaves the stage bare.
  for (const [i, card] of segments.entries()) {
    if (card.kind === 'beat') continue;
    const next = segments[i + 1];
    const raise = next?.kind === 'beat' && raising.find((r) => next.wall.start > r.a && next.wall.start < r.b);
    card.out = raise ? Math.max(card.end, cutAt(next, raise.b)) : card.end;
    if (card.kind === 'part' && next?.kind === 'beat') next.clear = card.out + FADE.card;
  }
  // The cut shows the beats the take played to their end: without one, there is nothing to cut.
  if (!beats.length) {
    throw new Error(
      only
        ? `none of the beats ${only.join(', ')} ended in the take: nothing to cut`
        : 'no beat of the take ended (its first one failed, or it stopped before): nothing to cut',
    );
  }
  // Each part's span in the cut: from its first beat's start to its last's end, its card left out.
  const spans = new Map();
  for (const segment of beats) {
    if (!segment.part) continue;
    const known = spans.get(segment.part);
    if (known) known.end = segment.end;
    else spans.set(segment.part, { start: segment.start, end: segment.end });
  }
  // A master that stopped early would freeze the cut on its last frame: it is refused.
  const needed = masterSeconds(beats.at(-1).wall.end) * fps;
  if (needed > frames + 1) {
    throw new Error(
      `the master holds ${frames} frames, ${(frames / fps).toFixed(1)} s, but the take's last beat ends at its ` +
        `${(needed / fps).toFixed(1)} s: its capture stopped early`,
    );
  }

  // The camera's shots, the pointer's moves and the key strip, in the cut's seconds.
  const shots = [];
  const moves = [];
  const keys = [];
  for (const segment of beats) {
    const { story, gestures, beat } = segment;
    const inBeat = (id) => segment.windows.includes(id) && placed[id];
    const at = (w) => cutAt(segment, w);
    // The beat raises its window as it starts.
    const first = segment.windows.find((id) => showable(id, beat.start + 500)) ?? segment.windows[0];
    let key = first;
    const shoot = (time, ids, view = fitOf(ids), extra = {}) => {
      const next = view.key ?? ids.join('+');
      if (next === key) return;
      key = next;
      // What the shot shows: its windows, or a zoom's region.
      const rect = view.key ? viewRect(view) : union(ids.map((id) => placed[id].frame));
      shots.push({ t: time, view, rect, ids, beat: segment.id, ...extra });
    };
    // A beat after a part's card is framed once the card covers the stage.
    const before = segments[segments.indexOf(segment) - 1];
    const start = segment === beats[0] ? 0 : before?.kind === 'part' ? before.start + FADE.card : segment.start;
    shots.push({ t: start, view: fitOf([first]), rect: placed[first].frame, ids: [first], beat: segment.id });

    // What a beat's camera follows: its gestures, the window a raise brings up (before the gesture that needs it
    // waits for its element), the windows that come up in it, and, in a beat without gestures, its lines, each
    // showing the next window of its focus.
    const acting = gestures.filter((g) => g.kind !== 'note' && inBeat(g.window));
    const within = (e) => e.t > beat.start && e.t < beat.end;
    const raised = raises
      .filter((r) => within(r) && inBeat(r.window))
      .map((r) => ({ t: r.t, window: r.window, kind: 'raise' }));
    const appearing = presence
      .filter((p) => p.open && within(p) && inBeat(p.window))
      .map((p) => ({ t: p.t, window: p.window, kind: 'appear' }));
    const lineShots = [];
    if (!acting.length) {
      const focus = story.focus.filter(inBeat);
      beat.lines.forEach((line, i) => {
        if (i === 0) return;
        const all = i === beat.lines.length - 1 && focus.length > beat.lines.length;
        lineShots.push({ t: line.start, ids: all ? focus : [focus[Math.min(i, focus.length - 1)]], kind: 'line' });
      });
    }
    const events = [...acting, ...raised, ...appearing, ...lineShots].sort((a, b) => a.t - b.t);
    // A gesture in a window while a look at it lasts acts where the look frames: it moves the camera nowhere.
    const looks = events.filter((e) => e.kind === 'look');
    const held = (e) =>
      e.kind !== 'look' && looks.some((l) => l.window === e.window && e.t > l.t && e.t <= (l.until ?? l.t));
    events.forEach((e, i) => {
      if (held(e)) return;
      // A shot leads its event, within the beat: the beat's first shot comes first.
      const time = Math.max(segment.start + 0.001, at(e.t) - SHOT.leadS);
      const layer = e.window === 'dashboard' || e.ids?.includes('dashboard') ? 'dashboard' : 'tiles';
      if (e.kind === 'line') {
        const ids = e.ids.filter((id) => showable(id, e.t + 1));
        if (ids.length) shoot(time, ids);
        return;
      }
      if (e.kind === 'raise') {
        shoot(time, [e.window]);
        return;
      }
      if (e.kind === 'appear') {
        const ids = segment.windows.filter((id) => TILES.includes(id) && (id === e.window || showable(id, e.t + 1)));
        shoot(time, ids);
        return;
      }
      if (e.kind === 'look') {
        // A look frames its box, or its window, until it ends; then the beat's windows of its layer, unless the next
        // event moves the camera first.
        const view = lookView(e) ?? fitOf([e.window]);
        shoot(time, [e.window], { ...view, key: `look@${e.t}` }, { look: true });
        const back = e.until ?? e.act ?? e.t;
        const next = events.slice(i + 1).find((n) => !held(n));
        if (!next || next.t - SHOT.leadS * 1000 > back) {
          const ids = segment.windows.filter(
            (id) => (layer === 'tiles') === TILES.includes(id) && showable(id, back + 1),
          );
          shoot(at(back), ids.length ? ids : [e.window]);
        }
        return;
      }
      // Gestures soon after in other tiles share the shot.
      const soon = events
        .slice(i, i + 6)
        .filter((n) => n.window && !['appear', 'raise', 'look'].includes(n.kind) && n.t - e.t <= SHOT.groupS * 1000)
        .map((n) => n.window)
        .filter((id) => (layer === 'tiles') === TILES.includes(id));
      const ids = [...new Set(soon)];
      const whole = fitOf([e.window]);
      if (ids.length === 1 && e.point && (width * dpr) / whole.width < ZOOM.below) {
        const zoomed = around(toWorld(e), (width * dpr) / ZOOM.scale);
        const frame = placed[e.window].frame;
        zoomed.cx = keepIn(zoomed.cx, frame.x, frame.width, zoomed.width);
        zoomed.cy = keepIn(zoomed.cy, frame.y, frame.height, zoomed.width / (16 / 9), band, PLATE_BAND / 1080);
        zoomed.key = `${e.window}@${Math.round(zoomed.cx / 200)},${Math.round(zoomed.cy / 200)}`;
        shoot(time, ids, zoomed);
        const next = events[i + 1];
        const back = (e.act ?? e.t) + ZOOM.holdS * 1000;
        if (!next || next.t - 600 > back) shoot(at(back), ids);
      } else shoot(time, ids);
    });

    for (const g of gestures) {
      if (g.point && placed[g.window] && g.kind !== 'look') {
        moves.push({ t: at(g.t), act: at(g.act ?? g.t), to: toWorld(g), click: g.kind === 'click' });
      }
      const shown = strip(g);
      if (shown) keys.push({ at: at(g.kind === 'note' ? g.t : (g.act ?? g.t)), ...shown });
    }
  }

  // A key strip shown while a subtitle is, which the subtitled cuts burn in at the bottom, stands above it.
  const burned = beats.flatMap((segment) => segment.lines);
  for (const key of keys) {
    const under = burned.some((line) => line.start < key.at + KEYS.show && line.end > key.at);
    key.bottom = under ? PLATE_BAND + KEYS_ABOVE_PLATE : null;
  }

  shots.sort((a, b) => a.t - b.t);
  // A window reads at the cut's size when a CSS pixel of its page takes an output pixel or more.
  const dprOf = (id) => log.windows[id]?.dpr ?? log.screen.scale;
  const readable = (view, ids) => (width / view.width) * Math.min(...ids.map(dprOf)) >= CALM.readable;
  const camera = calmShots(shots, { limits, readable });
  /** The camera's moves along `list`: each shot whose view differs from the one before, with both scales. */
  const movesOf = (list) =>
    list.slice(1).flatMap((shot, i) => {
      const from = clamp(list[i].view, limits);
      const to = clamp(shot.view, limits);
      const same =
        Math.abs(from.cx - to.cx) < 1 && Math.abs(from.cy - to.cy) < 1 && Math.abs(from.width - to.width) < 1;
      return same ? [] : [{ t: shot.t, beat: shot.beat, from: width / from.width, to: width / to.width }];
    });

  // A note's time in the cut, in its beat.
  const noteTime = (n) => {
    const segment = beats.find((b) => b.id === n.beat);
    return segment ? cutAt(segment, n.t) : 0;
  };

  // Every output frame, in order: what the stage draws.
  const count = frameCount(duration);
  const opacity = {};
  let fast = 0;
  const states = [];
  const partCards = segments.filter((s) => s.kind === 'part');
  const cardSegments = segments.filter((s) => s.kind !== 'beat');
  for (let i = 0; i < count; i++) {
    const time = i / OUTPUT_FPS;
    const segment = segments.findLast((s) => s.start <= time) ?? segments[0];
    // A card shows over the beat next to it, held at its first or last frame: over the beat before it for its first
    // half, the beat after it for the rest; a card before every beat over the first, the end card over the last.
    const previous = beats.findLast((b) => b.end <= segment.start);
    const next = beats.find((b) => b.start >= segment.start);
    const firstHalf = time < (segment.start + segment.end) / 2;
    const beat = segment.kind === 'beat' ? segment : firstHalf && previous ? previous : (next ?? previous);
    let wall = null;
    let rate = 1;
    if (beat) {
      if (segment.kind === 'beat') ({ w: wall, rate } = wallAt(beat, time));
      else wall = beat === next ? beat.wall.start : beat.wall.end;
      wall = Math.min(wall, Math.max(beat.wall.start, beat.wall.end - STILL_END_MS));
      wall = raising.find((r) => wall > r.a && wall < r.b)?.a ?? wall;
    }
    const view = viewAt(camera, time, { limits, span });
    const fastStep = 1 / OUTPUT_FPS / FADE.fast;
    fast = Math.min(1, Math.max(0, fast + (rate > 1 ? fastStep : -fastStep)));
    const s = width / view.width;
    const rect = viewRect(view);
    const out = (r) => ({ x: (r.x - rect.x) * s, y: (r.y - rect.y) * s, width: r.width * s, height: r.height * s });
    const windows = [];
    for (const id of Object.keys(placed)) {
      const shown = Boolean(beat && wall !== null && beat.windows.includes(id) && showable(id, wall));
      const step = 1 / OUTPUT_FPS / FADE.window;
      opacity[id] = i === 0 ? Number(shown) : Math.min(1, Math.max(0, (opacity[id] ?? 0) + (shown ? step : -step)));
      if (opacity[id] > 0.001) {
        const p = placed[id];
        windows.push({
          id,
          name: WINDOW_NAMES[id],
          opacity: opacity[id],
          frame: out(p.frame),
          content: out(p.content),
          crop: p.crop,
          ...(id === 'agent' && { agent: agentPanel(agentNotes, wall, time, noteTime) }),
        });
      }
    }
    // The cards shown: each fades out over what comes after it, but the last; one after a beat fades in over it, one
    // after a card lies under it as that one fades out, its content (`content`) fading in only once that one is gone,
    // so that two cards' words never show together. A card's lines each fade in as they are read.
    const cardsShown = [];
    for (const card of cardSegments) {
      const last = card === segments.at(-1);
      if (time < card.start || (!last && time >= card.out + FADE.card)) continue;
      const before = segments[segments.indexOf(card) - 1];
      const fadeIn = before?.kind === 'beat' ? (time - card.start) / FADE.card : 1;
      const fadeOut = last ? 1 : 1 - (time - card.out) / FADE.card;
      const opacity = Math.max(0, Math.min(1, fadeIn, fadeOut));
      const content = before && before.kind !== 'beat' ? (time - card.start - FADE.card) / FADE.card : 1;
      const shown = { opacity, content: Math.max(0, Math.min(1, content)) };
      if (card.kind === 'part') cardsShown.push({ id: 'part', part: card.part, ...shown });
      else {
        const lines = card.lines.map((line) => ({
          text: line.text,
          opacity: Math.max(0, Math.min(1, (time - line.start) / FADE.window)),
        }));
        cardsShown.push({ id: card.id, ...shown, lines });
      }
    }
    const under = 1 - Math.max(0, ...cardsShown.map((c) => c.opacity));
    const pointer = pointerAt(moves, time);
    // The rail: the part of the beat shown, or of the beat a card holds, its progress, and the beat's title.
    const railBeat = segment.kind === 'card' && !previous ? null : beat;
    const railPart = segment.kind === 'part' && beat === next ? segment.part : (railBeat?.part ?? null);
    const partSpan = spans.get(railPart);
    const rail =
      railPart && partSpan && under > 0
        ? {
            part: railPart,
            progress: Math.max(0, Math.min(1, (time - partSpan.start) / (partSpan.end - partSpan.start))),
            beat:
              segment.kind === 'beat'
                ? {
                    title: segment.title,
                    opacity: Math.max(
                      0,
                      Math.min(1, (time - segment.start) / FADE.chapter, (segment.end - time) / FADE.chapter),
                    ),
                  }
                : null,
            opacity: under,
          }
        : null;
    const toOut = (p) => ({ x: (p.x - rect.x) * s, y: (p.y - rect.y) * s });
    states.push({
      t: time,
      frame: wall === null ? null : masterFrame(masterSeconds(wall), { fps, frames }),
      scale: s,
      windows,
      pointer:
        pointer && under > 0 ? { ...toOut(pointer), opacity: pointer.opacity * under, pressed: pointer.pressed } : null,
      rings: ringsAt(moves, time).map((r) => ({ ...toOut(r), progress: r.progress, opacity: r.opacity * under })),
      keys: segment.kind === 'beat' ? keysAt(keys, time) : null,
      rail,
      fast: fast > 0 ? { rate: FAST.rate, opacity: fast } : null,
      cards: cardsShown,
    });
  }
  const cues = segments.flatMap((segment) =>
    segment.lines.map((line) => ({ ...line, card: segment.kind === 'card', beat: segment.id })),
  );
  // The chapters: the parts, each from its card, when the cut has their cards, else the beats; a card between the
  // title card and the end card (the introduction) is a chapter of its own, which those two join.
  const chapters = segments
    .filter((segment) => (partCards.length ? segment.kind !== 'beat' : segment.kind !== 'part'))
    .map((segment) => ({
      start: segment.start,
      title: segment.title,
      id: segment.id,
      card: segment.kind === 'card' && (segment === segments[0] || segment === segments.at(-1)),
    }));
  return {
    duration,
    parts: parts.map(({ number, title, what }) => ({ number, title, what })),
    frames: states,
    moves: { planned: movesOf(shots), kept: movesOf(camera) },
    cues,
    chapters,
    segments: segments.map((segment) => ({
      kind: segment.kind,
      id: segment.id,
      number: segment.number ?? null,
      part: segment.part ?? null,
      title: segment.title,
      start: segment.start,
      clear: segment.clear ?? segment.start,
      end: segment.end,
      linesStart: segment.lines[0]?.start ?? segment.start,
      linesEnd: segment.lines.at(-1)?.end ?? segment.end,
      fast: segment.pieces?.filter((p) => p.rate > 1).reduce((sum, p) => sum + (p.b - p.a) / 1000, 0) ?? 0,
    })),
  };
}
