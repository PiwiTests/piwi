import type { Ref } from 'vue';

/**
 * The keyboard of an ARIA tab strip whose tabs share one panel: the strip is one Tab stop (`tabindex` 0 on the
 * selected tab, -1 on the others), and ArrowLeft, ArrowRight, Home and End select another tab and focus it. Bind
 * `tabId(value)` and `aria-controls="panelId"` on each tab, `onKeydown` on the `tablist`, and `panelId` with
 * `aria-labelledby="tabId(selected)"` on the `tabpanel`.
 */
export function useTabStripKeys<T extends string>(values: () => readonly T[], selected: Ref<T>) {
  const uid = useId();
  const tabId = (value: T) => `${uid}-tab-${value}`;
  const panelId = `${uid}-panel`;

  function onKeydown(event: KeyboardEvent): void {
    const list = values();
    const at = list.indexOf(selected.value);
    const to =
      event.key === 'ArrowRight'
        ? (at + 1) % list.length
        : event.key === 'ArrowLeft'
          ? (at - 1 + list.length) % list.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? list.length - 1
              : -1;
    if (to < 0 || !list.length) return;
    event.preventDefault();
    selected.value = list[to]!;
    void nextTick(() => document.getElementById(tabId(list[to]!))?.focus());
  }

  return { tabId, panelId, onKeydown };
}
