<script setup lang="ts">
import {
  ancestorActionIds,
  defaultFoldedActionIds,
  failedActionIds,
  filterTraceActionRows,
  ownActionTimes,
  parentActionIds,
  stepActionId,
  stepFailure,
  unfoldedActionRows,
  type TraceActionRow,
} from '~/utils/trace-action-list';
import { formatFromFailure } from '~/utils/timeline-axis';

const props = defineProps<{
  /** Every action of the trace, as a tree in the order they ran. */
  rows: TraceActionRow[];
  /** The selected action's id. */
  selectedId: string | null;
  /** The moment the offsets read from (epoch ms): the failure, else the test's or the trace's start. */
  anchor: number;
}>();

const emit = defineEmits<{
  select: [id: string];
  /** The action whose row is under the pointer, or null once the pointer leaves the list. */
  hover: [id: string | null];
}>();

const query = useViewState('trace-actions-filter', () => '');
const filtering = computed(() => query.value.trim() !== '');
const filtered = computed(() => filterTraceActionRows(props.rows, query.value));

// ── Folding ──────────────────────────────────────────────────────────────────
// A row with rows under it folds them away. The hooks start folded unless something in them failed; a row the reader
// folded or unfolded keeps that, as the trace grows too. A filter shows every row it keeps, folded or not.
const parents = computed(() => parentActionIds(props.rows));
const foldedByDefault = computed(() => defaultFoldedActionIds(props.rows));
const foldChoices = useViewState<Record<string, boolean>>('trace-actions-folds', () => ({}));
function isFolded(id: string): boolean {
  return parents.value.has(id) && (foldChoices.value[id] ?? foldedByDefault.value.has(id));
}
const folded = computed(() => new Set([...parents.value].filter(isFolded)));
const shown = computed(() => (filtering.value ? filtered.value : unfoldedActionRows(filtered.value, folded.value)));
const shownIds = computed(() => shown.value.map((row) => row.action.id));
const ownTimes = computed(() => ownActionTimes(props.rows));
/** How many rows each row has under it. */
const childCounts = computed(() => {
  const counts = new Map<string, number>();
  props.rows.forEach((row, i) => {
    let j = i + 1;
    while (j < props.rows.length && props.rows[j]!.depth > row.depth) j++;
    if (j > i + 1) counts.set(row.action.id, j - i - 1);
  });
  return counts;
});

function setFolded(id: string, fold: boolean): void {
  foldChoices.value = { ...foldChoices.value, [id]: fold };
  // Folding away the selected action selects the row that folded it.
  if (fold && props.selectedId && ancestorActionIds(props.rows, props.selectedId).includes(id)) emit('select', id);
}
function toggle(id: string): void {
  setFolded(id, !isFolded(id));
}
/** Unfold the rows an action ran inside, so its row shows. */
function unfoldTo(id: string): void {
  const closed = ancestorActionIds(props.rows, id).filter(isFolded);
  if (!closed.length) return;
  foldChoices.value = { ...foldChoices.value, ...Object.fromEntries(closed.map((a) => [a, false])) };
}
// The selected action's row always shows, however it was selected: the address, the page, the axis, a failure.
watch(
  () => [props.selectedId, props.rows] as const,
  ([id]) => id && unfoldTo(id),
  { immediate: true },
);

const failed = computed(() => failedActionIds(filtered.value));
const failurePlace = computed(() => {
  const at = props.selectedId == null ? -1 : failed.value.indexOf(props.selectedId);
  return at < 0 ? null : at + 1;
});

const listRef = ref<HTMLElement | null>(null);
useViewScroll(() => listRef.value, 'trace-actions');

/** What the mark of an action that attached files says. */
function attachedText(count: number): string {
  return count === 1 ? 'Attached 1 file' : `Attached ${count} files`;
}

/** The rows under a row, in words: "action", "12 actions". */
function underText(id: string): string {
  const count = childCounts.value.get(id) ?? 0;
  return count === 1 ? 'action' : `${count} actions`;
}

/** What the time a folded row ran outside the rows under it says. */
function ownText(id: string, own: number): string {
  return `Ran ${formatDuration(own)} outside the ${underText(id)} under it`;
}

function optionId(id: string): string {
  return `trace-action-${id.replace(/[^\w-]/g, '_')}`;
}

/** Select an action and bring its row into view. */
function pick(id: string | null): void {
  if (id == null) return;
  unfoldTo(id);
  emit('select', id);
  void nextTick(() => {
    listRef.value?.querySelector(`#${CSS.escape(optionId(id))}`)?.scrollIntoView({ block: 'nearest' });
  });
}

function onKey(event: KeyboardEvent): void {
  const id = props.selectedId;
  // Right unfolds a folded row, else goes to the row under it; Left folds an open row, else goes to the row above it.
  if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && id && !filtering.value) {
    event.preventDefault();
    const open = parents.value.has(id) && !isFolded(id);
    if (event.key === 'ArrowRight') {
      if (parents.value.has(id) && !open) setFolded(id, false);
      else if (open) pick(stepActionId(shownIds.value, id, 1));
    } else if (open) setFolded(id, true);
    else pick(ancestorActionIds(props.rows, id)[0] ?? null);
    return;
  }
  const deltas: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity };
  const delta = deltas[event.key];
  if (delta === undefined) return;
  event.preventDefault();
  pick(stepActionId(shownIds.value, id, delta));
}

function stepFailed(delta: 1 | -1): void {
  pick(stepFailure(filtered.value, failed.value, props.selectedId, delta));
}

// The row under the pointer, read as the pointer moves: a row the list scrolls under a pointer at rest is not hovered.
let pointerAt = '';
let hoveredId: string | null = null;
function onPointerMove(event: MouseEvent): void {
  const at = `${event.clientX},${event.clientY}`;
  if (at === pointerAt) return;
  pointerAt = at;
  const row = event.target instanceof Element ? event.target.closest('[data-action-id]') : null;
  const id = row?.getAttribute('data-action-id') ?? null;
  if (id === hoveredId) return;
  hoveredId = id;
  emit('hover', id);
}
function onPointerLeave(): void {
  pointerAt = '';
  hoveredId = null;
  emit('hover', null);
}
// A new selection ends the preview, so the row still under the pointer previews again once the pointer moves.
watch(
  () => props.selectedId,
  () => (hoveredId = null),
);

defineExpose({ reveal: pick });
</script>

<template>
  <div class="flex min-h-0 flex-col" data-shot="trace-action-list">
    <div class="flex flex-wrap items-center gap-2 border-b border-default p-2">
      <UInput
        v-model="query"
        icon="i-lucide-search"
        size="sm"
        placeholder="Filter actions"
        aria-label="Filter actions"
        class="min-w-0 flex-1"
      />
      <div v-if="failed.length" class="flex shrink-0 items-center gap-1">
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-chevron-up"
          aria-label="Previous failed action"
          title="Previous failed action"
          @click="stepFailed(-1)"
        />
        <span class="text-xs text-muted tabular-nums" data-testid="trace-failure-place">
          {{ failurePlace ? `Failure ${failurePlace} of ${failed.length}` : `${failed.length} failed` }}
        </span>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-chevron-down"
          aria-label="Next failed action"
          title="Next failed action"
          @click="stepFailed(1)"
        />
      </div>
    </div>
    <p v-if="!shown.length" class="p-3 text-sm text-muted">No action matches “{{ query.trim() }}”.</p>
    <ul
      v-else
      ref="listRef"
      role="tree"
      tabindex="0"
      aria-label="Actions"
      :aria-activedescendant="selectedId && shownIds.includes(selectedId) ? optionId(selectedId) : undefined"
      class="min-h-0 flex-1 overflow-y-auto py-1 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
      @keydown="onKey"
      @mousemove="onPointerMove"
      @mouseleave="onPointerLeave"
    >
      <li
        v-for="row in shown"
        :id="optionId(row.action.id)"
        :key="row.action.id"
        role="treeitem"
        :aria-level="row.depth + 1"
        :aria-expanded="!filtering && parents.has(row.action.id) ? !folded.has(row.action.id) : undefined"
        :aria-selected="row.action.id === selectedId ? 'true' : 'false'"
        :data-action-id="row.action.id"
        :data-failed="row.action.error ? '' : undefined"
        :data-folded="!filtering && folded.has(row.action.id) ? '' : undefined"
        class="flex cursor-pointer items-center gap-1.5 py-1 pr-2 text-sm"
        :class="row.action.id === selectedId ? SELECTED_ROW_CLASS : 'hover:bg-elevated/50'"
        :style="{ paddingLeft: `${0.25 + Math.min(row.depth, 8) * 0.875}rem` }"
        @click="pick(row.action.id)"
      >
        <span
          v-if="!filtering && parents.has(row.action.id)"
          class="-my-1 inline-flex size-5 shrink-0 items-center justify-center rounded text-muted hover:bg-accented/60 hover:text-highlighted"
          :title="folded.has(row.action.id) ? `Unfold the ${underText(row.action.id)} under it` : 'Fold'"
          data-testid="trace-action-fold"
          @click.stop="toggle(row.action.id)"
        >
          <UIcon
            name="i-lucide-chevron-right"
            class="size-3.5 transition-transform"
            :class="folded.has(row.action.id) ? '' : 'rotate-90'"
            aria-hidden="true"
          />
        </span>
        <span v-else class="size-5 shrink-0" aria-hidden="true" />
        <span
          class="size-1.5 shrink-0 rounded-full"
          :class="row.action.error ? STATUS_PALETTE.failed.bg : 'bg-transparent'"
          :title="row.action.error ? 'Failed' : undefined"
        />
        <span class="min-w-0 flex-1 truncate text-highlighted" :title="row.action.title">{{ row.action.title }}</span>
        <span
          v-if="row.action.attachments?.length"
          class="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted tabular-nums"
          :title="attachedText(row.action.attachments.length)"
          data-testid="trace-action-attached"
        >
          <UIcon name="i-lucide-paperclip" class="size-3" aria-hidden="true" />
          <span aria-hidden="true">{{ row.action.attachments.length }}</span>
          <span class="sr-only">{{ attachedText(row.action.attachments.length) }}</span>
        </span>
        <span
          v-if="!filtering && folded.has(row.action.id) && ownTimes.has(row.action.id)"
          class="shrink-0 text-xs text-muted tabular-nums"
          :title="ownText(row.action.id, ownTimes.get(row.action.id)!)"
          data-testid="trace-action-own-time"
        >
          own <DurationValue :ms="ownTimes.get(row.action.id)!" no-title /> ·
        </span>
        <span class="shrink-0 text-xs text-muted tabular-nums" :title="formatFromFailure(row.action.start, anchor)">
          <DurationValue :ms="row.duration" fallback="open" no-title />
        </span>
      </li>
    </ul>
  </div>
</template>
