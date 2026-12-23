// Playwright's screenshot assertions: those that write a baseline, for fastScreenshots, and screenshotMatches, which
// passes one without decoding its first capture when that capture's bytes are known to match.

import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheFolder } from '../cache-folder';
import { IncompatibleError, type Progress, type ServerPage } from './playwright';
import { state } from './state';

/** Screenshot assertions in progress with no baseline to compare with: what they take becomes the baseline. */
export let baselinesBeingWritten = 0;

/** A screenshot assertion without a baseline writes what it takes as the baseline: in the stock encoding. */
export function hookBaselines(Page: ServerPage): void {
  const expectScreenshot = Page.prototype.expectScreenshot as
    | ((progress: unknown, options: { expected?: unknown }) => Promise<unknown>)
    | undefined;
  if (typeof expectScreenshot !== 'function')
    throw new IncompatibleError("Playwright's server Page has no expectScreenshot()");
  Page.prototype.expectScreenshot = async function (
    this: ServerPage,
    progress: unknown,
    options: { expected?: unknown },
  ) {
    if (options?.expected) return expectScreenshot.call(this, progress, options);
    baselinesBeingWritten++;
    try {
      return await expectScreenshot.call(this, progress, options);
    } finally {
      baselinesBeingWritten--;
    }
  };
}

const sha1 = (data: Buffer | string) => createHash('sha1').update(data).digest('hex');

/**
 * The captures known to match a baseline, by a key of the baseline's bytes, the comparison's options and Playwright's
 * version: in memory, and in the cache folder when only this user can write to it.
 */
export const screenshotMatchStore = {
  /** The cache folder that holds it; the run's own unless set. */
  root: undefined as string | undefined,
  folder: undefined as string | null | undefined,
  known: new Map<string, Set<string>>(),
  /** Forgets what this process read, and keeps the store in `root` from now on. */
  reset(root?: string): void {
    this.root = root;
    this.folder = undefined;
    this.known.clear();
  },
  directory(): string | null {
    if (this.folder === undefined) {
      this.folder = cacheFolder('screenshot-matches', this.root) ?? null;
    }
    return this.folder;
  },
  hashes(key: string): Set<string> {
    let hashes = this.known.get(key);
    if (!hashes) {
      hashes = new Set();
      const folder = this.directory();
      try {
        if (folder) for (const hash of readFileSync(join(folder, key), 'utf8').split('\n')) if (hash) hashes.add(hash);
      } catch {}
      this.known.set(key, hashes);
    }
    return hashes;
  },
  add(key: string, hash: string): void {
    const hashes = this.hashes(key);
    if (hashes.has(hash)) return;
    hashes.add(hash);
    const folder = this.directory();
    try {
      if (folder) appendFileSync(join(folder, key), `${hash}\n`);
    } catch {}
  },
};

type ScreenshotOptions = { expected?: Buffer; isNot?: boolean; locator?: { frame: ServerPage; selector: string } };

/** Names what the store holds: another number leaves the captures remembered under this one aside. */
const MATCH_FORMAT = '2';

/** The key of a baseline and the options of its comparison; the options that are objects only shape the capture. */
function matchKey(version: string, options: ScreenshotOptions): string {
  const primitives = Object.entries(options)
    .filter(([, value]) => value === null || typeof value !== 'object')
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return sha1([MATCH_FORMAT, version, sha1(options.expected!), JSON.stringify(primitives)].join('\0'));
}

/** The first capture of each screenshot assertion in progress, by its options, and the captures it has asked for. */
const firstCaptures = new WeakMap<object, { capture: Buffer | undefined; asked: number }>();
/** The classes whose captures are hooked. */
const captureClasses = new WeakSet<object>();

/** Gives an assertion its first capture, when it is known, the first time the assertion asks for one. */
function hookCapture(owner: ServerPage, method: string): void {
  const proto = Object.getPrototypeOf(owner);
  if (captureClasses.has(proto)) return;
  const capture = proto[method] as ((...args: unknown[]) => Promise<Buffer>) | undefined;
  if (typeof capture !== 'function') throw new IncompatibleError(`Playwright's screenshots have no ${method}()`);
  // The assertion's options are the last argument, the same object all along: assertions on one page can overlap.
  proto[method] = async function (this: ServerPage, ...args: unknown[]) {
    const first = firstCaptures.get(args[args.length - 1] as object);
    if (first && ++first.asked === 1 && first.capture) return first.capture;
    return capture.apply(this, args);
  };
  captureClasses.add(proto);
}

/**
 * A screenshot assertion against a baseline takes its first capture here, as Playwright's own first attempt takes it,
 * and passes without decoding it when its bytes are the baseline's or those of a capture that matched the same
 * baseline with the same options before. Otherwise Playwright's comparison runs and receives that capture as its
 * first: a capture that passes there at the first attempt is remembered.
 */
export function hookScreenshotMatches(Page: ServerPage, version: string): void {
  const expectScreenshot = Page.prototype.expectScreenshot as (
    progress: Progress,
    options: ScreenshotOptions,
  ) => Promise<unknown>;
  Page.prototype.expectScreenshot = async function (this: ServerPage, progress: Progress, options: ScreenshotOptions) {
    if (!state.screenshotMatches || !Buffer.isBuffer(options?.expected) || options.isNot)
      return expectScreenshot.call(this, progress, options);
    // The capture Playwright's first attempt takes: the element's, or the page's after the pre-action checks.
    const owner = options.locator ? options.locator.frame : this.screenshotter;
    const method = options.locator ? 'rafrafTimeoutScreenshotElementWithProgress' : 'screenshotPage';
    hookCapture(owner, method);
    let capture: Buffer | undefined;
    try {
      if (options.locator) capture = await owner[method](progress, options.locator.selector, 0, options);
      else {
        await this.performActionPreChecks(progress);
        capture = await owner[method](progress, options);
      }
    } catch {}
    const key = matchKey(version, options);
    const hash = capture && sha1(capture);
    if (capture && hash && (capture.equals(options.expected) || screenshotMatchStore.hashes(key).has(hash))) {
      state.counters.screenshotMatches++;
      return {};
    }
    // Playwright's comparison takes the capture above as its first, and its own after that.
    const first = { capture, asked: 0 };
    firstCaptures.set(options, first);
    try {
      const result = await expectScreenshot.call(this, progress, options);
      if (hash && first.asked === 1) {
        screenshotMatchStore.add(key, hash);
        state.counters.rememberedScreenshots++;
      }
      return result;
    } finally {
      firstCaptures.delete(options);
    }
  };
}
