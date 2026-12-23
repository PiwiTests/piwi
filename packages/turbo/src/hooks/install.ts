// Experimental hooks into Playwright's server, which runs inside each test worker for a browser the worker launches:
//
//   fast screenshots  adds CDP's `optimizeForSpeed` to Chromium's `Page.captureScreenshot` for PNGs (same pixels,
//                     faster encoding, larger files)
//   retry intervals   replaces the backoff of Playwright's retry loop (assertions, waits, element resolution)
//   fail fast         ends a failing web-first assertion once nothing can change the page before its timeout
//   fast reset        when Playwright resets a reused context, clears the storage of the origins the test visited
//                     through CDP, so the reset has no origin to load, moves the mouse away only from a tab a
//                     pointer acted in, and leaves out the tab's second load of about:blank and its emulation
//                     updates when the test changed neither, left no clock or WebAuthn script, and the next test asks
//                     for the same context options
//   early injection   creates Playwright's injected script and utility script in the utility world of a tab's new
//                     document as soon as its context exists, while the document loads, instead of at its first call
//   fast traces       on Chromium, a traced call returns while its DOM snapshots are taken
//   skip stability wait  pointer actions stop waiting for the element to keep still for two animation frames; the
//                     visible, enabled and hit-target checks stay
//   fast stack traces the worker's stack traces format the frames of Node and of node_modules without looking up a
//                     source map, and with other hooks on, Playwright's server captures no stack for an evaluation's
//                     race against its context's destruction nor for the error of a run's timeout, and one frame
//                     for the error of a Chromium command's failure
//   fast actions      an action's lookup returns its element and is read by a command sent behind it, in place of
//                     three calls; the element's preview waits for a client to be given the handle; and on Chromium
//                     a pointer action asks for its click point behind its last scroll
//   keep static cache when Playwright resets a reused context, leaves its HTTP cache when the last test loaded
//                     nothing the browser could reuse without asking the server but static assets
//   screenshot matches  a screenshot assertion passes without decoding its first capture when that capture's bytes
//                     are the baseline's, or those of a capture that matched the same baseline with the same options
//
// They wrap private internals, so they install only on the Playwright versions they were tested with, check the shape
// of what they wrap, and throw instead of falling back when anything differs.

import { hookChromiumSession } from './chromium-session';
import { hookContextReset, hookPageReset } from './context-reset';
import { hookFrame } from './frame';
import { checkVersion, IncompatibleError, isChromium, loadCore, type ServerPage } from './playwright';
import { hookBaselines, hookScreenshotMatches } from './screenshots';
import { hookCallRunners } from './stack-traces';
import { state } from './state';
import { hookTracer } from './traces';

let installed = false;
let frameHooked = false;
let sessionHooked = false;
let tracerHooked = false;
/** Server pages seen in this process: zero after a page was created means the browser runs elsewhere. */
let pagesSeen = 0;

/**
 * Installs the hooks in this process. Each stays inert until its flag in `state` is set.
 * Throws when the installed Playwright is not a tested version, unless `allowUntested` (for compatibility testing).
 */
export function installHooks({ allowUntested = process.env.PIWI_TURBO_ALLOW_UNTESTED === '1' } = {}): void {
  if (installed) return;
  const { version, core } = loadCore();
  checkVersion(version, allowUntested);
  const Page = core.server?.Page;
  if (typeof Page?.prototype?.reportAsNew !== 'function')
    throw new IncompatibleError("Playwright's server Page has no reportAsNew()");
  hookContextReset(core);
  hookCallRunners(core);
  hookPageReset(Page);
  hookBaselines(Page);
  hookScreenshotMatches(Page, version);
  const reportAsNew = Page.prototype.reportAsNew;
  // Every new page passes through reportAsNew: the first one gives access to the classes to wrap.
  Page.prototype.reportAsNew = function (this: ServerPage, ...args: unknown[]) {
    hookClassesOf(this);
    return reportAsNew.apply(this, args);
  };
  installed = true;
}

/** Wraps the frame class and, on Chromium, the CDP session class, reached through a server page. */
function hookClassesOf(page: ServerPage): void {
  pagesSeen++;
  try {
    if (!frameHooked) {
      hookFrame(page.mainFrame());
      frameHooked = true;
    }
    if (!sessionHooked && isChromium(page)) {
      hookChromiumSession(page);
      sessionHooked = true;
    }
    if (!tracerHooked) {
      hookTracer(page);
      tracerHooked = true;
    }
  } catch (error) {
    state.error ??= error as Error;
  }
}

/**
 * Hooks the classes through a page created before the hooks were installed, such as the tab a reused context keeps,
 * which never passes through reportAsNew again. Only a browser running in this process has a server page to reach.
 */
export function hookExistingPage(page: unknown): void {
  if (frameHooked && sessionHooked) return;
  const connection = (page as { _connection?: { toImpl?: (object: unknown) => ServerPage } })._connection;
  const server = connection?.toImpl?.(page);
  if (server) hookClassesOf(server);
}

/** Throws the first incompatibility a hook ran into, and checks that the browser runs in this process. */
export function assertHooksWork({ needsChromium }: { needsChromium: boolean }): void {
  if (state.error) throw state.error;
  if (pagesSeen === 0) {
    throw new IncompatibleError(
      'no page was created in the test worker, so the browser runs elsewhere (a remote or connected browser)',
    );
  }
  if (needsChromium && !sessionHooked) throw new IncompatibleError('fastScreenshots works on Chromium only');
}
