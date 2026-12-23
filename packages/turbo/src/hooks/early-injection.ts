// earlyInjection: Playwright's injected script and utility script are created while a tab's new document loads.

import { restoringStorage } from './context-reset';
import { IncompatibleError, sourceOf, type ServerPage } from './playwright';
import { state } from './state';

let injectedScriptHooked = false;

/** The selector registry each injected script created early was built with, until its first call. */
const earlyScripts = new WeakMap<object, string>();

/** The custom selector engines and test id attribute an injected script built in `context` now holds. */
function registryOf(context: ServerPage): string {
  const registry = context.frame._page.browserContext.selectors();
  return `${[...registry._engines.keys()].join(',')}\0${registry.testIdAttributeName()}`;
}

/**
 * Playwright builds the selector engines and test id attribute registered at that moment into an injected script, and
 * never updates it. An injected script created early whose registry changed before its first call is created again at
 * that call, as Playwright creates it.
 */
function hookInjectedScript(proto: ServerPage): void {
  const injectedScript = proto.injectedScript as (() => Promise<ServerPage>) | undefined;
  const source = sourceOf(injectedScript);
  if (
    typeof injectedScript !== 'function' ||
    !source.includes('selectorsRegistry._engines') ||
    !source.includes('selectorsRegistry.testIdAttributeName()') ||
    !source.includes('this._injectedScriptPromise')
  ) {
    throw new IncompatibleError("Playwright's injected script no longer reads the selector registry as it is created");
  }
  proto.injectedScript = function (this: ServerPage) {
    const built = earlyScripts.get(this);
    if (built !== undefined) {
      earlyScripts.delete(this);
      if (built !== registryOf(this)) {
        const stale = this._injectedScriptPromise as Promise<ServerPage> | undefined;
        this._injectedScriptPromise = undefined;
        stale?.then((handle) => handle.dispose()).catch(() => {});
      }
    }
    return injectedScript.call(this);
  };
  injectedScriptHooked = true;
}

/**
 * earlyInjection: the utility world of a tab's new document, where Playwright's actions and assertions run, gets its
 * injected script and utility script as soon as it exists, while the document loads, rather than at its first call.
 */
export function hookEarlyInjection(proto: ServerPage): void {
  const contextCreated = proto.contextCreated as ((world: string, context: ServerPage) => void) | undefined;
  if (typeof contextCreated !== 'function') throw new IncompatibleError("Playwright's frame has no contextCreated()");
  proto.contextCreated = function (this: ServerPage, world: string, context: ServerPage) {
    contextCreated.call(this, world, context);
    if (!state.earlyInjection || world !== 'utility' || restoringStorage || this.url() === 'about:blank') return;
    if (this !== this._page?.mainFrame?.()) return;
    if (typeof context?.injectedScript !== 'function' || typeof context._utilityScript !== 'function') {
      state.error ??= new IncompatibleError("Playwright's execution context has no injectedScript()/_utilityScript()");
      return;
    }
    try {
      if (!injectedScriptHooked) hookInjectedScript(Object.getPrototypeOf(context));
    } catch (error) {
      state.error ??= error as Error;
      return;
    }
    state.counters.earlyInjections++;
    // A document replaced before they are created rejects them: its context is gone with it.
    context
      .injectedScript()
      .then(() => context._utilityScript())
      .catch(() => {});
    earlyScripts.set(context, registryOf(context));
  };
}
