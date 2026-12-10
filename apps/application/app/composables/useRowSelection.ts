/**
 * A list's row selection for its bulk actions: the selected ids, a toggle per
 * row and one for every row the list shows, and the selection pruned to the
 * rows still shown whenever they change (a filter, a refresh after a bulk
 * action). The selection is a plain `ref`: it is not kept when the page is left.
 */
export function useRowSelection<T, K extends string | number>(rows: () => readonly T[], keyOf: (row: T) => K) {
  const selectedIds = ref(new Set<K>()) as Ref<Set<K>>;

  const shownIds = computed(() => rows().map(keyOf));
  const selectedCount = computed(() => selectedIds.value.size);
  const allSelected = computed(
    () => shownIds.value.length > 0 && shownIds.value.every((id) => selectedIds.value.has(id)),
  );
  const someSelected = computed(() => selectedIds.value.size > 0 && !allSelected.value);
  const selectedRows = computed(() => rows().filter((row) => selectedIds.value.has(keyOf(row))));

  function isSelected(id: K): boolean {
    return selectedIds.value.has(id);
  }
  function toggle(id: K) {
    const next = new Set(selectedIds.value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedIds.value = next;
  }
  function toggleAll() {
    selectedIds.value = allSelected.value ? new Set() : new Set(shownIds.value);
  }
  function clear() {
    selectedIds.value = new Set();
  }

  watch(shownIds, (ids) => {
    const shown = new Set(ids);
    const kept = new Set([...selectedIds.value].filter((id) => shown.has(id)));
    if (kept.size !== selectedIds.value.size) selectedIds.value = kept;
  });

  return { selectedIds, selectedCount, selectedRows, allSelected, someSelected, isSelected, toggle, toggleAll, clear };
}
