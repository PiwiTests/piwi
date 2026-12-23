// The frame class of Playwright's server: the hooks of its assertions, documents and actions.

import { hookEarlyInjection } from './early-injection';
import { elementHook, hookElementHandle } from './element-handle';
import { hookFailFast } from './fail-fast';
import { hookLookup } from './lookup';
import { IncompatibleError, type Progress, type RetryAction, type ServerPage } from './playwright';
import { hookRetries } from './retries';
import { hookContextRaces } from './stack-traces';
import { state } from './state';

export function hookFrame(frame: ServerPage): void {
  const proto = Object.getPrototypeOf(frame);
  hookRetries(proto);
  hookFailFast(frame, proto);
  hookEarlyInjection(proto);
  hookContextRaces(proto);
  const retryIfNotConnected = proto._retryWithProgressIfNotConnected as
    | ((progress: Progress, target: unknown, options: unknown, action: RetryAction) => Promise<unknown>)
    | undefined;
  if (typeof retryIfNotConnected !== 'function') {
    throw new IncompatibleError("Playwright's frame has no _retryWithProgressIfNotConnected");
  }
  hookLookup(frame, retryIfNotConnected);
  // The element handle class is reached from the first action's handle.
  proto._retryWithProgressIfNotConnected = function (
    this: ServerPage,
    progress: Progress,
    target: unknown,
    options: unknown,
    action: RetryAction,
  ) {
    return retryIfNotConnected.call(
      this,
      progress,
      target,
      options,
      (inner: unknown, handle: unknown, ...rest: unknown[]) => {
        if (!elementHook.installed) {
          if (!elementHook.failure) {
            try {
              hookElementHandle(handle);
            } catch (error) {
              elementHook.failure = error as Error;
              state.error ??= elementHook.failure;
            }
          }
          if (elementHook.failure && (state.skipStabilityWait || state.fastActions)) throw elementHook.failure;
        }
        return action(inner, handle, ...rest);
      },
    );
  };
}
