// fastReset: what Playwright's reset of a reused context may leave out, and keepStaticCache's part of that reset.

import { IncompatibleError, isChromium, sourceOf, type ServerPage } from './playwright';
import { state } from './state';
import { leftOnlyStaticAssets, watchesStaticCache } from './static-cache-watch';

const CLEARED_STORAGE =
  'local_storage,indexeddb,cache_storage,service_workers,file_systems,websql,shared_storage,storage_buckets';

/** The CDP session of a server context's first page, on Chromium. */
function mainSession(context: ServerPage): ServerPage {
  return context.pages?.()[0]?.delegate?._mainFrameSession?._client;
}

export function hookContextReset(core: ServerPage): void {
  const proto = core.server?.BrowserContext?.prototype;
  const resetForReuse = proto?.resetForReuse as ((progress: unknown, params: unknown) => Promise<unknown>) | undefined;
  const setStorageState = proto?.setStorageState as
    | ((progress: unknown, storageState: unknown, mode: string) => Promise<unknown>)
    | undefined;
  if (typeof resetForReuse !== 'function' || typeof setStorageState !== 'function')
    throw new IncompatibleError("Playwright's server BrowserContext has no resetForReuse()/setStorageState()");
  if (!sourceOf(setStorageState).includes('this.clearCache()'))
    throw new IncompatibleError("Playwright's context reset no longer clears the HTTP cache through clearCache()");
  const setStorage = setStorageState;
  const reset = sourceOf(resetForReuse);
  const blank = reset.indexOf('gotoImpl(progress, "about:blank", {})');
  const storage = reset.indexOf('setStorageState(progress, this._options.storageState, "resetForReuse")');
  if (blank < 0 || storage < blank || !sourceOf(setStorageState).includes('this._origins'))
    throw new IncompatibleError("Playwright's context reset no longer runs the steps fastReset expects");
  // fastReset: whether the next test asks for the context options the last one had, which the tab's own reset applies
  // again otherwise, and whether the test left the clock's or WebAuthn's page scripts, which leave the context only after
  // its reset loaded about:blank, so that document still runs them (hookPageReset).
  proto.resetForReuse = function (this: ServerPage, progress: unknown, params: unknown) {
    if (state.fastReset) {
      const options = JSON.stringify(params ?? null);
      sameOptions.set(this, lastOptions.get(this) === options);
      lastOptions.set(this, options);
      pageScriptsLeft.set(this, pageScriptsInstalled(this));
    }
    return resetForReuse.call(this, progress, params);
  };
  // keepStaticCache: the reset leaves the HTTP cache of a context whose last test loaded static assets only.
  proto.setStorageState = async function (this: ServerPage, progress: unknown, storageState: unknown, mode: string) {
    restoringStorage++;
    try {
      if (mode !== 'resetForReuse' || !state.keepStaticCache || !watchesStaticCache(this))
        return await resetStorage.call(this, progress, storageState, mode);
      if (state.error) throw state.error;
      if (!(await leftOnlyStaticAssets(this))) return await resetStorage.call(this, progress, storageState, mode);
      this.clearCache = async () => {
        state.counters.keptCaches++;
      };
      try {
        return await resetStorage.call(this, progress, storageState, mode);
      } finally {
        delete this.clearCache;
      }
    } finally {
      restoringStorage--;
    }
  };
  // Playwright's reset restores the storage once the test's other pages are closed and its tab is on about:blank. The
  // storage of every origin the test visited, the tab's session storage included, is cleared here through CDP, so
  // Playwright loads only the configured storage state's origins. With no page left, Playwright opens one and loads
  // each origin to clear it, all but its Cache Storage, cleared after.
  async function resetStorage(this: ServerPage, progress: unknown, storageState: unknown, mode: string) {
    const origins = this._origins as Set<string> | undefined;
    if (mode !== 'resetForReuse' || !state.fastReset || !(origins instanceof Set))
      return setStorage.call(this, progress, storageState, mode);
    const visited = [...origins];
    const session = mainSession(this);
    if (session) {
      state.counters.fastResets++;
      for (const origin of visited)
        await session.send('Storage.clearDataForOrigin', { origin, storageTypes: CLEARED_STORAGE });
      origins.clear();
      return setStorage.call(this, progress, storageState, mode);
    }
    const result = await setStorage.call(this, progress, storageState, mode);
    const opened = mainSession(this);
    if (opened) {
      for (const origin of visited)
        await opened.send('Storage.clearDataForOrigin', { origin, storageTypes: 'cache_storage' });
    }
    return result;
  }
}

/** The context options each reused context was last reset with, as JSON. */
const lastOptions = new WeakMap<object, string>();
/** Whether each reused context's last reset asked for the options of the reset before it. */
const sameOptions = new WeakMap<object, boolean>();
/** Whether each reused context had the clock's or WebAuthn's page scripts when its last reset began. */
const pageScriptsLeft = new WeakMap<object, boolean>();

/** Whether the clock or the WebAuthn credentials of a server context have scripts installed in its pages. */
function pageScriptsInstalled(context: ServerPage): boolean {
  const clockScripts = context.clock?._initScripts;
  const credentials = context.credentials;
  const dispose = sourceOf(credentials?.dispose);
  if (!Array.isArray(clockScripts) || !dispose.includes('this._initScript') || !dispose.includes('this._binding'))
    throw new IncompatibleError(
      "Playwright's clock and WebAuthn credentials no longer keep their page scripts as read",
    );
  return clockScripts.length > 0 || !!credentials._initScript || !!credentials._binding;
}
/** Storage restores in progress: they load documents that run no action. */
export let restoringStorage = 0;

/** Whether the test left the tab's own viewport, media and extra headers alone. */
function untouchedEmulation(page: ServerPage): boolean {
  const media = (page._emulatedMedia ?? {}) as Record<string, unknown>;
  return (
    page._emulatedSize === undefined &&
    page._extraHTTPHeaders === undefined &&
    Object.values(media).every((value) => value === undefined)
  );
}

/**
 * fastReset: the context's reset has just loaded about:blank in the tab, so the tab's own reset loads it again and
 * applies the context's viewport and media to it again only when the test changed them, left the clock's or WebAuthn's
 * scripts in that document, or the next test asks for other context options. Its mouse reset always runs.
 */
export function hookPageReset(Page: ServerPage): void {
  const reset = Page.prototype.resetForReuse as ((progress: unknown) => Promise<void>) | undefined;
  const source = sourceOf(reset);
  if (
    typeof reset !== 'function' ||
    !source.includes('gotoImpl(progress, "about:blank", {})') ||
    !source.includes('this.delegate.resetForReuse(progress)') ||
    !['_emulatedSize', '_emulatedMedia', '_extraHTTPHeaders'].every((field) => source.includes(`this.${field} =`))
  ) {
    throw new IncompatibleError("Playwright's page reset no longer loads about:blank, then resets emulation and input");
  }
  Page.prototype.resetForReuse = function (this: ServerPage, progress: unknown) {
    if (
      state.fastReset &&
      isChromium(this) &&
      sameOptions.get(this.browserContext) &&
      pageScriptsLeft.get(this.browserContext) === false &&
      untouchedEmulation(this) &&
      this.mainFrame().url() === 'about:blank'
    ) {
      state.counters.lightPageResets++;
      return this.delegate.resetForReuse(progress);
    }
    return reset.call(this, progress);
  };
}

/** The CDP clients of the Chromium tabs a pointer acted in since their last reset. */
const pointerUsed = new WeakSet<object>();

/** With fastReset, the reset of a tab no pointer acted in since its last one skips moving the mouse away. */
export function hookPointerReset(delegate: ServerPage): void {
  const client = delegate._mainFrameSession._client;
  const mouse = delegate.rawMouse;
  const touchscreen = delegate.rawTouchscreen;
  if (mouse?._client !== client || touchscreen?._client !== client)
    throw new IncompatibleError("Chromium's raw mouse and touchscreen no longer use the page's CDP session");
  const reset = Object.getPrototypeOf(delegate).resetForReuse as ((progress: unknown) => Promise<void>) | undefined;
  const source = sourceOf(reset);
  if (!source.includes('this.rawMouse.move(progress, -1, -1') || source.split('await ').length !== 2)
    throw new IncompatibleError("Chromium's page reset no longer only moves the mouse away");
  const inputs: Array<[object, string[]]> = [
    [Object.getPrototypeOf(mouse), ['move', 'down', 'up', 'wheel']],
    [Object.getPrototypeOf(touchscreen), ['tap']],
  ];
  for (const [proto, names] of inputs) {
    for (const name of names) {
      const original = (proto as Record<string, (...args: unknown[]) => unknown>)[name];
      if (typeof original !== 'function') throw new IncompatibleError(`Chromium's raw input has no ${name}()`);
      (proto as Record<string, unknown>)[name] = function (this: ServerPage, ...args: unknown[]) {
        pointerUsed.add(this._client);
        return original.apply(this, args);
      };
    }
  }
  Object.getPrototypeOf(delegate).resetForReuse = async function (this: ServerPage, progress: unknown) {
    const tab = this._mainFrameSession?._client;
    // The mouse was never over this tab's content since its last reset: no hover state to clear.
    if (state.fastReset && tab && !pointerUsed.has(tab)) {
      state.counters.skippedPointerResets++;
      return;
    }
    await reset!.call(this, progress);
    pointerUsed.delete(tab);
  };
}
