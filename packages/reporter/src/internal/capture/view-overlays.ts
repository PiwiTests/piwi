/**
 * What a viewer's input shows on the page that its frames never carry, read in the page as the input plays, for the
 * view to draw (`ViewOverlay` of `@piwitests/core/run-view`): a `<select>`'s list, which a press on it or Space, F4 or
 * Alt+Down on it opens in place of the browser's (the press is not played, and its option is chosen by `choose`); the
 * browser's context menu, at a page's `contextmenu` event no listener of the page prevented, whose entries `menu`
 * plays; and the cursor and tooltip where the pointer stopped. A `<select>` whose `autocomplete` names a secret (`SECRET_AUTOCOMPLETE`)
 * opens no list, and every label and tooltip goes with the credentials in it hidden, and the values the attempt knows.
 * Every read and play goes through the caller's `internalCall`, and every read is best-effort: one that fails shows
 * nothing, and the event plays as it would without it.
 */
import type { ElementHandle, JSHandle, Page } from '@playwright/test';
import { SECRET_AUTOCOMPLETE, cutText, hideKnownValues, hideSecretsInText } from '@piwitests/core/mask';
import {
  MAX_VIEW_LABEL,
  MAX_VIEW_OPTIONS,
  VIEW_CURSORS,
  type ViewCursor,
  type ViewInput,
  type ViewOverlay,
} from '@piwitests/core/run-view';
import { knownSecrets } from './lane-layers.js';
import { within } from './live-mask.js';

/** How long the page has to say whether a context menu opens, after the press that may open it. */
const MENU_WAIT_MS = 500;
/** The keys that open a focused `<select>`'s list, as a view sends a press. */
const OPENS_LIST: ReadonlySet<string> = new Set([' ', 'Space', 'F4', 'Alt+ArrowDown', 'Alt+ArrowUp']);
/** The keys that open the browser's context menu. */
const OPENS_MENU: ReadonlySet<string> = new Set(['ContextMenu', 'Shift+F10']);

/** The `<select>` elements that hold a secret, which open no list. */
const SECRET_SELECT = SECRET_AUTOCOMPLETE.map((token) => `select[autocomplete~="${token}" i]`).join(', ');

/** What one viewer's input keeps between its messages. */
export interface OverlayState {
  /** The `<select>` whose list the view shows, which `choose` answers. */
  list: ElementHandle | null;
  /** A left button's press opened the list: its release is not played. */
  skipUp: boolean;
  /** The cursor and tooltip the view was told last. */
  pointer: string | null;
}

export function freshOverlays(): OverlayState {
  return { list: null, skipUp: false, pointer: null };
}

/** A label or a tooltip as it leaves the worker. */
function shown(text: string): string {
  return hideKnownValues(cutText(hideSecretsInText(text), MAX_VIEW_LABEL - 40), knownSecrets()).slice(
    0,
    MAX_VIEW_LABEL,
  );
}

// ── Run in the page: each function stands alone, its source serialized; the page's objects are `any` ──────────────

/** The `<select>` at a point that shows a list when pressed, through open shadow roots; null for none or a secret. */
function selectAt({ x, y, secret }: { x: number; y: number; secret: string }): any {
  let element: any = (globalThis as any).document.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  const opens =
    element?.localName === 'select' &&
    !element.multiple &&
    element.size <= 1 &&
    !element.disabled &&
    !element.matches(secret);
  return opens ? element : null;
}

/** The focused `<select>` that shows a list, through open shadow roots; null for none or a secret. */
function focusedSelect({ secret }: { secret: string }): any {
  let element: any = (globalThis as any).document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const opens =
    element?.localName === 'select' &&
    !element.multiple &&
    element.size <= 1 &&
    !element.disabled &&
    !element.matches(secret);
  return opens ? element : null;
}

/** A `<select>`'s box, font size and options, at most `max`; focuses it, as a press does. */
function describeList(select: any, max: number) {
  select.focus();
  const box = select.getBoundingClientRect();
  const options: any[] = [...select.options].slice(0, max);
  return {
    x: box.x as number,
    y: box.y as number,
    width: box.width as number,
    height: box.height as number,
    fontSize: parseFloat((globalThis as any).getComputedStyle(select).fontSize) || 13,
    selected: select.selectedIndex < options.length ? (select.selectedIndex as number) : -1,
    options: options.map((option) => {
      const group = option.parentElement?.localName === 'optgroup' ? option.parentElement : null;
      return {
        label: String(option.label),
        group: group ? String(group.label) : '',
        disabled: !!option.disabled || !!group?.disabled,
      };
    }),
  };
}

/** Chooses the option `index` of a `<select>`, with the events a person's choice fires. */
function chooseOption(select: any, index: number): void {
  if (index >= select.options.length || select.selectedIndex === index || select.options[index].disabled) return;
  const page = globalThis as any;
  select.selectedIndex = index;
  select.dispatchEvent(new page.Event('input', { bubbles: true, composed: true }));
  select.dispatchEvent(new page.Event('change', { bubbles: true }));
}

/**
 * The CSS cursor and the tooltip the page shows at a point: `auto` read as the browser does (a text cursor over text
 * or a text field), the `title` of the element or its closest ancestor that has one, through open shadow roots.
 */
function pointerAt({ x, y }: { x: number; y: number }): { cursor: string; title: string } {
  const page = globalThis as any;
  const doc = page.document;
  let element: any = doc.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (!element) return { cursor: 'default', title: '' };
  let titled: any = element;
  while (titled && !(typeof titled.title === 'string' && titled.title)) {
    titled = titled.parentElement ?? (titled.getRootNode().host || null);
  }
  const title: string = titled ? titled.title : '';
  const style = page.getComputedStyle(element);
  if (style.cursor !== 'auto') return { cursor: style.cursor, title };
  if (element.isContentEditable || element.localName === 'textarea') return { cursor: 'text', title };
  if (element.localName === 'input') {
    const typed = ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(element.type);
    return { cursor: typed ? 'text' : 'default', title };
  }
  if (style.userSelect === 'none') return { cursor: 'default', title };
  const node = doc.caretRangeFromPoint?.(x, y)?.startContainer;
  if (node?.nodeType !== 3 || !node.textContent?.trim()) return { cursor: 'default', title };
  const text = doc.createRange();
  text.selectNodeContents(node);
  const over = [...text.getClientRects()].some((r: any) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  return { cursor: over ? 'text' : 'default', title };
}

/**
 * Listens for the page's next `contextmenu` event: once the page's own listeners ran, whether one prevented it (a menu
 * of the page's own), and where. Null when none comes within `ms`.
 */
function nextContextMenu(ms: number): { next: Promise<{ prevented: boolean; x: number; y: number } | null> } {
  const page = globalThis as any;
  return {
    next: new Promise((resolve) => {
      const done = (value: { prevented: boolean; x: number; y: number } | null) => {
        page.removeEventListener('contextmenu', listen, true);
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => done(null), ms);
      function listen(event: any) {
        setTimeout(() => done({ prevented: !!event.defaultPrevented, x: event.clientX, y: event.clientY }));
      }
      page.addEventListener('contextmenu', listen, true);
    }),
  };
}

/** Whether the page's history goes back and forward from here. */
function historyMoves(): [boolean, boolean] {
  const page = globalThis as any;
  return [page.navigation?.canGoBack ?? page.history.length > 1, page.navigation?.canGoForward ?? false];
}

/** Selects all of the page, as the context menu's Select all does. */
function selectAll(): void {
  (globalThis as any).document.execCommand('selectAll');
}

// ── Played in the worker ──────────────────────────────────────────────────────────────────────────────────────────

/** The `<select>` `find` names opens its list in the view: kept for `choose`, its description the overlay. */
async function openList(page: Page, state: OverlayState, find: () => Promise<JSHandle>): Promise<ViewOverlay | null> {
  const handle = await find();
  const element = handle.asElement();
  if (!element) {
    await handle.dispose();
    return null;
  }
  await state.list?.dispose().catch(() => {});
  state.list = element;
  const list = await element.evaluate(describeList, MAX_VIEW_OPTIONS);
  if (!list.options.length) return null;
  return {
    kind: 'list',
    ...list,
    options: list.options.map((option) => ({ ...option, label: shown(option.label), group: shown(option.group) })),
  };
}

/** A view's entry of the context menu, played on the page. */
async function playMenu(page: Page, action: Extract<ViewInput, { type: 'menu' }>['action']): Promise<void> {
  if (action === 'back') await page.goBack({ waitUntil: 'commit' }).catch(() => null);
  else if (action === 'forward') await page.goForward({ waitUntil: 'commit' }).catch(() => null);
  else if (action === 'reload') await page.reload({ waitUntil: 'commit' }).catch(() => null);
  else await page.evaluate(selectAll);
}

/** Whether `event` may open the browser's context menu. */
function mayOpenMenu(event: ViewInput): boolean {
  if (event.type === 'mouse') return event.action !== 'move' && event.action !== 'up' && event.button === 'right';
  return event.type === 'key' && event.action === 'press' && OPENS_MENU.has(event.key);
}

/**
 * Plays one event of a viewer's input (`play`), or in its place what the view drew answers (`choose`, `menu`, a press
 * that opens a `<select>`'s list), and what it showed that the frames do not carry: the list it opened, or the context
 * menu; null for neither.
 */
export async function playWithOverlays(
  page: Page,
  event: ViewInput,
  state: OverlayState,
  play: () => Promise<void>,
): Promise<ViewOverlay | null> {
  if (event.type === 'choose') {
    const list = state.list;
    state.list = null;
    if (list) await list.evaluate(chooseOption, event.index).finally(() => list.dispose().catch(() => {}));
    return null;
  }
  if (event.type === 'menu') {
    await playMenu(page, event.action);
    return null;
  }
  const secret = SECRET_SELECT;
  if (event.type === 'mouse' && (event.action === 'down' || event.action === 'click') && event.button === 'left') {
    const at = { x: event.x, y: event.y, secret };
    const list = await openList(page, state, () => page.evaluateHandle(selectAt, at)).catch(() => null);
    if (list) {
      state.skipUp = event.action === 'down';
      return list;
    }
  }
  if (event.type === 'mouse' && event.action === 'up' && event.button === 'left' && state.skipUp) {
    state.skipUp = false;
    return null;
  }
  if (event.type === 'key' && event.action === 'press' && OPENS_LIST.has(event.key)) {
    const list = await openList(page, state, () => page.evaluateHandle(focusedSelect, { secret })).catch(() => null);
    if (list) return list;
  }
  const watching = mayOpenMenu(event)
    ? await page.evaluateHandle(nextContextMenu, MENU_WAIT_MS * 2).catch(() => null)
    : null;
  try {
    await play();
    if (!watching) return null;
    const menu = await within(
      watching.evaluate((watched) => watched.next).catch(() => null),
      MENU_WAIT_MS,
    );
    if (!menu || menu.prevented) return null;
    const moves = await page.evaluate(historyMoves).catch(() => null);
    if (!moves) return null;
    const [back, forward] = moves;
    return { kind: 'menu', x: Math.max(0, menu.x), y: Math.max(0, menu.y), back, forward };
  } finally {
    void watching?.dispose().catch(() => {});
  }
}

/** A CSS cursor as a view shows it: the keyword a list ends with, `default` for one it does not show. */
function viewCursor(cursor: string): ViewCursor {
  const keyword = cursor.split(',').pop()!.trim();
  if (keyword === 'auto') return 'default';
  return (VIEW_CURSORS as readonly string[]).includes(keyword) ? (keyword as ViewCursor) : 'default';
}

/**
 * The cursor and the tooltip where a message of input left the pointer, with no button held: its last move, click or
 * release; null when it named none, or they are what the view was told last.
 */
export async function pointerAfter(
  page: Page,
  events: readonly ViewInput[],
  state: OverlayState,
  held: boolean,
): Promise<ViewOverlay | null> {
  if (held || page.isClosed()) return null;
  let last: Extract<ViewInput, { type: 'mouse' }> | null = null;
  for (const event of events) {
    if (event.type === 'mouse' && (event.action === 'move' || event.action === 'click' || event.action === 'up')) {
      last = event;
    }
  }
  if (!last) return null;
  const read = await page.evaluate(pointerAt, { x: last.x, y: last.y }).catch(() => null);
  if (!read) return null;
  const overlay: ViewOverlay = { kind: 'pointer', cursor: viewCursor(read.cursor), title: shown(read.title) };
  const key = `${overlay.cursor}\n${overlay.title}`;
  if (key === state.pointer) return null;
  state.pointer = key;
  return overlay;
}
