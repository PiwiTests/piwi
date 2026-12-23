// fastActions: an action's lookup returns its element, and is read by a command sent behind it.

import { IncompatibleError, sourceOf, type ServerPage } from './playwright';
import { state } from './state';

/** Whether the lookup handle's hook is in, or why it did not fit: the reason fastActions' actions end with. */
export const lookupHook = { installed: false, failure: undefined as Error | undefined };

/** What an action's lookup found, beside its element. */
type Found = { log: string; success: boolean; box?: unknown };

/** The lookups in flight, by token: the reads sent behind each, one for each frame the lookup ran in. */
const lookupReads = new Map<
  number,
  Array<{ injected: ServerPage; read: Promise<{ found?: Found; error?: unknown }> }>
>();
let lastLookup = 0;

/** The result of the page function of an action's lookup, as Playwright writes it. */
const LOOKUP_RESULT = /success: !!\w+, element: \w+, box:/;

/** In the page: what the lookup of `token` kept there, taken out. */
const takeFound = (injected: { __piwiTurboFound?: Map<number, Found> }, token: number): Found | undefined => {
  const found = injected.__piwiTurboFound?.get(token);
  injected.__piwiTurboFound?.delete(token);
  return found;
};

/**
 * In the page: Playwright's own lookup function, whose element is the result, and whose log and box stay in the page
 * under the lookup's token.
 */
const lookupInPage = (text: string) =>
  `(scope, wrapped) => { const found = (${text})(scope, wrapped.arg); ` +
  '(scope.injected.__piwiTurboFound ??= new Map()).set(wrapped.piwiTurboLookup, ' +
  '{ log: found.log, success: found.success, box: found.box }); return found.element; }';

/**
 * fastActions: an action looks its element up, then reads the lookup's result in two more calls: its log and box,
 * then its element. The lookup returns the element itself, and what Playwright logs about it is read by a command
 * sent right behind the lookup, so both answers arrive together.
 */
export function hookLookup(frame: ServerPage, retryIfNotConnected: unknown): void {
  const proto = frame.selectors ? Object.getPrototypeOf(frame.selectors) : undefined;
  const callOnSelectorHandle = proto?.callOnSelectorHandle as
    | ((target: unknown, pageFunction: unknown, arg: unknown) => Promise<ServerPage>)
    | undefined;
  if (typeof callOnSelectorHandle !== 'function' || typeof proto._callOnSelectorInternal !== 'function')
    throw new IncompatibleError("Playwright's frame selectors have no callOnSelectorHandle/_callOnSelectorInternal");
  const internal = sourceOf(proto._callOnSelectorInternal);
  const reader = sourceOf(retryIfNotConnected);
  if (
    !internal.includes('functionText: String(pageFunction), arg') ||
    !internal.includes('injected.eval("(" + params.functionText + ")")') ||
    !internal.includes('func({ injected, elements') ||
    !internal.includes('}, params.arg)')
  )
    throw new IncompatibleError("Playwright's selector calls no longer pass their function and argument to the page");
  if (
    !LOOKUP_RESULT.test(String(retryIfNotConnected)) ||
    !reader.includes('.evaluate((r) => ({ log: r.log, success: r.success, box: r.box }))') ||
    !reader.includes('.evaluateHandle((r) => r.element)')
  )
    throw new IncompatibleError("Playwright's actions no longer read their lookup's log, box and element in two calls");
  proto.callOnSelectorHandle = async function (this: ServerPage, target: unknown, pageFunction: unknown, arg: unknown) {
    const text = state.fastActions ? String(pageFunction) : '';
    if (!LOOKUP_RESULT.test(text)) return callOnSelectorHandle.call(this, target, pageFunction, arg);
    // The handle class is reached from the result of the first lookup.
    if (!lookupHook.installed) {
      const resolved = await callOnSelectorHandle.call(this, target, pageFunction, arg);
      if (resolved?.result) {
        if (!lookupHook.failure) {
          try {
            hookLookupHandle(resolved.result);
          } catch (error) {
            lookupHook.failure = error as Error;
            state.error ??= lookupHook.failure;
          }
        }
        if (lookupHook.failure) {
          resolved.result.dispose();
          throw lookupHook.failure;
        }
      }
      return resolved;
    }
    const token = ++lastLookup;
    const reads: NonNullable<ReturnType<typeof lookupReads.get>> = [];
    lookupReads.set(token, reads);
    try {
      const inPage = { toString: () => lookupInPage(text) };
      const resolved = await callOnSelectorHandle.call(this, target, inPage, { piwiTurboLookup: token, arg });
      if (!resolved) return resolved;
      const element = resolved.result;
      let taken = false;
      try {
        // A lookup through several frames is read in the frame that answered: another may never answer.
        const answered = reads.filter(({ injected }) => injected._context?.frame === resolved.frame);
        const found = await foundBy(answered.length ? answered : reads, token);
        state.counters.fastLookups++;
        // What Playwright reads from the lookup's result: its log and box, then its element.
        const result = {
          evaluate: async () => found,
          evaluateHandle: async () => {
            taken = true;
            return element;
          },
          dispose: () => {
            if (!taken) element.dispose();
          },
        };
        return { ...resolved, result };
      } catch (error) {
        element.dispose();
        if (error instanceof IncompatibleError) state.error ??= error;
        throw error;
      }
    } finally {
      lookupReads.delete(token);
    }
  };
}

/** What the lookup of `token` found, from the reads sent behind it. */
async function foundBy(reads: NonNullable<ReturnType<typeof lookupReads.get>>, token: number): Promise<Found> {
  let failure: unknown;
  for (const { read } of reads) {
    const { found, error } = await read;
    if (found) return found;
    failure ??= error;
  }
  if (failure) throw failure;
  // A read that ran before its lookup found nothing: it is sent again.
  state.counters.repeatedLookupReads++;
  for (const { injected } of reads) {
    const found = (await injected.evaluate(takeFound, token)) as Found | undefined;
    if (found) return found;
  }
  throw new IncompatibleError("Playwright's action lookup kept nothing in the page for fastActions to read");
}

/** The handle classes whose evaluateHandle sends the read of a lookup. */
const lookupHandles = new WeakSet<object>();

/** Sends the read of what a lookup found right behind the lookup, on the injected script's handle. */
function hookLookupHandle(handle: ServerPage): void {
  const proto = Object.getPrototypeOf(handle);
  // Lookups that overlap before the class is hooked each reach here with it.
  if (lookupHandles.has(proto)) {
    lookupHook.installed = true;
    return;
  }
  const evaluateHandle = proto?.evaluateHandle as
    | ((pageFunction: unknown, arg: unknown) => Promise<unknown>)
    | undefined;
  if (
    typeof evaluateHandle !== 'function' ||
    typeof proto.evaluate !== 'function' ||
    typeof proto.dispose !== 'function'
  )
    throw new IncompatibleError("Playwright's handles have no evaluate/evaluateHandle/dispose");
  proto.evaluateHandle = function (this: ServerPage, pageFunction: unknown, arg: unknown) {
    const result = evaluateHandle.call(this, pageFunction, arg);
    const token = (arg as { arg?: { piwiTurboLookup?: number } } | undefined)?.arg?.piwiTurboLookup;
    const reads = token === undefined ? undefined : lookupReads.get(token);
    if (reads) {
      const read = (this.evaluate(takeFound, token) as Promise<Found | undefined>).then(
        (found) => ({ found }),
        (error: unknown) => ({ error }),
      );
      reads.push({ injected: this, read });
    }
    return result;
  };
  lookupHandles.add(proto);
  lookupHook.installed = true;
}
