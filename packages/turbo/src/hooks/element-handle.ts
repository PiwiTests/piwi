// The element handle class: skipStabilityWait, and fastActions' previews and click points.

import { IncompatibleError, isChromium, sourceOf, type ServerPage } from './playwright';
import { state } from './state';

/** Whether the element handle's hooks are in, or why they did not fit: the reason actions that need them end with. */
export const elementHook = { installed: false, failure: undefined as Error | undefined };

export function hookElementHandle(handle: ServerPage): void {
  const proto = Object.getPrototypeOf(handle);
  const evaluateInUtility = proto.evaluateInUtility as ((fn: unknown, arg: unknown) => Promise<unknown>) | undefined;
  if (typeof evaluateInUtility !== 'function' || typeof proto._performPointerAction !== 'function') {
    throw new IncompatibleError("Playwright's element handle has no evaluateInUtility/_performPointerAction");
  }
  if (!sourceOf(proto._performPointerAction).includes('checkElementStates(node, elementStates')) {
    throw new IncompatibleError("Playwright's pointer action no longer checks its element states in one call");
  }
  proto.evaluateInUtility = function (this: ServerPage, fn: unknown, arg: unknown) {
    const states = (arg as { elementStates?: unknown } | undefined)?.elementStates;
    if (state.skipStabilityWait && Array.isArray(states) && states.includes('stable')) {
      state.counters.skippedStabilityWaits++;
      return evaluateInUtility.call(this, fn, {
        ...(arg as object),
        elementStates: states.filter((each) => each !== 'stable'),
      });
    }
    return evaluateInUtility.call(this, fn, arg);
  };
  hookPreviews(handle, proto);
  hookClickPoint(proto);
  elementHook.installed = true;
}

/** The element handles whose preview waits for a client to be given the handle. */
const deferredPreviews = new WeakSet<object>();

/**
 * fastActions: Playwright asks the page for a preview of every element handle it creates, the element of each action
 * included. The handles of its utility world are its own: theirs is asked for when a client is given one, and
 * before a file chooser is made of one.
 */
function hookPreviews(handle: ServerPage, proto: ServerPage): void {
  const initialize = proto._initializePreview as (() => Promise<void>) | undefined;
  const setCallback = Object.getPrototypeOf(proto)?._setPreviewCallback as ((callback: unknown) => void) | undefined;
  if (
    typeof initialize !== 'function' ||
    typeof setCallback !== 'function' ||
    !sourceOf(handle.constructor).includes('this._initializePreview()')
  )
    throw new IncompatibleError("Playwright's element handles no longer ask for their preview as they are created");
  const page = handle._page ? Object.getPrototypeOf(handle._page) : undefined;
  const fileChooserOpened = page?._onFileChooserOpened as ((opened: ServerPage) => Promise<void>) | undefined;
  if (typeof fileChooserOpened !== 'function' || !sourceOf(fileChooserOpened).includes('new FileChooser(handle'))
    throw new IncompatibleError("Playwright's page no longer makes a file chooser of the element handle it is given");
  proto._initializePreview = function (this: ServerPage) {
    if (!state.fastActions || this._context?.world !== 'utility') return initialize.call(this);
    state.counters.deferredPreviews++;
    deferredPreviews.add(this);
    return Promise.resolve();
  };
  proto._setPreviewCallback = function (this: ServerPage, callback: unknown) {
    setCallback.call(this, callback);
    if (deferredPreviews.delete(this)) initialize.call(this).catch(() => {});
  };
  // A file chooser's element is given to the client as the chooser opens: its preview is there before.
  page._onFileChooserOpened = async function (this: ServerPage, opened: ServerPage) {
    if (deferredPreviews.delete(opened)) await initialize.call(opened).catch(() => {});
    return fileChooserOpened.call(this, opened);
  };
}

/**
 * The pointer actions in progress: the click point each asked for behind its last scroll, and the scrolls it makes
 * before that one.
 */
const pointerActions = new WeakMap<object, { point?: Promise<unknown>; earlier: number }>();

/**
 * fastActions, on Chromium: a pointer action scrolls its element into view, waits for the answer, then asks for the
 * point to click. Both commands go to the same session, which runs them in order: the point is asked for right
 * behind the scroll, and both answers arrive together.
 */
function hookClickPoint(proto: ServerPage): void {
  const perform = proto._performPointerAction as (...args: unknown[]) => Promise<unknown>;
  const scroll = proto._scrollRectIntoViewIfNeeded as
    | ((progress: unknown, rect: unknown) => Promise<unknown>)
    | undefined;
  const clickablePoint = proto._clickablePoint as ((progress: unknown) => Promise<unknown>) | undefined;
  const action = sourceOf(perform);
  const scrolled = action.lastIndexOf('await doScrollIntoView(');
  if (
    typeof scroll !== 'function' ||
    typeof clickablePoint !== 'function' ||
    !action.includes('return await this._scrollRectIntoViewIfNeeded(') ||
    scrolled < 0 ||
    action.indexOf('await this._clickablePoint(progress)') < scrolled ||
    action.split('await doScrollIntoView(').length !== 3 ||
    !/if \(this\._frame\.parentFrame\(\)\) \{\s*await doScrollIntoView\(/.test(action) ||
    !sourceOf(scroll).includes('this._page.delegate.scrollRectIntoViewIfNeeded(this, rect)') ||
    !sourceOf(clickablePoint).includes('this._page.delegate.getContentQuads(this)')
  )
    throw new IncompatibleError("Playwright's pointer action no longer scrolls, then asks for its click point");
  proto._performPointerAction = async function (this: ServerPage, ...args: unknown[]) {
    if (!state.fastActions || !isChromium(this._page ?? {})) return perform.apply(this, args);
    // In a child frame, a first scroll brings the element into view before its states are checked.
    pointerActions.set(this, { earlier: this._frame?.parentFrame?.() ? 1 : 0 });
    try {
      return await perform.apply(this, args);
    } finally {
      pointerActions.delete(this);
    }
  };
  proto._scrollRectIntoViewIfNeeded = function (this: ServerPage, progress: unknown, rect: unknown) {
    const result = scroll.call(this, progress, rect);
    const pointer = pointerActions.get(this);
    if (pointer && pointer.earlier > 0) {
      pointer.earlier--;
    } else if (pointer) {
      // The point of a scroll before this one is that of another position.
      pointer.point = rect === undefined ? clickablePoint.call(this, progress) : undefined;
      pointer.point?.catch(() => {});
    }
    return result;
  };
  proto._clickablePoint = function (this: ServerPage, progress: unknown) {
    const pointer = pointerActions.get(this);
    const early = pointer?.point;
    if (!pointer || !early) return clickablePoint.call(this, progress);
    pointer.point = undefined;
    state.counters.earlyPoints++;
    return early;
  };
}
