// failFast: a failing web-first assertion ends once nothing can change the page before its timeout.

import { IncompatibleError, sourceOf, type Progress, type ServerPage } from './playwright';
import { state } from './state';

/** Thrown inside the retry loop to end an assertion the page can no longer satisfy. */
class FailFastError extends Error {
  constructor() {
    super('@piwitests/turbo: nothing can change the page before the timeout');
    this.name = 'FailFastError';
  }
}

const IDLE_CHECK_MS = 250;
/**
 * How long a page must look idle, with nothing happening in it, before an assertion ends: long enough for a message,
 * an event or a frame on its way, which no tracker shows, to arrive.
 */
const IDLE_FOR_MS = 500;
const NO_INFLIGHT_REQUESTS = "Playwright's frames no longer keep their requests in flight in _inflightRequests";

/** The calls from a page into Node code (`exposeFunction`, `exposeBinding`) that have not returned, by page. */
const bindingCalls = new WeakMap<object, number>();

/**
 * What the pages of `frame`'s context have been through, when nothing can change them within `remaining` milliseconds:
 * the same text at two polls means that nothing happened in between. `undefined` when something can change them.
 */
async function idleMark(frame: ServerPage, remaining: number): Promise<string | undefined> {
  // Every page of the context: a popup or another tab can post to the page, or change what it shows.
  const pages: ServerPage[] = frame._page.browserContext.pages();
  if (pages.some((page) => bindingCalls.get(page))) return undefined;
  const frames: ServerPage[] = pages.flatMap((page) => page.frames());
  // Checked as the hook installs: a frame without it here is reported at the next test, and this assertion waits.
  if (frames.some((each) => !(each._inflightRequests instanceof Set))) {
    state.error ??= new IncompatibleError(NO_INFLIGHT_REQUESTS);
    return undefined;
  }
  if (frames.some((each) => each._inflightRequests.size)) return undefined;
  const checks = frames.map(async (each): Promise<number | false> => {
    const context = await each.context('main');
    const injected = await context.injectedScript();
    return await injected.evaluate(
      (_: unknown, ms: number) =>
        (globalThis as { __piwiTurboIdle?: (ms: number) => number | false }).__piwiTurboIdle?.(ms) ?? false,
      remaining,
    );
  });
  const timeout = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), IDLE_CHECK_MS));
  try {
    return await Promise.race([
      Promise.all(checks).then((marks) => (marks.includes(false) ? undefined : marks.join())),
      timeout,
    ]);
  } catch {
    return undefined;
  }
}

export function hookFailFast(frame: ServerPage, proto: ServerPage): void {
  const { expect, _expectInternal: expectInternal, isNonRetriableError } = proto;
  if (!(frame._inflightRequests instanceof Set)) throw new IncompatibleError(NO_INFLIGHT_REQUESTS);
  if (
    typeof expect !== 'function' ||
    typeof expectInternal !== 'function' ||
    typeof isNonRetriableError !== 'function'
  ) {
    throw new IncompatibleError("Playwright's frame has no expect/_expectInternal/isNonRetriableError");
  }
  const source = sourceOf(expect);
  if (!source.includes('retryWithProgressAndBackoff') || !source.includes('_expectInternal')) {
    throw new IncompatibleError("Playwright's frame.expect no longer polls through _expectInternal");
  }
  const pageProto = Object.getPrototypeOf(frame._page);
  const onBindingCalled = pageProto.onBindingCalled as ((...args: unknown[]) => Promise<void>) | undefined;
  if (typeof onBindingCalled !== 'function' || !sourceOf(onBindingCalled).includes('await PageBinding.dispatch('))
    throw new IncompatibleError("Playwright's server Page no longer awaits a binding's call in onBindingCalled()");
  pageProto.onBindingCalled = async function (this: ServerPage, ...args: unknown[]) {
    bindingCalls.set(this, (bindingCalls.get(this) ?? 0) + 1);
    try {
      return await onBindingCalled.apply(this, args);
    } finally {
      bindingCalls.set(this, bindingCalls.get(this)! - 1);
    }
  };
  const startedAt = new WeakMap<object, number>();
  const idle = new WeakMap<object, { mark: string; since: number }>();
  proto.expect = function (this: ServerPage, progress: Progress, ...rest: unknown[]) {
    startedAt.set(progress, Date.now());
    return expect.call(this, progress, ...rest);
  };
  proto._expectInternal = async function (
    this: ServerPage,
    progress: Progress,
    selector: unknown,
    options: { isNot: boolean },
    lastIntermediateResult: unknown,
    noAbort: boolean,
  ) {
    const result = await expectInternal.call(this, progress, selector, options, lastIntermediateResult, noAbort);
    if (!state.failFast || noAbort || result.matches !== options.isNot) return result;
    const started = startedAt.get(progress);
    const remaining = progress.timeout && started !== undefined ? started + progress.timeout - Date.now() : Infinity;
    const mark = await idleMark(this, remaining);
    const before = idle.get(progress);
    if (mark === undefined) {
      idle.delete(progress);
      return result;
    }
    if (before?.mark !== mark) idle.set(progress, { mark, since: Date.now() });
    if (before?.mark !== mark || Date.now() - before.since < IDLE_FOR_MS) return result;
    state.counters.failedFast++;
    (progress as { log?: (message: string) => void }).log?.(
      '  @piwitests/turbo: nothing can change the page before the timeout, failing now',
    );
    throw new FailFastError();
  };
  // A hook that does not fit ends the action with its reason: Playwright's retry polls through any other error
  // until the timeout.
  proto.isNonRetriableError = function (this: ServerPage, error: unknown) {
    return (
      error instanceof FailFastError || error instanceof IncompatibleError || isNonRetriableError.call(this, error)
    );
  };
}
