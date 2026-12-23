// fastStackTraces: the stacks of the worker, and those Playwright's server captures for errors that seldom happen.

import { checkVersion, IncompatibleError, playwrightCore, sourceOf, type ServerPage } from './playwright';
import { state } from './state';

/** source-map-support's formatter, which fastStackTraces calls for the frames that may have a source map. */
export let sourceMappedStackTrace: ((error: Error, stack: NodeJS.CallSite[]) => string) | undefined;

let raceHooked = false;
let runHooked = false;

const LIBRARY_FILE = /^node:|[\\/]node_modules[\\/]/;

type CallSitePosition = { name?: string } | null;
type WrapCallSite = (
  frame: NodeJS.CallSite,
  position: { nextPosition: CallSitePosition; curPosition: CallSitePosition },
) => NodeJS.CallSite;

/**
 * Formats this worker's stack traces as source-map-support does, without looking up a source map for the frames of
 * Node and of `node_modules`, which have none: Playwright captures a stack of 50 frames for every API call.
 */
export function installFastStackTraces({ allowUntested = process.env.PIWI_TURBO_ALLOW_UNTESTED === '1' } = {}): void {
  if (sourceMappedStackTrace) return;
  const { version, load } = playwrightCore();
  checkVersion(version, allowUntested);
  const sourceMapped = Error.prepareStackTrace;
  if (typeof sourceMapped !== 'function' || !sourceOf(sourceMapped).includes('wrapCallSite(stack[')) {
    throw new IncompatibleError("the worker's stack traces are not formatted by source-map-support");
  }
  const wrapCallSite = (load('playwright-core/lib/utilsBundle') as { sourceMapSupport?: { wrapCallSite?: unknown } })
    .sourceMapSupport?.wrapCallSite as WrapCallSite | undefined;
  if (typeof wrapCallSite !== 'function')
    throw new IncompatibleError('playwright-core has no sourceMapSupport.wrapCallSite');
  // source-map-support's own frame formatter, taken from a frame it wrapped.
  Error.prepareStackTrace = (_error, stack) => stack;
  const sample = (new Error().stack as unknown as NodeJS.CallSite[])[0];
  Error.prepareStackTrace = sourceMapped;
  const formatFrame = wrapCallSite(sample, { nextPosition: null, curPosition: null }).toString;
  if (formatFrame === Object.prototype.toString) {
    throw new IncompatibleError("source-map-support's wrapped frames no longer format themselves");
  }
  sourceMappedStackTrace = sourceMapped;
  // source-map-support's loop: a frame takes the name its caller's source map gives it, so such a frame is wrapped.
  Error.prepareStackTrace = (error: Error, stack: NodeJS.CallSite[]) => {
    const position = { nextPosition: null as CallSitePosition, curPosition: null as CallSitePosition };
    const lines: string[] = [];
    for (let i = stack.length - 1; i >= 0; i--) {
      const frame = stack[i];
      const file = frame.getFileName();
      if (file && LIBRARY_FILE.test(file) && !frame.isNative() && !frame.isEval() && !position.nextPosition?.name) {
        lines.push(`\n    at ${formatFrame.call(frame)}`);
        position.curPosition = null;
      } else {
        lines.push(`\n    at ${wrapCallSite(frame, position)}`);
      }
      position.nextPosition = position.curPosition;
    }
    return `${error?.name || 'Error'}: ${error?.message || ''}${lines.reverse().join('')}`;
  };
}

/** Whether Playwright shows its internal stack frames in the errors it gives (`PWDEBUGIMPL`, its own tests). */
export function internalFramesShown(): boolean {
  const utils = playwrightCore().load('playwright-core/lib/coreBundle').utils as
    | { showInternalStackFrames?: () => boolean; isUnderTest?: () => boolean }
    | undefined;
  if (typeof utils?.showInternalStackFrames !== 'function' || typeof utils.isUnderTest !== 'function')
    throw new IncompatibleError('playwright-core has no showInternalStackFrames()/isUnderTest()');
  return utils.showInternalStackFrames() || utils.isUnderTest();
}

/**
 * fastStackTraces, with other hooks on: every evaluation in a page races its context's destruction, and the race
 * captures a stack of the server's frames as it starts (Playwright 1.64 and 1.65 format it there too), in case it must
 * clone the destruction's error with it. The client gives a failed call the test's own frames, so the test's error
 * reads the same without it; a trace records the server's error with no internal frames. The race captures no stack
 * instead.
 */
export function hookContextRaces(proto: ServerPage): void {
  const contextCreated = proto.contextCreated as ((world: string, context: ServerPage) => void) | undefined;
  if (typeof contextCreated !== 'function') throw new IncompatibleError("Playwright's frame has no contextCreated()");
  proto.contextCreated = function (this: ServerPage, world: string, context: ServerPage) {
    if (!raceHooked) {
      try {
        hookContextRace(context);
      } catch (error) {
        state.error ??= error as Error;
      }
    }
    return contextCreated.call(this, world, context);
  };
}

function hookContextRace(context: ServerPage): void {
  let owner = context && Object.getPrototypeOf(context);
  while (owner && !Object.prototype.hasOwnProperty.call(owner, 'raceAgainstContextDestroyed'))
    owner = Object.getPrototypeOf(owner);
  const race = owner?.raceAgainstContextDestroyed as ((promise: Promise<unknown>) => Promise<unknown>) | undefined;
  const scope = context?._contextDestroyedScope;
  const scopeRace = scope && Object.getPrototypeOf(scope)._race;
  const scopeSource = sourceOf(scopeRace);
  // 1.64 and 1.65 format the stack at once (`new Error().stack`), 1.66 keeps the error and formats it as it clones it.
  const capture = scopeSource.indexOf('new Error()');
  if (
    typeof race !== 'function' ||
    !sourceOf(race).includes('this._contextDestroyedScope.race(promise)') ||
    !sourceOf(Object.getPrototypeOf(scope).race).includes('return this._race(') ||
    typeof scopeRace !== 'function' ||
    capture < 0
  ) {
    throw new IncompatibleError(
      "Playwright's race against a destroyed context no longer captures its stack as it starts",
    );
  }
  // The stack is captured before the race's first await: everything the race runs until then runs at a limit of 0,
  // its stack capture and the promises it creates.
  if (scopeSource.slice(0, capture).includes('await '))
    throw new IncompatibleError("Playwright's race against a destroyed context awaits before it captures its stack");
  owner.raceAgainstContextDestroyed = function (this: ServerPage, promise: Promise<unknown>) {
    if (!state.lightRaces) return race.call(this, promise);
    state.counters.lightRaces++;
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      return race.call(this, promise);
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
  raceHooked = true;
}

/**
 * fastStackTraces, in Playwright's server: for each run that has a timeout, Playwright prepares the error of that
 * timeout, whose stack only a run that times out reports: the instrumentation before and after every call, and the
 * call itself when it has a timeout. The call runner is reached from the first one a dispatcher creates.
 */
export function hookCallRunners(core: ServerPage): void {
  let owner = core.server?.PageDispatcher?.prototype;
  while (owner && !Object.prototype.hasOwnProperty.call(owner, 'createProgressController'))
    owner = Object.getPrototypeOf(owner);
  const create = owner?.createProgressController as ((...args: unknown[]) => ServerPage) | undefined;
  if (typeof create !== 'function')
    throw new IncompatibleError("Playwright's dispatchers have no createProgressController()");
  owner.createProgressController = function (this: ServerPage, ...args: unknown[]) {
    const controller = create.apply(this, args);
    if (!runHooked) {
      try {
        hookCallRunner(Object.getPrototypeOf(controller));
      } catch (error) {
        state.error ??= error as Error;
      }
    }
    return controller;
  };
}

function hookCallRunner(proto: ServerPage): void {
  const run = proto?.run as ((task: (progress: unknown) => unknown, timeout?: number) => Promise<unknown>) | undefined;
  const source = sourceOf(run);
  const prepared = source.indexOf('new TimeoutError(');
  const started = source.indexOf('await task(');
  // The error is made before the task starts, and the run awaits nothing before the task.
  if (typeof run !== 'function' || prepared < 0 || started < prepared || source.indexOf('await ') !== started)
    throw new IncompatibleError("Playwright's calls no longer prepare their timeout's error before their task starts");
  proto.run = function (this: ServerPage, task: (progress: unknown) => unknown, timeout?: number) {
    // A run without a timeout prepares no error.
    if (!state.lightTimeouts || !timeout) return run.call(this, task, timeout);
    state.counters.lightTimeouts++;
    const limit = Error.stackTraceLimit;
    let restored = false;
    // The limit is back before the task runs: the errors it makes capture their stack.
    const restore = () => {
      if (restored) return;
      restored = true;
      Error.stackTraceLimit = limit;
    };
    Error.stackTraceLimit = 0;
    try {
      return run.call(
        this,
        (progress: unknown) => {
          restore();
          return task(progress);
        },
        timeout,
      );
    } finally {
      restore();
    }
  };
  runHooked = true;
}
