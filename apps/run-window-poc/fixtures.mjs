// The worker's side of the run window: streams each test's page to it, plays the input it sends back on the page, and
// moves a headed worker's window on and off the screen. In a run the run window did not start (no POC_HOST), nothing.
import { test as base, expect } from '@playwright/test';
import { FrameAcks } from '@piwitests/core/run-view';

const HOST = process.env.POC_HOST;
const TOKEN = process.env.POC_TOKEN ?? '';
const FPS = Number(process.env.POC_FPS ?? 15);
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
      const link = { lane, socket, popped: null, onMessage: null };
      socket.addEventListener('message', (event) => {
        const message = JSON.parse(event.data);
        if (message.type === 'popout') link.popped = message.back ? null : message.bounds;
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
      let frames = 0;
      const send = ({ data, viewportWidth, viewportHeight }) => {
        if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFERED) return;
        const header = Buffer.from(
          JSON.stringify({
            lane,
            test: testInfo.testId,
            seq: frames++,
            sentAt: Date.now(),
            w: viewportWidth,
            h: viewportHeight,
          }),
        );
        const length = Buffer.alloc(4);
        length.writeUInt32LE(header.length);
        socket.send(Buffer.concat([length, header, data]));
      };
      runWindow.onMessage = async (message) => {
        try {
          if (message.type === 'input' && cdp) await play(cdp, message.event);
          else if (message.type === 'popout' && cdp && HEADED)
            await place(cdp, message.back ? OFF_SCREEN : message.bounds);
        } catch (error) {
          socket.send(JSON.stringify({ type: 'worker-error', lane, message: String(error?.message ?? error) }));
        }
      };
      // Paced at the source: Chromium paints no more frames than the run window shows.
      const acks = new FrameAcks(1000 / FPS);
      const screencast = await page.screencast.start({
        size: { width: 1280, height: 720 },
        quality: 60,
        onFrame: (frame) => {
          send(frame);
          return acks.next();
        },
      });
      socket.send(JSON.stringify({ type: 'stream-start', lane, test: testInfo.testId, headed: HEADED, input: !!cdp }));
      await use();
      runWindow.onMessage = null;
      acks.close();
      await (screencast?.dispose ? screencast.dispose() : page.screencast.stop()).catch(() => {});
      socket.send(JSON.stringify({ type: 'stream-end', lane, test: testInfo.testId, frames }));
      await cdp?.detach().catch(() => {});
    },
    { auto: true },
  ],
});

/** Plays one input event of the run window on the page, in CSS pixels of its viewport. */
async function play(cdp, event) {
  if (event.kind === 'mouse') {
    const type = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' }[event.action];
    await cdp.send('Input.dispatchMouseEvent', {
      type,
      x: event.x,
      y: event.y,
      button: event.action === 'move' ? 'none' : (event.button ?? 'left'),
      buttons: event.action === 'down' ? 1 : 0,
      clickCount: event.clickCount ?? 1,
      modifiers: event.modifiers ?? 0,
    });
  } else if (event.kind === 'wheel') {
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: event.x,
      y: event.y,
      deltaX: event.dx,
      deltaY: event.dy,
    });
  } else if (event.kind === 'key') {
    const printable = [...event.key].length === 1;
    const windowsVirtualKeyCode = KEY_CODES[event.key] ?? (printable ? event.key.toUpperCase().charCodeAt(0) : 0);
    const common = { key: event.key, code: event.code, windowsVirtualKeyCode, modifiers: event.modifiers ?? 0 };
    if (event.action === 'up') return cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
    const text = printable ? event.key : event.key === 'Enter' ? '\r' : undefined;
    await cdp.send('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown',
      ...common,
      ...(text ? { text } : {}),
    });
  }
}

/** Moves the page's window, in screen pixels: off the screen, or where the run window asks. */
async function place(cdp, bounds) {
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  await cdp.send('Browser.setWindowBounds', { windowId, bounds });
}

export { expect };
