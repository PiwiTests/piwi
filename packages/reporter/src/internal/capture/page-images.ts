import type { BrowserContext, Page } from '@playwright/test';
import { hookCall, inProcessImpl, serverInstrumentationOf } from './live-call-log.js';

/**
 * The images a view or an agent takes of a page, kept apart from every change of its viewport. Chromium ends a clipped
 * `Page.captureScreenshot`, which every page screenshot of Playwright's is, by putting back the device emulation it
 * began with: a viewport set while one is taken is undone in the page, though Playwright holds it as set and never
 * sends it again. So each such image goes through `pageImage`, and the page's context is heard through Playwright's
 * in-process server instrumentation (`hearResizes`: as the fixtures instrument the context in a worker that can show a
 * view, else at the first image of one of its pages): a `setViewportSize` of one of its pages, whoever calls it, waits
 * as it is about to run until the images being taken of that page ended, and an image of the page waits until it ran,
 * each `RESIZE_WAIT_MS` at most. The listener is added last, after the debugger's, so a call the debugger stops at holds no
 * image while it stands. The call stays the caller's own: its name, its frames, its promise. A browser of another
 * process (`connectOptions`), which has no in-process server, is not heard.
 */

/** The longest a change of a page's viewport waits for its images, and an image for the changes. */
const RESIZE_WAIT_MS = 5000;

/** The images of a page being taken, and the changes of its viewport running. */
interface PageImages {
  taking: Set<Promise<unknown>>;
  resizing: Set<Promise<unknown>>;
}

/** Each page's images and viewport changes, by its in-process server object, else by the page itself. */
const PAGES = new WeakMap<object, PageImages>();
/** The contexts heard. */
const HEARD = new WeakSet<object>();

function imagesOf(key: object): PageImages {
  let images = PAGES.get(key);
  if (!images) PAGES.set(key, (images = { taking: new Set(), resizing: new Set() }));
  return images;
}

/** Keep `run` in `set` until it settles. */
function heldIn(set: Set<Promise<unknown>>, run: Promise<unknown>): void {
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  set.add(settled);
  void settled.then(() => set.delete(settled));
}

/** `run`, for `ms` at most: settles once it did or they passed, never throwing. */
async function within(run: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

/** Hear the viewport changes of `context`'s pages from now until it closes, once per context. */
export function hearResizes(context: BrowserContext): void {
  if (HEARD.has(context)) return;
  HEARD.add(context);
  const server = serverInstrumentationOf(context);
  if (!server) return;
  /** What ends each change running, by its call's id. */
  const running = new Map<string, () => void>();
  const listener = {
    onBeforeCall: async (...args: unknown[]): Promise<void> => {
      let taking: Promise<unknown> | null = null;
      try {
        const call = hookCall(args);
        if (!call || call.meta.method !== 'setViewportSize') return;
        // Playwright 1.63 and later hand the hook the call's progress, then the page; an earlier one the page first.
        const target = call.meta === args[1] ? args[0] : args[1];
        if (!target || typeof target !== 'object') return;
        const images = imagesOf(target);
        let ended = (): void => undefined;
        const resize = new Promise<void>((resolve) => (ended = resolve));
        images.resizing.add(resize);
        running.set(call.meta.id, () => {
          images.resizing.delete(resize);
          ended();
        });
        taking = Promise.all(images.taking);
      } catch {
        // A call is heard, or not, but never broken.
      }
      if (taking) await within(taking, RESIZE_WAIT_MS);
    },
    onAfterCall: (...args: unknown[]): void => {
      try {
        const call = hookCall(args);
        const end = call ? running.get(call.meta.id) : undefined;
        if (!call || !end) return;
        running.delete(call.meta.id);
        end();
      } catch {
        // A call is heard, or not, but never broken.
      }
    },
  };
  try {
    server.instrumentation.addListener(listener, server.impl, { order: 'last' });
  } catch {
    return;
  }
  context.once('close', () => {
    try {
      server.instrumentation.removeListener(listener);
    } catch {
      // The context's server object went with it.
    }
    for (const end of running.values()) end();
    running.clear();
  });
}

/**
 * Take an image of `page` (`take`: Playwright's screenshot, through an internal call) once no change of its viewport
 * runs, `RESIZE_WAIT_MS` at most, and hold each change that is about to run until the image ended.
 */
export async function pageImage<T>(page: Page, take: () => Promise<T>): Promise<T> {
  const context = typeof page.context === 'function' ? page.context() : null;
  if (context) hearResizes(context);
  const images = imagesOf(inProcessImpl(page) ?? page);
  const until = Date.now() + RESIZE_WAIT_MS;
  while (images.resizing.size && Date.now() < until) await within(Promise.all(images.resizing), until - Date.now());
  const taken = take();
  heldIn(images.taking, taken);
  return taken;
}
