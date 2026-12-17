/**
 * The live view of a stopped page, which the run channel (`@piwitests/core/run-channel`) and the hub's WebSocket
 * (`@piwitests/core/run-hub`) carry: JPEG frames of the page as it paints, from a worker to the viewers that asked for
 * them, and the input a viewer plays on the page through it, a closed set of mouse, wheel, key and text events the
 * worker plays with `page.mouse` and `page.keyboard`. Every coordinate is in the CSS pixels of the page's viewport,
 * which each frame and each image of a stopped page names (`width`, `height`): a point on an image is
 * `x * width / naturalWidth`, whatever the image's own size or the page's device scale factor. Nothing here evaluates
 * code: a key is one of Playwright's key names, a text is inserted as typed text.
 */

import { hideSecretsInUrl } from './mask';

/** The largest frame a view asks for, in pixels: a larger viewport is scaled down to fit. */
export const MAX_VIEW_WIDTH = 1280;
export const MAX_VIEW_HEIGHT = 800;
/** The JPEG quality a view asks for. */
export const VIEW_QUALITY = 60;
/** The JPEG quality of the sharper image a view sends of a page that stood still. */
export const STILL_QUALITY = 90;
/** The longest frame sent, in bytes of JPEG: a longer one is dropped. */
export const MAX_VIEW_FRAME = 384 * 1024;
/** The longest frame's data, in characters of base64. */
export const MAX_VIEW_FRAME_BASE64 = 4 * Math.ceil(MAX_VIEW_FRAME / 3);
/** The most frames a view sends a second: a faster page has its latest frame sent at that pace, the others dropped. */
export const MAX_VIEW_FPS = 10;
/** The most frames a lane's viewer asks a second (`LanePace`): a focused lane, or a page in a window of its own. */
export const MAX_LANE_FPS = 15;
/** The frames a second a lane shown among others asks, as a tile. */
export const TILE_LANE_FPS = 5;
/** The smallest frame a lane's viewer asks, in pixels each way (`LanePace`). */
export const MIN_LANE_SIDE = 64;
/** The lowest and the highest JPEG quality a lane's viewer may ask of a moving page's frames (`LanePace.quality`). */
export const MIN_LANE_QUALITY = 30;
export const MAX_LANE_QUALITY = 90;

/**
 * How a viewer shows a lane's frames: the most it takes a second (1 to `MAX_LANE_FPS`), the largest frame it draws, in
 * device pixels (`MIN_LANE_SIDE` to `MAX_VIEW_WIDTH` by `MAX_VIEW_HEIGHT`): the CSS pixels it draws at times the
 * screen's pixel ratio, and, when it names one, the JPEG quality of a moving page's frames (`MIN_LANE_QUALITY` to
 * `MAX_LANE_QUALITY`; `VIEW_QUALITY` when none names one). The worker sends the frames of a page at the fastest pace,
 * the largest size and the highest quality its viewers ask.
 */
export interface LanePace {
  fps: number;
  width: number;
  height: number;
  quality?: number;
}

/** The pace of a viewer that asks none: a stop's own view's (`MAX_VIEW_FPS`, `MAX_VIEW_WIDTH` by `MAX_VIEW_HEIGHT`). */
export const DEFAULT_LANE_PACE: LanePace = { fps: MAX_VIEW_FPS, width: MAX_VIEW_WIDTH, height: MAX_VIEW_HEIGHT };
/** The pace of a lane a viewer shows alone, at the largest size: `MAX_LANE_FPS`, `MAX_VIEW_WIDTH` by `MAX_VIEW_HEIGHT`. */
export const FOCUSED_LANE_PACE: LanePace = { fps: MAX_LANE_FPS, width: MAX_VIEW_WIDTH, height: MAX_VIEW_HEIGHT };

/** A pace a viewer may ask (`LanePace`), checked field by field; null for anything else. */
export function readLanePace(value: unknown): LanePace | null {
  if (typeof value !== 'object' || value === null) return null;
  const { fps, width, height } = value as Record<string, unknown>;
  const { quality } = value as Record<string, unknown>;
  const within = (n: unknown, min: number, max: number): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
  if (quality !== undefined && !within(quality, MIN_LANE_QUALITY, MAX_LANE_QUALITY)) return null;
  return within(fps, 1, MAX_LANE_FPS) &&
    within(width, MIN_LANE_SIDE, MAX_VIEW_WIDTH) &&
    within(height, MIN_LANE_SIDE, MAX_VIEW_HEIGHT)
    ? { fps, width, height, ...(quality === undefined ? {} : { quality }) }
    : null;
}

/**
 * What the viewers of one page ask together: the fastest pace, the largest size and the highest quality, a viewer that
 * names none asking `VIEW_QUALITY`; no quality when none names one, and `DEFAULT_LANE_PACE` for no viewer.
 */
export function fastestLanePace(paces: readonly LanePace[]): LanePace {
  if (!paces.length) return DEFAULT_LANE_PACE;
  const named = paces.some((pace) => pace.quality !== undefined);
  return {
    fps: Math.max(...paces.map((pace) => pace.fps)),
    width: Math.max(...paces.map((pace) => pace.width)),
    height: Math.max(...paces.map((pace) => pace.height)),
    ...(named ? { quality: Math.max(...paces.map((pace) => pace.quality ?? VIEW_QUALITY)) } : {}),
  };
}

/** The most input events one message carries. */
export const MAX_VIEW_EVENTS = 50;
/** The most input events played in a second, for each stop: a message past it is refused whole. */
export const MAX_VIEW_EVENT_RATE = 200;
/** The longest text one event inserts, in characters. */
export const MAX_VIEW_TEXT = 1000;
/** The largest coordinate an event or a pick names, in CSS pixels, and the largest viewport a frame names. */
export const MAX_VIEW_COORD = 10_000;
/** The largest scroll of one wheel event, in pixels each way. */
export const MAX_VIEW_WHEEL = 10_000;
/** The most keys a key press holds together: modifiers, then the key. */
const MAX_COMBO_KEYS = 5;

/** A mouse button, as Playwright names it. */
export type ViewButton = 'left' | 'right' | 'middle';

/** One event of a viewer's input, played on the stopped page in the order it comes. */
export type ViewInput =
  /** The pointer moves to `x`, `y`. */
  | { type: 'mouse'; action: 'move'; x: number; y: number }
  /**
   * The pointer moves to `x`, `y`, and a button goes down or up there: the `clickCount`th of a double or a triple click
   * when it says so (1 to 3, as the browser's `detail` counts them), which a worker that takes `input-clicks` plays.
   */
  | { type: 'mouse'; action: 'down' | 'up'; x: number; y: number; button: ViewButton; clickCount?: number }
  /** A click at `x`, `y`: 1 to 3 in a row (a double click is 2). */
  | { type: 'mouse'; action: 'click'; x: number; y: number; button: ViewButton; clickCount: number }
  /** The pointer moves to `x`, `y`, and the wheel scrolls there. */
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
  /**
   * A key goes down, up, or is pressed (down, then up). A key is one of Playwright's key names (`Enter`, `ArrowLeft`,
   * `KeyA`, `ControlOrMeta`) or a printable ASCII character; a press may hold modifiers first (`Shift+Tab`,
   * `ControlOrMeta+a`).
   */
  | { type: 'key'; action: 'down' | 'up' | 'press'; key: string }
  /**
   * Text typed as one insertion, without key events: what no key name writes (`é`, an emoji, a paste). No control
   * character but a tab and a line break (`isViewTextControl`).
   */
  | { type: 'text'; text: string }
  /** The option at `index` chosen in the list of a `<select>` the input opened (`ViewOverlay`'s `list`). */
  | { type: 'choose'; index: number }
  /** An entry of the page's context menu the input opened (`ViewOverlay`'s `menu`). */
  | { type: 'menu'; action: ViewMenuAction };

/** What the page's context menu, as a view draws it, does. */
export type ViewMenuAction = 'back' | 'forward' | 'reload' | 'select-all';
const MENU_ACTIONS: readonly string[] = ['back', 'forward', 'reload', 'select-all'];

/** The most options of a `<select>` a view's list shows. */
export const MAX_VIEW_OPTIONS = 500;
/** The longest label of an option, or tooltip, a view shows, in characters: a longer one is cut. */
export const MAX_VIEW_LABEL = 300;

/** The CSS cursors a view shows over the page: any other shows as `default`. */
export const VIEW_CURSORS = [
  'default',
  'none',
  'context-menu',
  'help',
  'pointer',
  'progress',
  'wait',
  'cell',
  'crosshair',
  'text',
  'vertical-text',
  'alias',
  'copy',
  'move',
  'no-drop',
  'not-allowed',
  'grab',
  'grabbing',
  'all-scroll',
  'col-resize',
  'row-resize',
  'n-resize',
  'e-resize',
  's-resize',
  'w-resize',
  'ne-resize',
  'nw-resize',
  'se-resize',
  'sw-resize',
  'ew-resize',
  'ns-resize',
  'nesw-resize',
  'nwse-resize',
  'zoom-in',
  'zoom-out',
] as const;
export type ViewCursor = (typeof VIEW_CURSORS)[number];

/** An option of a `<select>`'s list: its label, its group's (empty for none), and whether it can be chosen. */
export interface ViewOption {
  label: string;
  group: string;
  disabled: boolean;
}

/**
 * What the page shows that its frames never carry, as the input that made it answers it, for the view to draw: the
 * cursor and the tooltip where the pointer stopped (`pointer`); the list of a `<select>` a press opened, under its box
 * (`list`, in CSS pixels of the viewport), which a `choose` answers; the browser's context menu at a point (`menu`),
 * whose entries a `menu` event plays, Back and Forward where the page's history has them.
 */
export type ViewOverlay =
  | { kind: 'pointer'; cursor: ViewCursor; title: string }
  | {
      kind: 'list';
      x: number;
      y: number;
      width: number;
      height: number;
      fontSize: number;
      selected: number;
      options: ViewOption[];
    }
  | { kind: 'menu'; x: number; y: number; back: boolean; forward: boolean };

/**
 * Playwright's key names: the codes of its US keyboard layout (`KeyA`, `Digit1`, `Enter`, `ArrowLeft`), the modifiers
 * (`Shift`, `Control`, `Alt`, `Meta`, and `ControlOrMeta`, which is `Meta` on macOS), and the keys of the keypad.
 */
const KEY_NAMES: ReadonlySet<string> = new Set([
  'Escape',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'Backquote',
  'Digit1',
  'Digit2',
  'Digit3',
  'Digit4',
  'Digit5',
  'Digit6',
  'Digit7',
  'Digit8',
  'Digit9',
  'Digit0',
  'Minus',
  'Equal',
  'Backslash',
  'Backspace',
  'Tab',
  'KeyQ',
  'KeyW',
  'KeyE',
  'KeyR',
  'KeyT',
  'KeyY',
  'KeyU',
  'KeyI',
  'KeyO',
  'KeyP',
  'BracketLeft',
  'BracketRight',
  'CapsLock',
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyF',
  'KeyG',
  'KeyH',
  'KeyJ',
  'KeyK',
  'KeyL',
  'Semicolon',
  'Quote',
  'Enter',
  'ShiftLeft',
  'Shift',
  'KeyZ',
  'KeyX',
  'KeyC',
  'KeyV',
  'KeyB',
  'KeyN',
  'KeyM',
  'Comma',
  'Period',
  'Slash',
  'ShiftRight',
  'ControlLeft',
  'Control',
  'MetaLeft',
  'Meta',
  'AltLeft',
  'Alt',
  'Space',
  'AltRight',
  'AltGraph',
  'MetaRight',
  'ContextMenu',
  'ControlRight',
  'PrintScreen',
  'ScrollLock',
  'Pause',
  'PageUp',
  'PageDown',
  'Insert',
  'Delete',
  'Home',
  'End',
  'ArrowLeft',
  'ArrowUp',
  'ArrowRight',
  'ArrowDown',
  'AudioVolumeMute',
  'AudioVolumeDown',
  'AudioVolumeUp',
  'MediaTrackNext',
  'MediaTrackPrevious',
  'MediaPlayPause',
  'NumLock',
  'NumpadDivide',
  'NumpadMultiply',
  'NumpadSubtract',
  'Numpad7',
  'Numpad8',
  'Numpad9',
  'Numpad4',
  'Numpad5',
  'Numpad6',
  'NumpadAdd',
  'Numpad1',
  'Numpad2',
  'Numpad3',
  'Numpad0',
  'NumpadDecimal',
  'NumpadEnter',
  'ControlOrMeta',
]);

/** The keys a press may hold before its key. */
const MODIFIERS: ReadonlySet<string> = new Set(['Alt', 'Control', 'Meta', 'Shift', 'ControlOrMeta']);

/** Whether `char` is a control character a text never carries: a C0 one but a tab and a line break, or DEL. */
export function isViewTextControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return (code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f;
}

/** Whether `key` is one key Playwright plays: one of its key names, or a printable ASCII character. */
export function isViewKey(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  if (key.length === 1) return key >= ' ' && key <= '~';
  return KEY_NAMES.has(key);
}

/**
 * Whether `combo` is a key press Playwright plays: a key, or modifiers then a key joined by `+` (`Shift+Tab`,
 * `ControlOrMeta++`), split as Playwright splits it.
 */
export function isViewKeyCombo(combo: unknown): combo is string {
  if (typeof combo !== 'string' || !combo || combo.length > 64) return false;
  const keys: string[] = [];
  let building = '';
  for (const char of combo) {
    if (char === '+' && building) {
      keys.push(building);
      building = '';
    } else {
      building += char;
    }
  }
  keys.push(building);
  if (keys.length > MAX_COMBO_KEYS) return false;
  const key = keys.pop()!;
  return isViewKey(key) && keys.every((modifier) => MODIFIERS.has(modifier));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A finite number from `min` to `max`. */
function isNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

/** Whether `x` and `y` are a point a view names: CSS pixels from 0 to `MAX_VIEW_COORD`. */
export function isViewPoint(x: unknown, y: unknown): boolean {
  return isNumber(x, 0, MAX_VIEW_COORD) && isNumber(y, 0, MAX_VIEW_COORD);
}

const BUTTONS: readonly string[] = ['left', 'right', 'middle'];

/** One event, checked field by field; why not, as a sentence, when it is not one. */
function readEvent(value: unknown): ViewInput | string {
  if (!isObject(value)) return 'is not an event.';
  const { type, action } = value;
  if (type === 'mouse' || type === 'wheel') {
    const { x, y } = value;
    if (!isViewPoint(x, y)) return `needs x and y, CSS pixels from 0 to ${MAX_VIEW_COORD}.`;
    const at = { x: x as number, y: y as number };
    if (type === 'wheel') {
      const { deltaX, deltaY } = value;
      if (!isNumber(deltaX, -MAX_VIEW_WHEEL, MAX_VIEW_WHEEL) || !isNumber(deltaY, -MAX_VIEW_WHEEL, MAX_VIEW_WHEEL)) {
        return `needs deltaX and deltaY, pixels from -${MAX_VIEW_WHEEL} to ${MAX_VIEW_WHEEL}.`;
      }
      return { type, ...at, deltaX, deltaY };
    }
    if (action === 'move') return { type, action, ...at };
    if (action !== 'down' && action !== 'up' && action !== 'click') {
      return 'is a mouse event whose action is not move, down, up or click.';
    }
    const button = value.button === undefined ? 'left' : value.button;
    if (typeof button !== 'string' || !BUTTONS.includes(button))
      return 'names a button other than left, right or middle.';
    const clickCount = value.clickCount === undefined && action !== 'click' ? undefined : (value.clickCount ?? 1);
    if (clickCount !== undefined && (!isNumber(clickCount, 1, 3) || !Number.isInteger(clickCount))) {
      return 'needs a clickCount from 1 to 3.';
    }
    if (action !== 'click') {
      return { type, action, ...at, button: button as ViewButton, ...(clickCount === undefined ? {} : { clickCount }) };
    }
    return { type, action, ...at, button: button as ViewButton, clickCount: clickCount! };
  }
  if (type === 'key') {
    if (action !== 'down' && action !== 'up' && action !== 'press') {
      return 'is a key event whose action is not down, up or press.';
    }
    const { key } = value;
    const known = action === 'press' ? isViewKeyCombo(key) : isViewKey(key);
    return known
      ? { type, action, key: key as string }
      : `names a key Playwright does not play: ${JSON.stringify(String(key).slice(0, 64))}.`;
  }
  if (type === 'text') {
    const { text } = value;
    if (typeof text !== 'string' || !text || text.length > MAX_VIEW_TEXT || [...text].some(isViewTextControl)) {
      return `needs a text of 1 to ${MAX_VIEW_TEXT} characters, with no control character but a tab or a line break.`;
    }
    return { type, text };
  }
  if (type === 'choose') {
    const { index } = value;
    return Number.isInteger(index) && isNumber(index, 0, MAX_VIEW_OPTIONS - 1)
      ? { type, index: index as number }
      : `needs the index of an option, from 0 to ${MAX_VIEW_OPTIONS - 1}.`;
  }
  if (type === 'menu') {
    return typeof action === 'string' && MENU_ACTIONS.includes(action)
      ? { type, action: action as ViewMenuAction }
      : 'is a menu event whose action is not back, forward, reload or select-all.';
  }
  return 'is of a type other than mouse, wheel, key, text, choose or menu.';
}

/** A label a view shows: a string of at most `MAX_VIEW_LABEL` characters; null otherwise. */
function readLabel(value: unknown): string | null {
  return typeof value === 'string' && value.length <= MAX_VIEW_LABEL ? value : null;
}

/** An overlay a worker's answer carries, checked field by field; null when it is not one. */
export function readViewOverlay(value: unknown): ViewOverlay | null {
  if (!isObject(value)) return null;
  if (value.kind === 'pointer') {
    const { cursor } = value;
    const title = readLabel(value.title);
    if (typeof cursor !== 'string' || !(VIEW_CURSORS as readonly string[]).includes(cursor) || title === null) {
      return null;
    }
    return { kind: 'pointer', cursor: cursor as ViewCursor, title };
  }
  if (value.kind === 'menu') {
    const { x, y, back, forward } = value;
    if (!isViewPoint(x, y) || typeof back !== 'boolean' || typeof forward !== 'boolean') return null;
    return { kind: 'menu', x: x as number, y: y as number, back, forward };
  }
  if (value.kind !== 'list') return null;
  const { x, y, width, height, fontSize, selected, options } = value;
  if (!isNumber(x, -MAX_VIEW_COORD, MAX_VIEW_COORD) || !isNumber(y, -MAX_VIEW_COORD, MAX_VIEW_COORD)) return null;
  if (!isNumber(width, 0, MAX_VIEW_COORD) || !isNumber(height, 0, MAX_VIEW_COORD) || !isNumber(fontSize, 1, 100)) {
    return null;
  }
  if (!Array.isArray(options) || !options.length || options.length > MAX_VIEW_OPTIONS) return null;
  if (!Number.isInteger(selected) || !isNumber(selected, -1, options.length - 1)) return null;
  const read: ViewOption[] = [];
  for (const option of options) {
    if (!isObject(option) || typeof option.disabled !== 'boolean') return null;
    const label = readLabel(option.label);
    const group = readLabel(option.group);
    if (label === null || group === null) return null;
    read.push({ label, group, disabled: option.disabled });
  }
  return { kind: 'list', x, y, width, height, fontSize, selected: selected as number, options: read };
}

/**
 * A viewer's input, checked event by event: 1 to `MAX_VIEW_EVENTS` events; why not, as a sentence, when one of them is
 * not an event this version plays.
 */
export function readViewInput(value: unknown): ViewInput[] | string {
  if (!Array.isArray(value) || value.length === 0) return 'The input needs its events.';
  if (value.length > MAX_VIEW_EVENTS) return `The input carries ${MAX_VIEW_EVENTS} events at most.`;
  const events: ViewInput[] = [];
  for (const [i, raw] of value.entries()) {
    const event = readEvent(raw);
    if (typeof event === 'string') return `Event ${i + 1} ${event}`;
    events.push(event);
  }
  return events;
}

/** Base64, as a frame's data is written. */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Whether `data` is a frame's data: base64, not empty, at most `MAX_VIEW_FRAME_BASE64` characters. */
export function isViewFrameData(data: unknown): data is string {
  return typeof data === 'string' && data.length > 0 && data.length <= MAX_VIEW_FRAME_BASE64 && BASE64.test(data);
}

/** Whether `width` and `height` name a viewport: whole CSS pixels from 1 to `MAX_VIEW_COORD`. */
export function isViewSize(width: unknown, height: unknown): boolean {
  return (
    isNumber(width, 1, MAX_VIEW_COORD) &&
    Number.isInteger(width) &&
    isNumber(height, 1, MAX_VIEW_COORD) &&
    Number.isInteger(height)
  );
}

/** The frame size a view of a viewport asks for: the viewport, scaled down to fit `MAX_VIEW_WIDTH` by `MAX_VIEW_HEIGHT`. */
export function viewSize(viewport: { width: number; height: number }): { width: number; height: number } {
  return fitViewSize(viewport, MAX_VIEW_WIDTH, MAX_VIEW_HEIGHT);
}

/** A viewport scaled down, its proportions kept, to fit `maxWidth` by `maxHeight` pixels; a smaller one as it is. */
export function fitViewSize(
  viewport: { width: number; height: number },
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const width = Math.max(2, Math.round(viewport.width));
  const height = Math.max(2, Math.round(viewport.height));
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(2, Math.floor(width * scale)), height: Math.max(2, Math.floor(height * scale)) };
}

/** At most `limit` units in each second: `take(n)` says whether `n` more fit, and counts them when they do. */
export class RateWindow {
  private start = -Infinity;
  private used = 0;

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}

  take(n: number): boolean {
    const at = this.now();
    if (at - this.start >= 1000) {
      this.start = at;
      this.used = 0;
    }
    if (this.used + n > this.limit) return false;
    this.used += n;
    return true;
  }
}

export interface LatestPacerOptions<T> {
  /** The least time between two sends. */
  intervalMs: number;
  /** The least time after `item` went before the next one goes, when longer than `intervalMs`: a heavier item waits longer. */
  spacing?(item: T): number;
  send(item: T): void;
  /** Whether the way out is backed up: the item waits, and the latest one goes once it is not. */
  busy?(): boolean;
  now?(): number;
}

/**
 * Sends the latest item offered, at most one each `intervalMs` (longer after an item its `spacing` holds longer) and
 * none while `busy`: an item offered before the one waiting went takes its place, so one waits at most, whatever comes
 * in.
 */
export class LatestPacer<T> {
  private pending: { item: T } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = -Infinity;
  /** The least time after the item sent last before the next goes. */
  private gap: number;
  private closed = false;

  constructor(private readonly options: LatestPacerOptions<T>) {
    this.gap = options.intervalMs;
  }

  offer(item: T): void {
    if (this.closed) return;
    this.pending = { item };
    this.pump();
  }

  /** Whether an item waits. */
  get waiting(): boolean {
    return this.pending !== null;
  }

  /** Send the item waiting when its time came and the way out is free; else try again later. */
  pump(): void {
    if (this.closed || !this.pending || this.timer) return;
    const now = this.options.now?.() ?? Date.now();
    const wait = this.last + this.gap - now;
    const busy = wait <= 0 && !!this.options.busy?.();
    if (wait > 0 || busy) {
      this.timer = setTimeout(
        () => {
          this.timer = null;
          this.pump();
        },
        busy ? this.options.intervalMs : wait,
      );
      (this.timer as { unref?: () => void }).unref?.();
      return;
    }
    const { item } = this.pending;
    this.pending = null;
    this.last = now;
    this.gap = Math.max(this.options.intervalMs, this.options.spacing?.(item) ?? 0);
    this.options.send(item);
  }

  /** Nothing more is sent: the item waiting is dropped. */
  close(): void {
    this.closed = true;
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** The most screencast frames a view holds unacknowledged: more than Playwright keeps in flight for one client. */
export const MAX_HELD_FRAMES = 8;

type HeldFrame = { timer: ReturnType<typeof setTimeout>; resolve: () => void };

/**
 * When a view acknowledges its page's screencast frames: one each `intervalMs` at most, so a browser that waits for
 * frames' acknowledgments before it paints more (Chromium, Firefox) paints no more for the view alone. Playwright keeps
 * several frames of a client in flight (about five on Chromium), so a frame that comes while others wait waits too,
 * until an interval after the one before it: acknowledged at once, it would let the browser paint another. `next()` is
 * what the screencast's `onFrame` returns for a frame: nothing, to acknowledge it at once, or a promise that settles
 * once it is acknowledged. `MAX_HELD_FRAMES` wait at most: a frame that comes while that many wait was not waited for
 * (another client of the page's screencast, a test's video or its trace's images, acknowledges each frame at once), and
 * is acknowledged at once, so the frames held stay few whatever the browser paints.
 */
export class FrameAcks {
  private due = -Infinity;
  private readonly waiting = new Set<HeldFrame>();
  private closed = false;

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  next(): Promise<void> | undefined {
    if (this.closed || this.waiting.size >= MAX_HELD_FRAMES) return undefined;
    const now = this.now();
    // An interval after the frame before, which waits `waiting.size` intervals at most.
    this.due = Math.min(Math.max(now, this.due + this.intervalMs), now + this.intervalMs * (this.waiting.size + 1));
    if (this.due <= now) return undefined;
    const wait = this.due - now;
    return new Promise<void>((resolve) => {
      const held: HeldFrame = { timer: setTimeout(() => this.release(held), wait), resolve };
      (held.timer as { unref?: () => void }).unref?.();
      this.waiting.add(held);
    });
  }

  /** How many frames wait for their acknowledgment. */
  get holding(): number {
    return this.waiting.size;
  }

  /** The frames waiting are acknowledged now, and every later one at once. */
  close(): void {
    this.closed = true;
    for (const held of this.waiting) this.release(held);
  }

  private release(held: HeldFrame): void {
    if (!this.waiting.delete(held)) return;
    clearTimeout(held.timer);
    held.resolve();
  }
}

/** The most pages a `lane-pages` lists, the page shown always among them. */
export const MAX_LANE_PAGES = 16;

/** The most pages of a lane its viewers pin at once (`pins`). */
export const MAX_LANE_PINS = 4;

/** The longest address of a page a `lane-pages` carries, its credentials hidden. */
export const MAX_LANE_PAGE_URL = 2048;

/** A page of a lane, as `lane-pages` lists it and a `lane-frame` names it (`page`): `p` and a number of the worker's. */
export function isLanePageId(value: unknown): value is string {
  return typeof value === 'string' && /^p[1-9]\d{0,8}$/.test(value);
}

/**
 * An open page of a worker's lane: its id (`isLanePageId`), its address with its credentials hidden (at most
 * `MAX_LANE_PAGE_URL` characters), its viewport (null for a page without one), and whether the lane shows it now.
 */
export interface LanePage {
  page: string;
  url: string;
  width: number | null;
  height: number | null;
  shown: boolean;
}

/** The pages of a `lane-pages`, each checked, its address cut and its credentials hidden again; null when not a list. */
export function readLanePages(value: unknown): LanePage[] | null {
  if (!Array.isArray(value)) return null;
  const pages: LanePage[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, MAX_LANE_PAGES)) {
    if (!isObject(entry) || !isLanePageId(entry.page) || seen.has(entry.page)) continue;
    const { page, url, width, height, shown } = entry;
    if (typeof url !== 'string' || typeof shown !== 'boolean') continue;
    const viewport =
      width === null && height === null ? null : isViewSize(width, height) ? { width, height } : undefined;
    if (viewport === undefined) continue;
    seen.add(page);
    pages.push({
      page,
      url: hideSecretsInUrl(url.slice(0, MAX_LANE_PAGE_URL)),
      width: (viewport?.width as number | undefined) ?? null,
      height: (viewport?.height as number | undefined) ?? null,
      shown,
    });
  }
  return pages;
}
