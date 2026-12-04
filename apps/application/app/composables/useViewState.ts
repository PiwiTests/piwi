import { toValue, type MaybeRefOrGetter, type Ref } from 'vue';

/** How many pages keep their view state; the page shown least recently beyond them starts afresh. */
const KEPT_PAGES = 50;

/**
 * View state of a page — a search, the filters, a sort, the open groups of a
 * list — kept for the browser tab's session under the page's path, so leaving
 * the page and coming back (Back, a breadcrumb, a link) shows the page as the
 * user left it. `key` names the state within the page; two lists on one page
 * take two keys.
 *
 * The state lives in `useState`, so a reload starts again from `init`, on the
 * server and in the browser alike, and the first render never mismatches.
 * Store plain values (strings, numbers, arrays, objects): a `Set` or `Map` is
 * an array here and a computed around it.
 */
export function useViewState<T>(key: string, init: () => T): Ref<T> {
  const route = useRoute();
  keepPage(route.path);
  return useState<T>(`view:${route.path}:${key}`, init);
}

/**
 * Lets go of the view state the page `path` keeps, for a page whose content changed underneath it (another trace file
 * opened, a lane's next test): its lists open again as they first do. Called once the views reading it are gone.
 */
export function clearViewState(path: string): void {
  clearNuxtState((stateKey) => stateKey.startsWith(`view:${path}:`), { reset: false });
}

/** Marks `path` as the page shown last, and clears the view state of the pages past `KEPT_PAGES`. */
function keepPage(path: string) {
  const pages = useState<string[]>('view-pages', () => []);
  if (pages.value.at(-1) === path) return;
  const next = [...pages.value.filter((page) => page !== path), path];
  const dropped = next.splice(0, Math.max(0, next.length - KEPT_PAGES));
  pages.value = next;
  if (dropped.length > 0)
    clearNuxtState((stateKey) => dropped.some((page) => stateKey.startsWith(`view:${page}:`)), { reset: false });
}

/** How long a restore keeps the position while the page's content arrives. */
const RESTORE_WINDOW_MS = 3000;
/** Input that hands the scroll back to the user during a restore. */
const USER_INPUT_EVENTS = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

/**
 * How far the element `target` returns is scrolled, kept as view state of the
 * page (see `useViewState`) and scrolled back to when the page is shown again.
 * `key` separates the positions of views sharing one scrolling element, such as
 * the tabs of a page: a tab switch records the position of the tab it leaves,
 * and the position of the active tab is restored when the page mounts, or when
 * `target` returns another element (a list rendered on one tab only). Only a
 * `target` that reads a ref (a template ref) is followed that way: a
 * `document.querySelector` lookup is read once, at mount.
 *
 * Content can still be arriving then (a list fetched in the browser, a lazy
 * card), so the position is applied again each time the content changes, with
 * the browser's scroll anchoring off, until the user scrolls, clicks or types,
 * the page scrolls the element itself, or `RESTORE_WINDOW_MS` has passed.
 */
export function useViewScroll(target: () => HTMLElement | null | undefined, key: MaybeRefOrGetter<string> = 'page') {
  const positions = useViewState<Record<string, number>>('scroll', () => ({}));
  if (import.meta.server) return;

  let el: HTMLElement | null = null;
  let restoring = false;
  let stopRestore = () => {};

  function record(viewKey: string) {
    if (el && !restoring) positions.value[viewKey] = el.scrollTop;
  }

  function restore(element: HTMLElement, top: number) {
    restoring = true;
    // This restore's own state: a later restore of another element never runs this one's steps.
    let active = true;
    const anchoring = element.style.overflowAnchor;
    element.style.overflowAnchor = 'none';
    // Where the restore last left the element; -1 before the first apply.
    let applied = -1;
    // The page scrolled the element itself (a guided tour, a jump to a row):
    // it is away from where the restore left it, and not merely clamped by
    // content that got shorter.
    const movedByPage = () => {
      const now = element.scrollTop;
      const clamped = now < applied && now >= element.scrollHeight - element.clientHeight - 1;
      return applied >= 0 && Math.abs(now - applied) > 1 && !clamped;
    };
    const apply = () => {
      if (!active) return;
      if (movedByPage()) return stop();
      element.scrollTop = top;
      applied = element.scrollTop;
    };
    const observer = new MutationObserver(() => requestAnimationFrame(apply));
    const timer = setTimeout(() => stop(), RESTORE_WINDOW_MS);
    const stop = () => {
      if (!active) return;
      active = false;
      if (stopRestore === stop) {
        restoring = false;
        stopRestore = () => {};
      }
      element.style.overflowAnchor = anchoring;
      observer.disconnect();
      clearTimeout(timer);
      for (const type of USER_INPUT_EVENTS) window.removeEventListener(type, stop, { capture: true });
    };
    stopRestore = stop;
    observer.observe(element, { childList: true, subtree: true, attributes: true });
    for (const type of USER_INPUT_EVENTS) window.addEventListener(type, stop, { capture: true, passive: true });
    apply();
  }

  // Runs before the new view renders, while the element still shows the one being left.
  watch(
    () => toValue(key),
    (_, previous) => {
      stopRestore();
      record(previous);
    },
    { flush: 'pre' },
  );

  const onScroll = () => record(toValue(key));

  // Follows the element: one that renders after the page mounts (a list shown on one tab) or renders again gets the
  // position of the current view, and its own scrolling records it.
  function attach(next: HTMLElement | null) {
    if (next === el) return;
    stopRestore();
    el?.removeEventListener('scroll', onScroll);
    el = next;
    if (!el) return;
    el.addEventListener('scroll', onScroll, { passive: true });
    const top = positions.value[toValue(key)] ?? 0;
    if (top > 0) restore(el, top);
  }

  onMounted(() => attach(target() ?? null));
  watch(() => target() ?? null, attach, { flush: 'post' });

  onBeforeUnmount(() => {
    record(toValue(key));
    stopRestore();
    el?.removeEventListener('scroll', onScroll);
    el = null;
  });
}

/** The scrolling body of the `UDashboardPanel` whose `id` is `panelId`. */
export function dashboardPanelBody(panelId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`#dashboard-panel-${panelId} > [data-slot="body"]`);
}
