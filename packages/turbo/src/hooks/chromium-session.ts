// Chromium's CDP session class: fastScreenshots, and fastStackTraces' part of each command.

import { hookPointerReset } from './context-reset';
import { IncompatibleError, sourceOf, type ServerPage } from './playwright';
import { baselinesBeingWritten } from './screenshots';
import { state } from './state';

export function hookChromiumSession(page: ServerPage): void {
  const delegate = page.delegate;
  const session = delegate?._mainFrameSession?._client;
  if (!session) throw new IncompatibleError("Chromium's page has no main frame CDP session");
  if (!sourceOf(delegate.takeScreenshot).includes('"Page.captureScreenshot"')) {
    throw new IncompatibleError("Chromium's screenshot no longer calls Page.captureScreenshot");
  }
  const proto = Object.getPrototypeOf(session);
  const original = proto.send as ((method: string, params?: Record<string, unknown>) => Promise<unknown>) | undefined;
  if (typeof original !== 'function') throw new IncompatibleError("Chromium's CDP session has no send()");
  // fastStackTraces: with each command, Playwright prepares the error of its failure, whose stack only a failed
  // command reports. The command is written and the error made before send() returns.
  const source = sourceOf(original);
  if (!source.includes('new ProtocolError("error"') || source.includes('await '))
    throw new IncompatibleError("Chromium's CDP session no longer prepares a command's error as it sends it");
  proto.send = function send(this: ServerPage, method: string, params?: Record<string, unknown>) {
    if (
      state.fastScreenshots &&
      !baselinesBeingWritten &&
      method === 'Page.captureScreenshot' &&
      params?.format === 'png'
    ) {
      state.counters.optimizedScreenshots++;
      params = { ...params, optimizeForSpeed: true };
    }
    if (!state.lightCommands) return original.call(this, method, params);
    state.counters.lightCommands++;
    const limit = Error.stackTraceLimit;
    // One frame: Playwright sets a failed command's message into a stack that holds a frame.
    Error.stackTraceLimit = 1;
    try {
      return original.call(this, method, params);
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
  hookPointerReset(delegate);
}
