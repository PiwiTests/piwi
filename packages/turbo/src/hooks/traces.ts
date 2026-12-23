// fastTraces: a traced call returns while its DOM snapshots are taken.

import { IncompatibleError, isChromium, sourceOf, type ServerPage } from './playwright';
import { state } from './state';

/** fastTraces: wraps the DOM snapshots of the trace of a server page's context (`hookSnapshots`). */
export function hookTracer(page: ServerPage): void {
  hookSnapshots(page.browserContext?.tracing);
}

/** At most this many DOM snapshots of a trace in flight: one more is taken the stock way, holding its call. */
const MAX_PENDING_SNAPSHOTS = 20;
/** How long a snapshot in flight holds the calls that wait for it, as long as Playwright waits for one. */
const SNAPSHOT_WAIT_MS = 3_000;
/**
 * The calls whose own before-snapshot may be left in flight. Each acts on its frame through that frame's protocol
 * session, after the snapshot's request, or sends input only after the snapshot Playwright awaits right before input
 * or a round trip to the page, so the page takes the snapshot first.
 */
const SNAPSHOT_FREE_CALLS = new Set([
  ...['Frame', 'ElementHandle'].flatMap((type) =>
    [
      'check',
      'click',
      'dblclick',
      'dispatchEvent',
      'evalOnSelector',
      'evalOnSelectorAll',
      'evaluateExpression',
      'evaluateExpressionHandle',
      'fill',
      'focus',
      'getAttribute',
      'hover',
      'innerHTML',
      'innerText',
      'inputValue',
      'isChecked',
      'isDisabled',
      'isEditable',
      'isEnabled',
      'isHidden',
      'isVisible',
      'press',
      'querySelector',
      'querySelectorAll',
      'selectOption',
      'setInputFiles',
      'tap',
      'textContent',
      'type',
      'uncheck',
      'waitForSelector',
    ].map((method) => `${type}.${method}`),
  ),
  'Frame.blur',
  'Frame.content',
  'Frame.expect',
  'Frame.queryCount',
  'Frame.waitForFunction',
  'Frame.waitForTimeout',
  'ElementHandle.boundingBox',
  'ElementHandle.scrollIntoViewIfNeeded',
  'ElementHandle.waitForElementState',
  'JSHandle.evaluateExpression',
  'JSHandle.evaluateExpressionHandle',
]);
/**
 * The calls that wait for the snapshots in flight before they start: those that reach the page outside the order of
 * its protocol session (navigation, closing, the page's own input, rendering, emulation, a CDP session the test
 * opened), and the trace's stop, which writes what the trace holds.
 */
const SNAPSHOT_BARRIER_CALLS = new Set([
  'Frame.goto',
  'Frame.dragAndDrop',
  'Frame.drop',
  'Page.reload',
  'Page.goBack',
  'Page.goForward',
  'Page.close',
  'Page.keyboardDown',
  'Page.keyboardUp',
  'Page.keyboardInsertText',
  'Page.keyboardType',
  'Page.keyboardPress',
  'Page.mouseMove',
  'Page.mouseDown',
  'Page.mouseUp',
  'Page.mouseClick',
  'Page.mouseWheel',
  'Page.touchscreenTap',
  'Page.screenshot',
  'Page.expectScreenshot',
  'ElementHandle.screenshot',
  'Page.setViewportSize',
  'Page.emulateMedia',
  'BrowserContext.close',
  'CDPSession.send',
  'Tracing.tracingStopChunk',
  'Tracing.tracingStop',
]);
/** The DOM snapshots in flight, per trace recorder; each leaves the set when taken, or after `SNAPSHOT_WAIT_MS`. */
const pendingSnapshots = new WeakMap<object, Set<Promise<void>>>();
/** The trace recorder prototypes hookSnapshots has wrapped. */
const snapshotsHooked = new WeakSet<object>();

/**
 * fastTraces, on Chromium: the DOM snapshot a trace takes after a call, and before a call in `SNAPSHOT_FREE_CALLS`, is
 * left in flight rather than awaited, when it is the only capture of that phase (no screen or aria snapshots, no
 * coverage). A call in `SNAPSHOT_BARRIER_CALLS` waits for the snapshots in flight first. The snapshot taken right
 * before an action's input is awaited as in stock.
 */
function hookSnapshots(tracing: ServerPage): void {
  const proto = tracing && Object.getPrototypeOf(tracing);
  if (proto && snapshotsHooked.has(proto)) return;
  const capture = proto?._captureSnapshot as
    | ((progress: ServerPage, sdkObject: ServerPage, phase: string) => Promise<void>)
    | undefined;
  const onBeforeCall = proto?.onBeforeCall as ((...args: unknown[]) => Promise<void>) | undefined;
  const captureSource = sourceOf(capture);
  if (
    typeof capture !== 'function' ||
    typeof onBeforeCall !== 'function' ||
    !sourceOf(onBeforeCall).includes('return this._captureSnapshot(progress, sdkObject, "before")') ||
    !sourceOf(proto.onAfterCall).includes('return this._captureSnapshot(progress, sdkObject, "after")') ||
    !sourceOf(proto.onBeforeInputAction).includes('return this._captureSnapshot(progress, sdkObject, "action")') ||
    !captureSource.includes('this._snapshotter.captureSnapshot(page, progress.metadata.id, phase') ||
    !captureSource.includes('const options = this._state?.options;') ||
    !captureSource.includes('options?.snapshotScreen') ||
    !captureSource.includes('options?.snapshotAria') ||
    !captureSource.includes('this._captureCoverage(') ||
    !sourceOf(proto._captureCoverage).includes('this._coverageRecorder')
  ) {
    throw new IncompatibleError(
      "Playwright's trace recorder no longer takes its DOM snapshots the way fastTraces expects",
    );
  }
  proto._captureSnapshot = function (this: ServerPage, progress: ServerPage, sdkObject: ServerPage, phase: string) {
    const { type, method } = progress.metadata ?? {};
    const options = this._state?.options;
    let pending = pendingSnapshots.get(this);
    if (
      !state.fastTraces ||
      (phase !== 'after' && !(phase === 'before' && SNAPSHOT_FREE_CALLS.has(`${type}.${method}`))) ||
      !isChromium(sdkObject.attribution?.page ?? {}) ||
      options?.snapshotScreen ||
      options?.snapshotAria ||
      this._coverageRecorder ||
      (pending?.size ?? 0) >= MAX_PENDING_SNAPSHOTS
    ) {
      return capture.call(this, progress, sdkObject, phase);
    }
    if (!pending) pendingSnapshots.set(this, (pending = new Set()));
    const snapshots = pending;
    state.counters.deferredSnapshots++;
    const snapshot = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, SNAPSHOT_WAIT_MS);
      timer.unref();
      void capture
        .call(this, progress, sdkObject, phase)
        .catch(() => {})
        .then(() => {
          clearTimeout(timer);
          resolve();
        });
    });
    snapshots.add(snapshot);
    void snapshot.then(() => snapshots.delete(snapshot));
    return Promise.resolve();
  };
  proto.onBeforeCall = function (this: ServerPage, progress: ServerPage, ...rest: unknown[]) {
    const { type, method } = progress.metadata ?? {};
    const pending = pendingSnapshots.get(this);
    if (!pending?.size || !SNAPSHOT_BARRIER_CALLS.has(`${type}.${method}`))
      return onBeforeCall.call(this, progress, ...rest);
    return Promise.all(pending).then(() => onBeforeCall.call(this, progress, ...rest));
  };
  snapshotsHooked.add(proto);
}
