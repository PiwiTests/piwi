// The worker's side of the run window: streams each test's page to it, plays the input it sends back on the page, and
// moves a headed worker's window on and off the screen. In a run the run window did not start (no POC_HOST), nothing.
import { test as base, expect } from '@playwright/test';
import { FrameAcks } from '@piwitests/core/run-view';

const HOST = process.env.POC_HOST;
const TOKEN = process.env.POC_TOKEN ?? '';
/** Frames a second and their JPEG quality while the page changes, until the run window's Settings change them. */
const FPS = Number(process.env.POC_FPS ?? 15);
const QUALITY = Number(process.env.POC_QUALITY ?? 85);
/** How long the page stays unchanged before the run window gets one lossless frame of it. */
const STILL_AFTER_MS = 300;
const HEADED = process.env.POC_HEADED === '1';
const OFF_SCREEN = { left: -16000, top: -16000 };
/** Frames waiting to go while the connection is this far behind are dropped: the latest one alone matters. */
const MAX_BUFFERED = 4 * 1024 * 1024;
const KEY_CODES = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};
/** The editing commands Chromium runs for a macOS shortcut, which a key event alone does not run there. */
const MAC_COMMANDS = { KeyA: 'selectAll', KeyX: 'cut', KeyC: 'copy', KeyZ: 'undo' };
const MOUSE_ACTIONS = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' };

export const test = base.extend({
  // The worker's connection, for all its tests: its lane is its slot in the run (`parallelIndex`).
  runWindow: [
    async ({}, use, workerInfo) => {
      if (!HOST) return use(null);
      const lane = workerInfo.parallelIndex;
      const socket = new WebSocket(`${HOST}/?role=worker&lane=${lane}&token=${TOKEN}`);
      socket.binaryType = 'arraybuffer';
      const open = await new Promise((resolve) => {
        socket.addEventListener('open', () => resolve(true), { once: true });
        socket.addEventListener('error', () => resolve(false), { once: true });
      });
      if (!open) return use(null);
      // `popped` is where the person put the lane's window: each next test's window opens there too.
      const link = {
        lane,
        socket,
        popped: null,
        settings: { fps: FPS, quality: QUALITY, still: true },
        onMessage: null,
      };
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'popout') link.popped = message.back ? null : message.bounds;
        if (message.type === 'settings')
          link.settings = { fps: message.fps, quality: message.quality, still: message.still };
        link.onMessage?.(message);
      });
      await use(link);
      socket.close();
    },
    { scope: 'worker' },
  ],

  stream: [
    async ({ page, runWindow, browserName }, use, testInfo) => {
      if (!runWindow) return use();
      const { socket, lane } = runWindow;
      // Input and window moves go through DevTools, so none shows among the test's steps or in its trace.
      const cdp = browserName === 'chromium' ? await page.context().newCDPSession(page) : null;
      if (cdp && HEADED) await place(cdp, runWindow.popped ?? OFF_SCREEN).catch(() => {});
      const reply = (message) =>
        socket.readyState === WebSocket.OPEN &&
        socket.send(JSON.stringify({ ...message, lane, test: testInfo.testId }));
      let frames = 0;
      const sendFrame = (data, w, h, type) => {
        if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFERED) return;
        const header = Buffer.from(
          JSON.stringify({ lane, test: testInfo.testId, seq: frames++, sentAt: Date.now(), w, h, type }),
        );
        const length = Buffer.alloc(4);
        length.writeUInt32LE(header.length);
        socket.send(Buffer.concat([length, header, data]));
      };
      // While the page changes, JPEG frames; once it has stood still a moment, one lossless frame of it.
      let last = null;
      let moving = 0;
      let stillTimer = null;
      let ended = false;
      const sendStill = async () => {
        if (!runWindow.settings.still) return;
        const at = moving;
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
        if (shot && !ended && at === moving) sendFrame(Buffer.from(shot.data, 'base64'), last.w, last.h, 'image/png');
      };
      const onScreencastFrame = ({ data, viewportWidth, viewportHeight }) => {
        // A frame like the one before shows nothing new, and would cover the lossless one.
        if (last?.data.equals(data)) return;
        last = { data, w: viewportWidth, h: viewportHeight };
        moving++;
        sendFrame(data, viewportWidth, viewportHeight, 'image/jpeg');
        clearTimeout(stillTimer);
        if (cdp && runWindow.settings.still) stillTimer = setTimeout(() => void sendStill(), STILL_AFTER_MS);
      };
      const input = cdp ? controller(cdp, reply) : null;
      // Paced at the source: Chromium paints no more frames than the run window shows. New settings restart it.
      let acks = null;
      let screencast = null;
      const startScreencast = async () => {
        const { fps, quality } = runWindow.settings;
        const paced = (acks = new FrameAcks(1000 / fps));
        screencast = await page.screencast.start({
          size: { width: 1280, height: 720 },
          quality,
          onFrame: (frame) => {
            onScreencastFrame(frame);
            return paced.next();
          },
        });
      };
      const stopScreencast = async () => {
        acks?.close();
        await (screencast?.dispose ? screencast.dispose() : page.screencast.stop()).catch(() => {});
      };
      let restarts = Promise.resolve();
      runWindow.onMessage = (message) => {
        if (message.type === 'input') input?.push(message.event);
        else if (message.type === 'settings')
          restarts = restarts.then(async () => {
            if (ended) return;
            await stopScreencast();
            if (!ended) await startScreencast();
          });
        else if (message.type === 'popout' && cdp && HEADED)
          place(cdp, message.back ? OFF_SCREEN : message.bounds).catch((error) =>
            reply({ type: 'worker-error', message: String(error?.message ?? error) }),
          );
      };
      await startScreencast();
      reply({ type: 'stream-start', headed: HEADED, input: !!cdp });
      await use();
      ended = true;
      clearTimeout(stillTimer);
      runWindow.onMessage = null;
      await restarts;
      await stopScreencast();
      reply({ type: 'stream-end', frames });
      await cdp?.detach().catch(() => {});
    },
    { auto: true },
  ],
});

/**
 * The run window's input on one test's page, played in order, in CSS pixels of its viewport. A press or a key that
 * would open a `<select>` list opens the run window's own list instead: Chromium draws that list outside the page, so
 * no screencast shows it, and so does a right-click (or the context menu key) the page does not take for a menu of its
 * own: the run window draws the browser's menu. Copy reads the page's selected text for the person's clipboard; paste
 * types theirs. After a move or a release with no button held, the run window gets the page's cursor and tooltip there.
 */
function controller(cdp, reply) {
  let queue = Promise.resolve();
  let list = null;
  let heldUp = false;
  let heldKey = null;
  let pointer = { cursor: null, title: null };

  async function openList(expression) {
    const { result } = await cdp.send('Runtime.evaluate', { expression });
    if (!result.objectId) return false;
    if (list) await cdp.send('Runtime.releaseObject', { objectId: list }).catch(() => {});
    list = result.objectId;
    const described = await cdp.send('Runtime.callFunctionOn', {
      objectId: list,
      functionDeclaration: describeList.toString(),
      returnByValue: true,
    });
    reply({ type: 'list-open', ...described.result.value });
    return true;
  }

  /**
   * Watches for the page's next `contextmenu` event: when the page lets it through (no menu of its own), the run window
   * draws the browser's menu where it was asked for. The listener is in place once this returns; the event, later.
   */
  async function watchMenu() {
    const { result } = await cdp.send('Runtime.evaluate', { expression: `(${nextContextMenu})()` });
    if (!result.objectId) return;
    const watched = cdp.send('Runtime.awaitPromise', { promiseObjectId: result.objectId, returnByValue: true });
    Promise.all([watched, cdp.send('Page.getNavigationHistory')])
      .then(([{ result: menu }, { currentIndex, entries }]) => {
        if (!menu.value || menu.value.prevented) return;
        reply({ type: 'menu-open', ...menu.value, back: currentIndex > 0, forward: currentIndex < entries.length - 1 });
      })
      .catch(() => {});
  }

  async function play(event) {
    const modifiers = event.modifiers ?? 0;
    if (event.kind === 'mouse') {
      if (event.action === 'down' && event.button === 'left' && !modifiers) {
        if (await openList(`(${selectAt})(${Number(event.x)}, ${Number(event.y)})`)) return void (heldUp = true);
      }
      if (event.action === 'down' && event.button === 'right') await watchMenu();
      if (event.action === 'up' && heldUp) return void (heldUp = false);
      await cdp.send('Input.dispatchMouseEvent', {
        type: MOUSE_ACTIONS[event.action],
        x: event.x,
        y: event.y,
        button: event.button ?? 'none',
        buttons: event.buttons ?? 0,
        ...(event.action === 'move' ? {} : { clickCount: event.clickCount ?? 1 }),
        modifiers,
      });
      if (event.action !== 'down' && !event.buttons) {
        const { result } = await cdp.send('Runtime.evaluate', {
          expression: `(${pointerAt})(${Number(event.x)}, ${Number(event.y)})`,
          returnByValue: true,
        });
        const next = result.value;
        if (next && (next.cursor !== pointer.cursor || next.title !== pointer.title))
          reply({ type: 'pointer', ...(pointer = next) });
      }
    } else if (event.kind === 'wheel') {
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: event.x,
        y: event.y,
        deltaX: event.dx,
        deltaY: event.dy,
        modifiers,
      });
    } else if (event.kind === 'key') {
      if (event.action === 'down' && opensList(event) && (await openList(`(${focusedSelect})()`)))
        return void (heldKey = event.code);
      if (event.action === 'up' && heldKey === event.code) return void (heldKey = null);
      if (event.action === 'down' && (event.key === 'ContextMenu' || (event.key === 'F10' && modifiers === 8)))
        await watchMenu();
      await key(event);
    } else if (event.kind === 'pick' && list) {
      await cdp.send('Runtime.callFunctionOn', {
        objectId: list,
        functionDeclaration: chooseOption.toString(),
        arguments: [{ value: event.index }],
      });
    } else if (event.kind === 'copy') {
      const { result } = await cdp.send('Runtime.evaluate', {
        expression: `(${selectedText})()`,
        returnByValue: true,
      });
      if (result.value) reply({ type: 'clipboard', text: result.value });
    } else if (event.kind === 'paste') {
      await cdp.send('Input.insertText', { text: String(event.text) });
    } else if (event.kind === 'menu') {
      if (event.action === 'reload') await cdp.send('Page.reload');
      else if (event.action === 'selectAll')
        await cdp.send('Runtime.evaluate', { expression: "document.execCommand('selectAll')" });
      else if (event.action === 'back' || event.action === 'forward') {
        const { currentIndex, entries } = await cdp.send('Page.getNavigationHistory');
        const entry = entries[currentIndex + (event.action === 'back' ? -1 : 1)];
        if (entry) await cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
      }
    }
  }

  async function key(event) {
    const modifiers = event.modifiers ?? 0;
    const printable = [...event.key].length === 1;
    const windowsVirtualKeyCode = KEY_CODES[event.key] ?? (printable ? event.key.toUpperCase().charCodeAt(0) : 0);
    const common = { key: event.key, code: event.code, windowsVirtualKeyCode, modifiers };
    if (event.action === 'up') return cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
    // With Ctrl or Cmd held, a key types nothing: it is a shortcut.
    const text = modifiers & 6 ? undefined : printable ? event.key : event.key === 'Enter' ? '\r' : undefined;
    let command = process.platform === 'darwin' && modifiers & 4 ? MAC_COMMANDS[event.code] : undefined;
    if (command === 'undo' && modifiers & 8) command = 'redo';
    await cdp.send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      ...common,
      ...(text ? { text } : {}),
      ...(command ? { commands: [command] } : {}),
    });
  }

  return {
    push(event) {
      queue = queue
        .then(() => play(event))
        .catch((error) => reply({ type: 'worker-error', message: String(error?.message ?? error) }));
    },
  };
}

/** Whether a key opens a focused `<select>`'s list: Space, Alt+Up or Alt+Down, F4. */
function opensList(event) {
  const modifiers = event.modifiers ?? 0;
  if (event.key === ' ') return modifiers === 0;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return modifiers === 1;
  return event.key === 'F4';
}

// The functions below run in the page, through DevTools: each stands alone.

/** The `<select>` at a point that shows a list when pressed (through open shadow roots), else null. */
function selectAt(x, y) {
  let element = document.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  const opens = element instanceof HTMLSelectElement && !element.multiple && element.size <= 1 && !element.disabled;
  return opens ? element : null;
}

/** The focused `<select>` that shows a list (through open shadow roots), else null. */
function focusedSelect() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const opens = element instanceof HTMLSelectElement && !element.multiple && element.size <= 1 && !element.disabled;
  return opens ? element : null;
}

/** A `<select>`'s box, font size and options, for the run window to draw its list; focuses it, as a press does. */
function describeList() {
  this.focus();
  const box = this.getBoundingClientRect();
  return {
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
    fontSize: parseFloat(getComputedStyle(this).fontSize) || 13,
    selected: this.selectedIndex,
    options: [...this.options].map((option) => {
      const group = option.parentElement instanceof HTMLOptGroupElement ? option.parentElement : null;
      return {
        label: option.label,
        group: group?.label ?? '',
        disabled: option.disabled || !!group?.disabled,
        hidden: option.hidden,
      };
    }),
  };
}

/** Chooses a `<select>`'s option the person picked, with the events a choice fires. */
function chooseOption(index) {
  if (this.selectedIndex === index) return;
  this.selectedIndex = index;
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * The cursor and the tooltip the page shows at a point: the CSS `cursor` (for `auto`, a text cursor over text or a
 * text field) and the `title` of the element or its closest ancestor that has one, through open shadow roots.
 */
function pointerAt(x, y) {
  let element = document.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (!element) return { cursor: 'default', title: '' };
  let titled = element;
  while (titled && !titled.title) titled = titled.parentElement ?? titled.getRootNode().host;
  const title = titled?.title ?? '';
  const style = getComputedStyle(element);
  if (style.cursor !== 'auto') return { cursor: style.cursor, title };
  if (element.isContentEditable || element instanceof HTMLTextAreaElement) return { cursor: 'text', title };
  if (element instanceof HTMLInputElement) {
    const typed = ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(element.type);
    return { cursor: typed ? 'text' : 'default', title };
  }
  if (style.userSelect === 'none') return { cursor: 'default', title };
  // Over the glyphs of a text node, not only near one: the caret's range finds the closest text even off it.
  const caret = document.caretRangeFromPoint(x, y);
  const node = caret?.startContainer;
  if (node?.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) return { cursor: 'default', title };
  const text = document.createRange();
  text.selectNodeContents(node);
  const over = [...text.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  return { cursor: over ? 'text' : 'default', title };
}

/**
 * The page's next `contextmenu` event, once its own listeners have run: whether one prevented it (a menu of the page's
 * own), and what the browser's menu offers there. Null if none comes within 10 seconds.
 */
function nextContextMenu() {
  return new Promise((resolve) => {
    const done = (value) => {
      removeEventListener('contextmenu', listen, true);
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 10_000);
    function listen(event) {
      const target = event.composedPath()[0];
      const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
      const fieldSelection = typeof field?.selectionStart === 'number' && field.selectionStart !== field.selectionEnd;
      setTimeout(() =>
        done({
          prevented: event.defaultPrevented,
          x: event.clientX,
          y: event.clientY,
          link: target.closest?.('a[href]')?.href ?? '',
          selection: fieldSelection || (getSelection()?.toString() ?? '') !== '',
          editable: !!target.isContentEditable || (!!field && !field.readOnly && !field.disabled),
        }),
      );
    }
    addEventListener('contextmenu', listen, true);
  });
}

/** The page's selected text: in the focused field if it has a selection (never a password), else the document's. */
function selectedText() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const start = element?.selectionStart;
  if (typeof start === 'number' && start !== element.selectionEnd) {
    return element.type === 'password' ? '' : element.value.slice(start, element.selectionEnd);
  }
  return getSelection()?.toString() ?? '';
}

/** Moves the page's window, in screen pixels: off the screen, or where the run window asks. */
async function place(cdp, bounds) {
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds });
}

export { expect };
