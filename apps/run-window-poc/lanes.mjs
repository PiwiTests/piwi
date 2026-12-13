// The run window's side of each worker's browser, through DevTools and from outside the run: it follows the page the
// worker's test is on, streams it to the viewers, plays their input on it and moves a headed worker's window. Nothing
// of it shows among the test's steps or in its trace. A worker's Chromium serves DevTools on the port run-config.mjs
// chose for it and told the run window.
import WebSocket from 'ws';

/** How long the page stays unchanged before the viewers get one lossless frame of it. */
const STILL_AFTER_MS = 300;
/** The largest side of a frame, in device pixels: a bigger page comes scaled down. */
const MAX_FRAME = 1280;
const OFF_SCREEN = { left: -16000, top: -16000 };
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

/**
 * One lane's browser, from the moment its worker names the port: waits for the browser to serve it, then follows its
 * pages. The lane's tile shows the newest (a test's page, or the popup it opened) until the person chooses another or
 * a newer one opens, and a page window shows the page it watches: those pages are streamed, the others not.
 *
 * `host` is the run window's side: `settings` (read live), `headed`, `popped` (where the person put each lane's window),
 * `watched(lane)` (the pages the page windows watch), `toViewers(data, { binary, page })` and `testOf(lane)`.
 */
export function watchLane(lane, port, host) {
  let closed = false;
  let browser = null;
  /** The browser's pages in the order they opened: each one's address and title, by target id. */
  const pages = new Map();
  /** The page the lane's tile shows. */
  let shownId = null;
  /** The page whose window a headed browser last placed. */
  let placedId = null;
  /** The pages being streamed, by target id. */
  const streams = new Map();
  let syncing = Promise.resolve();
  let titles = null;
  const reply = (message) => host.toViewers(JSON.stringify({ ...message, lane, test: host.testOf(lane) }));
  const describe = () => ({
    type: 'pages',
    lane,
    shown: shownId,
    pages: [...pages].map(([id, page]) => ({ id, ...page })),
  });
  const tellPages = () => host.toViewers(JSON.stringify(describe()));

  /**
   * Streams the pages the viewers show and stops the others, one change at a time; then each viewer gets the last
   * frame of the pages it shows, which may be a page another viewer already showed.
   */
  const sync = () =>
    (syncing = syncing.then(async () => {
      if (closed || !browser) return;
      const wanted = new Set([shownId, ...host.watched(lane)].filter((id) => pages.has(id)));
      for (const [id, stream] of streams) {
        if (wanted.has(id)) continue;
        streams.delete(id);
        await stream.stop();
      }
      for (const id of wanted) {
        if (streams.has(id)) continue;
        const attached = await browser.send('Target.attachToTarget', { targetId: id, flatten: true }).catch(() => null);
        if (!attached || closed) continue;
        const stream = streamPage(browser, id, attached.sessionId, lane, host, reply, () => id === shownId);
        streams.set(id, stream);
        void stream.start();
      }
      if (host.headed && streams.has(shownId) && placedId !== shownId) {
        placedId = shownId;
        await place(browser, shownId, host.popped.get(lane) ?? OFF_SCREEN).catch(() => {});
      }
      for (const stream of streams.values()) stream.repeat();
    }));
  const show = (targetId) => {
    shownId = targetId;
    tellPages();
    void sync();
  };

  void (async () => {
    const url = await browserUrl(port, () => closed);
    if (!url) return;
    browser = await connect(url).catch(() => null);
    if (!browser) return;
    if (closed) return browser.close();
    if (host.headed) await noTranslation(browser).catch(() => {});
    browser.on('Target.targetCreated', ({ targetInfo }) => {
      if (targetInfo.type !== 'page' || targetInfo.url.startsWith('devtools://')) return;
      pages.set(targetInfo.targetId, { url: targetInfo.url, title: targetInfo.title });
      show(targetInfo.targetId);
    });
    const update = (targetInfo) => {
      const page = pages.get(targetInfo.targetId);
      if (!page || (page.url === targetInfo.url && page.title === targetInfo.title)) return;
      pages.set(targetInfo.targetId, { url: targetInfo.url, title: targetInfo.title });
      tellPages();
    };
    browser.on('Target.targetInfoChanged', ({ targetInfo }) => update(targetInfo));
    // Chromium tells a page's new address, not a title the page sets afterwards: the titles are read each second.
    titles = setInterval(async () => {
      const found = await browser.send('Target.getTargets').catch(() => null);
      found?.targetInfos.forEach(update);
    }, 1000);
    browser.on('Target.targetDestroyed', ({ targetId }) => {
      if (!pages.delete(targetId)) return;
      if (shownId === targetId) show([...pages.keys()].at(-1) ?? null);
      else {
        tellPages();
        void sync();
      }
    });
    browser.on('Page.screencastFrame', (params, sessionId) => {
      for (const stream of streams.values()) if (stream.sessionId === sessionId) stream.onFrame(params);
    });
    browser.onClose(() => streams.forEach((stream) => void stream.stop()));
    await browser.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
  })();

  return {
    /** The browser's processes, each with its id, its type and the CPU seconds it has used; null without a browser. */
    async processes() {
      const info = await browser?.send('SystemInfo.getProcessInfo').catch(() => null);
      return info?.processInfo ?? null;
    },
    /** The lane's pages and the one its tile shows, as the viewers get them. */
    pages: describe,
    /** The pages the page windows watch changed, or a viewer joined: it gets the last frame of its pages. */
    rewatch: sync,
    handle(message) {
      if (message.type === 'input') streams.get(message.target ?? shownId)?.input.push(message.event);
      else if (message.type === 'show' && pages.has(message.target)) show(message.target);
      else if (message.type === 'popout' && host.headed && shownId)
        place(browser, shownId, message.back ? OFF_SCREEN : message.bounds).catch((error) =>
          reply({ type: 'worker-error', message: String(error?.message ?? error) }),
        );
    },
    /** New frame settings: the quality takes a new screencast, the frame rate and still frames apply as they come. */
    restart() {
      syncing = syncing.then(() => Promise.all([...streams.values()].map((stream) => stream.restart())));
    },
    close() {
      closed = true;
      clearInterval(titles);
      syncing = syncing.then(async () => {
        await Promise.all([...streams.values()].map((stream) => stream.stop()));
        streams.clear();
        browser?.close();
      });
    },
  };
}

/** The browser's DevTools address once it serves the port; null if the lane closes first. */
async function browserUrl(port, isClosed) {
  while (!isClosed()) {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`)
      .then((response) => response.json())
      .catch(() => null);
    if (version?.webSocketDebuggerUrl) return version.webSocketDebuggerUrl;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

/**
 * Turns off Chromium's offer to translate a page (and its language chooser) in a headed worker's browser. The setting
 * is its profile's, and only the browser's settings page changes it: from a window off the screen, in the browser's
 * default context, which Playwright leaves alone in a browser it launched.
 */
async function noTranslation(browser) {
  const { targetId } = await browser.send('Target.createTarget', {
    url: 'chrome://settings/languages',
    newWindow: true,
    background: true,
    ...OFF_SCREEN,
    width: 400,
    height: 300,
  });
  try {
    const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
    for (let tries = 0; tries < 100; tries++) {
      const expression = `(${turnOffTranslation})()`;
      const { result } = await browser.send('Runtime.evaluate', { expression, awaitPromise: true }, sessionId);
      if (result.value === true) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await browser.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

/** A DevTools connection to a browser: `send` goes to the browser, or to a page with the session id of it. */
function connect(url) {
  const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  const calls = new Map();
  const handlers = new Map();
  const closers = [];
  let nextId = 0;
  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.id === undefined) return handlers.get(message.method)?.(message.params, message.sessionId);
    const call = calls.get(message.id);
    calls.delete(message.id);
    if (message.error) call?.reject(new Error(`${call.method}: ${message.error.message}`));
    else call?.resolve(message.result);
  });
  socket.on('close', () => {
    for (const call of calls.values()) call.reject(new Error('The browser closed'));
    calls.clear();
    for (const closer of closers) closer();
  });
  const cdp = {
    send(method, params = {}, sessionId) {
      if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('The browser closed'));
      const id = ++nextId;
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => calls.set(id, { method, resolve, reject }));
    },
    on: (method, handler) => handlers.set(method, handler),
    onClose: (closer) => closers.push(closer),
    close: () => socket.close(),
  };
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve(cdp));
    socket.once('error', reject);
  });
}

/**
 * One page's screencast and input. Chromium sends the next frame once the run window acknowledges the last one, and
 * the run window holds each acknowledgment for the rest of the frame interval: the page paints no more frames than
 * the viewers show. While the page changes, JPEG frames; once it has stood still a moment, one lossless frame of it.
 */
function streamPage(browser, targetId, sessionId, lane, host, reply, isShown) {
  const send = (method, params) => browser.send(method, params, sessionId);
  const answer = (message) => reply({ ...message, target: targetId });
  let frames = 0;
  let last = null;
  /** The page's viewport in CSS pixels, read again when the view changes size; a frame can cover more (a window). */
  let viewport = null;
  /** The last frame sent, for a viewer that starts showing this page. */
  let lastSent = null;
  let moving = 0;
  let stillTimer = null;
  let ended = false;
  let ackAt = 0;

  const toShowers = (frame) =>
    host.toViewers(frame, { binary: true, page: { lane, target: targetId, shown: isShown() } });
  const readViewport = () =>
    send('Runtime.evaluate', { expression: `(${viewSize})()`, returnByValue: true })
      .then(({ result }) => (viewport = result.value ?? viewport))
      .catch(() => viewport);
  // `w` × `h`: what the image covers, in CSS pixels; `vw` × `vh`: the page's viewport in it, from its top left corner.
  const sendFrame = (data, w, h, type) => {
    const header = Buffer.from(
      JSON.stringify({
        lane,
        target: targetId,
        test: host.testOf(lane),
        seq: frames++,
        sentAt: Date.now(),
        w,
        h,
        vw: viewport?.w ?? w,
        vh: viewport?.h ?? h,
        type,
      }),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32LE(header.length);
    lastSent = Buffer.concat([length, header, data]);
    toShowers(lastSent);
  };
  // The lossless frame covers the view the screencast's frames cover, at its own pixel size: it takes their size, or
  // the viewport's when its shape differs (the view changed size since the last one).
  const sendStill = async () => {
    if (!host.settings.still) return;
    const at = moving;
    const [shot] = await Promise.all([send('Page.captureScreenshot', { format: 'png' }), readViewport()]).catch(
      () => [],
    );
    if (!shot || ended || at !== moving || !host.settings.still) return;
    const image = Buffer.from(shot.data, 'base64');
    // A PNG's width and height are the 16th to 23rd bytes.
    const sameShape = last && image.readUInt32BE(16) * last.h === image.readUInt32BE(20) * last.w;
    const { w, h } = sameShape ? last : (viewport ?? last);
    sendFrame(image, w, h, 'image/png');
  };
  const screencast = () =>
    send('Page.startScreencast', {
      format: 'jpeg',
      quality: host.settings.quality,
      maxWidth: MAX_FRAME,
      maxHeight: MAX_FRAME,
      maxFramesInFlight: 1,
    });

  return {
    targetId,
    sessionId,
    input: controller(send, answer),
    repeat() {
      if (lastSent && !ended) toShowers(lastSent);
    },
    /** Starts the screencast: a page moving to another process for a navigation refuses it a moment, so again. */
    async start() {
      for (let tries = 0; tries < 50 && !ended; tries++) {
        if (
          await screencast().then(
            () => true,
            () => false,
          )
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    onFrame({ data, metadata, sessionId: frameId }) {
      if (ended) return;
      const now = Date.now();
      const wait = Math.max(0, ackAt - now);
      ackAt = Math.max(now, ackAt) + 1000 / host.settings.fps;
      setTimeout(() => void send('Page.screencastFrameAck', { sessionId: frameId }).catch(() => {}), wait);
      // A frame like the one before shows nothing new, and would cover the lossless one.
      const bytes = Buffer.from(data, 'base64');
      if (last?.data.equals(bytes)) return;
      if (last?.w !== metadata.deviceWidth || last?.h !== metadata.deviceHeight) void readViewport();
      last = { data: bytes, w: metadata.deviceWidth, h: metadata.deviceHeight };
      moving++;
      sendFrame(bytes, last.w, last.h, 'image/jpeg');
      clearTimeout(stillTimer);
      if (host.settings.still) stillTimer = setTimeout(() => void sendStill(), STILL_AFTER_MS);
    },
    async restart() {
      if (ended) return;
      await send('Page.stopScreencast').catch(() => {});
      ackAt = 0;
      if (!ended) await screencast().catch(() => {});
    },
    async stop() {
      if (ended) return;
      ended = true;
      clearTimeout(stillTimer);
      await send('Page.stopScreencast').catch(() => {});
      await browser.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      answer({ type: 'stream-end', frames });
    },
  };
}

/** Moves a page's window, in screen pixels: off the screen, or where the run window asks. */
async function place(browser, targetId, bounds) {
  const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId });
  await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await browser.send('Browser.setWindowBounds', { windowId, bounds });
}

/**
 * The run window's input on one test's page, played in order, in CSS pixels of its viewport. A press or a key that
 * would open a `<select>` list opens the run window's own list instead: Chromium draws that list outside the page, so
 * no screencast shows it, and so does a right-click (or the context menu key) the page does not take for a menu of its
 * own: the run window draws the browser's menu. Copy reads the page's selected text for the person's clipboard; paste
 * types theirs. After a move or a release with no button held, the run window gets the page's cursor and tooltip there.
 */
function controller(send, reply) {
  let queue = Promise.resolve();
  let list = null;
  let heldUp = false;
  let heldKey = null;
  let pointer = { cursor: null, title: null };

  async function openList(expression) {
    const { result } = await send('Runtime.evaluate', { expression });
    if (!result.objectId) return false;
    if (list) await send('Runtime.releaseObject', { objectId: list }).catch(() => {});
    list = result.objectId;
    const described = await send('Runtime.callFunctionOn', {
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
    const { result } = await send('Runtime.evaluate', { expression: `(${nextContextMenu})()` });
    if (!result.objectId) return;
    const watched = send('Runtime.awaitPromise', { promiseObjectId: result.objectId, returnByValue: true });
    Promise.all([watched, send('Page.getNavigationHistory')])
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
      await send('Input.dispatchMouseEvent', {
        type: MOUSE_ACTIONS[event.action],
        x: event.x,
        y: event.y,
        button: event.button ?? 'none',
        buttons: event.buttons ?? 0,
        ...(event.action === 'move' ? {} : { clickCount: event.clickCount ?? 1 }),
        modifiers,
      });
      if (event.action !== 'down' && !event.buttons) {
        const { result } = await send('Runtime.evaluate', {
          expression: `(${pointerAt})(${Number(event.x)}, ${Number(event.y)})`,
          returnByValue: true,
        });
        const next = result.value;
        if (next && (next.cursor !== pointer.cursor || next.title !== pointer.title))
          reply({ type: 'pointer', ...(pointer = next) });
      }
    } else if (event.kind === 'wheel') {
      await send('Input.dispatchMouseEvent', {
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
      await send('Runtime.callFunctionOn', {
        objectId: list,
        functionDeclaration: chooseOption.toString(),
        arguments: [{ value: event.index }],
      });
    } else if (event.kind === 'copy') {
      const { result } = await send('Runtime.evaluate', {
        expression: `(${selectedText})()`,
        returnByValue: true,
      });
      if (result.value) reply({ type: 'clipboard', text: result.value });
    } else if (event.kind === 'paste') {
      await send('Input.insertText', { text: String(event.text) });
    } else if (event.kind === 'menu') {
      if (event.action === 'reload') await send('Page.reload');
      else if (event.action === 'selectAll')
        await send('Runtime.evaluate', { expression: "document.execCommand('selectAll')" });
      else if (event.action === 'back' || event.action === 'forward') {
        const { currentIndex, entries } = await send('Page.getNavigationHistory');
        const entry = entries[currentIndex + (event.action === 'back' ? -1 : 1)];
        if (entry) await send('Page.navigateToHistoryEntry', { entryId: entry.id });
      }
    }
  }

  async function key(event) {
    const modifiers = event.modifiers ?? 0;
    const printable = [...event.key].length === 1;
    const windowsVirtualKeyCode = KEY_CODES[event.key] ?? (printable ? event.key.toUpperCase().charCodeAt(0) : 0);
    const common = { key: event.key, code: event.code, windowsVirtualKeyCode, modifiers };
    if (event.action === 'up') return send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
    // With Ctrl or Cmd held, a key types nothing: it is a shortcut.
    const text = modifiers & 6 ? undefined : printable ? event.key : event.key === 'Enter' ? '\r' : undefined;
    let command = process.platform === 'darwin' && modifiers & 4 ? MAC_COMMANDS[event.code] : undefined;
    if (command === 'undo' && modifiers & 8) command = 'redo';
    await send('Input.dispatchKeyEvent', {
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

/** In the browser's settings page, once its settings API is there: turns translation off. */
function turnOffTranslation() {
  const settings = globalThis.chrome?.settingsPrivate;
  return settings ? new Promise((resolve) => settings.setPref('translate.enabled', false, '', resolve)) : false;
}

/** The viewport's size in the pixels input takes: the layout viewport as the visual viewport scales it. */
function viewSize() {
  const scale = visualViewport?.scale ?? 1;
  return { w: Math.round(innerWidth * scale), h: Math.round(innerHeight * scale) };
}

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
