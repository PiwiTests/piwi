import type { Ref } from 'vue';
import { tabStripTarget } from '~/utils/tab-strip';

/**
 * The keyboard of an ARIA tab strip whose tabs share one panel: the strip is one Tab stop (`tabindex` 0 on the
 * selected tab, -1 on the others), and ArrowLeft, ArrowRight, Home and End select another tab and focus it. Bind
 * `tabId(value)` and `aria-controls="panelId"` on each tab, `onKeydown` on the `tablist`, and `panelId` with
 * `aria-labelledby="tabId(selected)"` on the `tabpanel`. Keys held with Alt, Ctrl or Meta are left to the browser.
 */
export function useTabStripKeys<T extends string>(values: () => readonly T[], selected: Ref<T>) {
  const uid = useId();
  const tabId = (value: T) => `${uid}-tab-${value}`;
  const panelId = `${uid}-panel`;

  function onKeydown(event: KeyboardEvent): void {
    const list = values();
    const to = tabStripTarget(event, list.indexOf(selected.value), list.length);
    if (to < 0) return;
    event.preventDefault();
    selected.value = list[to]!;
    void nextTick(() => document.getElementById(tabId(list[to]!))?.focus());
  }

  return { tabId, panelId, onKeydown };
}
