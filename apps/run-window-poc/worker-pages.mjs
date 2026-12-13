// The run window's side of a worker's browser that it cannot reach from outside (Firefox): from inside the worker,
// through the worker's own Playwright. It follows the browser's pages, streams the ones the run window asks for with
// Playwright's screencast, and plays the run window's input on them, over one socket to the run window. Its calls are
// Playwright's internal ones: none shows among the test's steps or in its trace. Chromium's pages are lanes.mjs's.
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import WebSocket from 'ws';
import {
  chooseOption,
  describeList,
  focusedSelect,
  nextContextMenu,
  opensList,
  point,
  pointerAt,
  selectAt,
  selectedText,
} from './in-page.mjs';
import { encodeFrame } from './lanes.mjs';

/** How long the page stays unchanged before the run window gets one lossless frame of it. */
const STILL_AFTER_MS = 300;
/** The largest side of a frame, in pixels: a bigger page comes scaled down. */
const MAX_FRAME = 1280;
/** With this much waiting to go to the run window, a frame is skipped: the lossless one follows. */
const MAX_BUFFERED = 4 * 1024 * 1024;

/**
 * Follows the pages of every Firefox context the worker's Playwright creates, for the run window at `url`; the socket
 * opens with the first one. Does nothing when the worker's Playwright is not found.
 */
export function followPages(url) {
  const require = createRequire(import.meta.url);
  const bundle = Object.keys(require.cache).find((file) =>
    file.endsWith(`${sep}playwright-core${sep}lib${sep}coreBundle.js`),
  );
  if (!bundle) return;
  // The Playwright the tests' fixtures use: the one whose runtime the worker loaded.
  const playwright = require(join(dirname(bundle), '..', 'index.js'));
  const { currentZone } = require(bundle).utils;
  /** Runs a call of the run window's on a page as Playwright's own: outside the test's calls, in no step or trace. */
  const internal = (page, call) =>
    currentZone()
      .without()
      .run(() => page._wrapApiCall(call, { internal: true }));
  let link = null;
  playwright._instrumentation.addListener({
    runAfterCreateBrowserContext: async (context) => {
      const browser = context.browser()?.browserType().name();
      if (browser !== 'firefox') return;
      link ??= relay(url, browser, internal);
      link.follow(context);
    },
  });
}

/** The socket to the run window and the pages it follows. */
function relay(url, browser, internal) {
  const socket = new WebSocket(url, { perMessageDeflate: false });
  const outbox = [];
  const pages = new Map();
  const streams = new Map();
  let wanted = new Set();
  let settings = { quality: 85, fps: 15, still: true };
  const send = (data) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
    else if (socket.readyState === WebSocket.CONNECTING) outbox.push(data);
  };
  const tell = (message) => send(JSON.stringify(message));
  const sync = () => {
    for (const [id, stream] of streams) {
      if (wanted.has(id)) continue;
      streams.delete(id);
      void stream.stop();
    }
    for (const id of wanted) {
      const entry = pages.get(id);
      if (!entry || streams.has(id)) continue;
      const buffered = () => socket.bufferedAmount;
      const stream = streamPage(id, entry.page, { send, tell, buffered, internal, settings: () => settings });
      streams.set(id, stream);
      void stream.start();
    }
  };

  socket.on('open', () => {
    // The worker exits once its tests are done, the socket open or not.
    socket._socket?.unref();
    outbox.splice(0).forEach((data) => socket.send(data));
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    wanted = new Set();
    sync();
  });
  socket.on('message', (data, binary) => {
    if (binary) return;
    const message = JSON.parse(String(data));
    if (message.type === 'stream') {
      const quality = settings.quality;
      settings = { quality: message.quality, fps: message.fps, still: message.still };
      wanted = new Set(message.targets);
      sync();
      if (settings.quality !== quality) streams.forEach((stream) => void stream.restart());
    } else if (message.type === 'input') pages.get(message.target)?.input.push(message.event);
  });
  tell({ type: 'hello', browser, pid: process.pid });

  // Playwright tells a page's new address, not a title the page sets afterwards: the titles are read each second.
  const titles = setInterval(() => {
    for (const [id, entry] of pages) {
      internal(entry.page, () => entry.page.title())
        .then((title) => {
          if (pages.get(id) !== entry || (title === entry.title && entry.page.url() === entry.url)) return;
          entry.title = title;
          entry.url = entry.page.url();
          tell({ type: 'page', id, url: entry.url, title });
        })
        .catch(() => {});
    }
  }, 1000);
  titles.unref();

  const add = (page) => {
    const id = page._guid;
    const reply = (message) => tell({ ...message, target: id });
    const entry = { page, url: page.url(), title: '', input: controller(page, reply, internal) };
    pages.set(id, entry);
    tell({ type: 'page', id, url: entry.url, title: entry.title });
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame() || page.url() === entry.url) return;
      entry.url = page.url();
      tell({ type: 'page', id, url: entry.url, title: entry.title });
    });
    page.on('close', () => {
      pages.delete(id);
      streams.get(id)?.stop();
      streams.delete(id);
      tell({ type: 'page-close', id });
    });
  };

  return {
    follow(context) {
      context.pages().forEach(add);
      context.on('page', add);
    },
  };
}

/**
 * One page's screencast. Playwright sends the next frame once the last one is acknowledged, and the acknowledgment
 * waits for the rest of the frame interval: the page paints no more frames than the run window shows. While the page
 * changes, JPEG frames; once it has stood still a moment, one lossless frame of it.
 */
function streamPage(id, page, { send, tell, buffered, internal, settings }) {
  let frames = 0;
  let last = null;
  let size = null;
  let moving = 0;
  let stillTimer = null;
  let ackAt = 0;
  let ended = false;
  let restarting = null;

  // `w` × `h`: what the image covers, in CSS pixels, which Playwright's frames give as their viewport's size.
  const sendFrame = (data, w, h, type) => {
    frames++;
    if (buffered() > MAX_BUFFERED) return;
    const viewport = page.viewportSize();
    send(encodeFrame({ target: id, w, h, vw: viewport?.width ?? w, vh: viewport?.height ?? h, type }, data));
  };
  const sendStill = async () => {
    if (!settings().still || !last) return;
    const at = moving;
    const shot = await internal(page, () =>
      page.screenshot({ type: 'png', scale: 'css', animations: 'allow', caret: 'initial', timeout: 2000 }),
    ).catch(() => null);
    if (!shot || ended || at !== moving || !settings().still) return;
    // The viewport at one pixel a CSS pixel: a PNG's width and height are the 16th to 23rd bytes.
    sendFrame(shot, shot.readUInt32BE(16), shot.readUInt32BE(20), 'image/png');
  };
  // Frames of the view's shape, as large as MAX_FRAME allows: Firefox fits the view in the size it is given.
  const frameSize = (view) => {
    const scale = Math.min(1, MAX_FRAME / Math.max(view.width, view.height));
    return { width: Math.round(view.width * scale), height: Math.round(view.height * scale) };
  };
  const onFrame = async ({ data, viewportWidth: w, viewportHeight: h }) => {
    if (ended) return;
    const now = Date.now();
    const wait = Math.max(0, ackAt - now);
    ackAt = Math.max(now, ackAt) + 1000 / settings().fps;
    // A frame like the one before shows nothing new, and would cover the lossless one.
    if (!last?.data.equals(data)) {
      last = { data, w, h };
      moving++;
      sendFrame(data, w, h, 'image/jpeg');
      clearTimeout(stillTimer);
      if (settings().still) stillTimer = setTimeout(() => void sendStill(), STILL_AFTER_MS);
    }
    // The view changed shape: its frames need a screencast of the new one.
    if (Math.abs(w / h - size.width / size.height) > 0.02) void restart({ width: w, height: h });
    await new Promise((resolve) => setTimeout(resolve, wait));
  };
  const start = async (view) => {
    size = frameSize(view ?? page.viewportSize() ?? { width: 1280, height: 720 });
    await internal(page, () => page.screencast.start({ size, quality: settings().quality, onFrame })).catch((error) => {
      if (!ended) tell({ type: 'worker-error', target: id, message: String(error?.message ?? error) });
    });
  };
  const stopScreencast = () => internal(page, () => page.screencast.stop()).catch(() => {});
  const restart = (view) =>
    (restarting ??= (async () => {
      await stopScreencast();
      ackAt = 0;
      if (!ended) await start(view);
      restarting = null;
    })());

  return {
    start: () => start(),
    restart: () => restart(size),
    async stop() {
      if (ended) return;
      ended = true;
      clearTimeout(stillTimer);
      await stopScreencast();
      tell({ type: 'stream-end', target: id, frames });
    },
  };
}

/**
 * The run window's input on one test's page, played in order through the page's own mouse and keyboard, in CSS pixels
 * of its viewport. As lanes.mjs's controller: the run window draws a `<select>` list and the browser's context menu,
 * copy reads the page's selected text, paste types the person's, and after a move or a release with no button held the
 * run window gets the page's cursor and tooltip there.
 */
function controller(page, reply, internal) {
  let queue = Promise.resolve();
  let list = null;
  let heldUp = false;
  let heldKey = null;
  let at = null;
  let pointer = { cursor: null, title: null };

  async function openList(source) {
    const handle = await page.evaluateHandle(source);
    const element = handle.asElement();
    if (!element) {
      await handle.dispose();
      return false;
    }
    await list?.dispose().catch(() => {});
    list = element;
    reply({ type: 'list-open', ...(await list.evaluate(describeList)) });
    return true;
  }

  /** Watches for the page's next `contextmenu` event, as lanes.mjs's controller does: in place once this returns. */
  async function watchMenu() {
    const watching = await page.evaluateHandle(`({ next: (${nextContextMenu})() })`);
    void watching
      .evaluate((watched) => watched.next)
      .then(async (menu) => {
        if (!menu || menu.prevented) return;
        const [back, forward] = await page.evaluate(
          '[globalThis.navigation?.canGoBack ?? history.length > 1, globalThis.navigation?.canGoForward ?? false]',
        );
        reply({ type: 'menu-open', ...menu, back, forward });
      })
      .catch(() => {})
      .finally(() => watching.dispose().catch(() => {}));
  }

  async function moveTo(event) {
    if (at?.x === event.x && at?.y === event.y) return;
    at = { x: event.x, y: event.y };
    await page.mouse.move(event.x, event.y);
  }

  async function play(event) {
    const modifiers = event.modifiers ?? 0;
    if (event.kind === 'mouse') {
      if (event.action === 'down' && event.button === 'left' && !modifiers) {
        if (await openList(`(${selectAt})(${point(event)})`)) return void (heldUp = true);
      }
      if (event.action === 'down' && event.button === 'right') await watchMenu();
      if (event.action === 'up' && heldUp) return void (heldUp = false);
      await moveTo(event);
      if (event.action !== 'move') {
        const options = { button: event.button ?? 'left', clickCount: event.clickCount ?? 1 };
        await (event.action === 'down' ? page.mouse.down(options) : page.mouse.up(options));
      }
      // The cursor there, unless the click closed the page.
      if (event.action !== 'down' && !event.buttons) {
        const next = await page.evaluate(`(${pointerAt})(${point(event)})`).catch(() => null);
        if (next && (next.cursor !== pointer.cursor || next.title !== pointer.title))
          reply({ type: 'pointer', ...(pointer = next) });
      }
    } else if (event.kind === 'wheel') {
      await moveTo(event);
      await page.mouse.wheel(event.dx, event.dy);
    } else if (event.kind === 'key') {
      if (event.action === 'down' && opensList(event) && (await openList(`(${focusedSelect})()`)))
        return void (heldKey = event.code);
      if (event.action === 'up' && heldKey === event.code) return void (heldKey = null);
      if (event.action === 'down' && (event.key === 'ContextMenu' || (event.key === 'F10' && modifiers === 8)))
        await watchMenu();
      await key(event);
    } else if (event.kind === 'pick' && list) {
      await list.evaluate(chooseOption, event.index);
    } else if (event.kind === 'copy') {
      const text = await page.evaluate(`(${selectedText})()`);
      if (text) reply({ type: 'clipboard', text });
    } else if (event.kind === 'paste') {
      await page.keyboard.insertText(String(event.text));
    } else if (event.kind === 'menu') {
      if (event.action === 'reload') await page.reload({ waitUntil: 'commit' });
      else if (event.action === 'back') await page.goBack({ waitUntil: 'commit' });
      else if (event.action === 'forward') await page.goForward({ waitUntil: 'commit' });
      else if (event.action === 'selectAll') await page.evaluate("document.execCommand('selectAll')");
    }
  }

  /** A key as Playwright's keyboard names it; a character its keyboard does not have is typed. */
  async function key(event) {
    if (event.action === 'up') return page.keyboard.up(event.key).catch(() => {});
    await page.keyboard.down(event.key).catch(async (error) => {
      if (!/Unknown key/.test(String(error?.message)) || [...event.key].length !== 1) return;
      await page.keyboard.insertText(event.key);
    });
  }

  return {
    push(event) {
      queue = queue
        .then(() => internal(page, () => play(event)))
        .catch((error) => reply({ type: 'worker-error', message: String(error?.message ?? error) }));
    },
  };
}
