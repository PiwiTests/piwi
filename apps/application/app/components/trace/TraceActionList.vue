<script setup lang="ts">
import {
  failedActionIds,
  filterTraceActionRows,
  stepActionId,
  stepFailure,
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
const shown = computed(() => filterTraceActionRows(props.rows, query.value));
const shownIds = computed(() => shown.value.map((row) => row.action.id));
const failed = computed(() => failedActionIds(shown.value));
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

function optionId(id: string): string {
  return `trace-action-${id.replace(/[^\w-]/g, '_')}`;
}

/** Select an action and bring its row into view. */
function pick(id: string | null): void {
  if (id == null) return;
  emit('select', id);
  void nextTick(() => {
    listRef.value?.querySelector(`#${CSS.escape(optionId(id))}`)?.scrollIntoView({ block: 'nearest' });
  });
}

function onKey(event: KeyboardEvent): void {
  const deltas: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity };
  const delta = deltas[event.key];
  if (delta === undefined) return;
  event.preventDefault();
  pick(stepActionId(shownIds.value, props.selectedId, delta));
}

function stepFailed(delta: 1 | -1): void {
  pick(stepFailure(shown.value, failed.value, props.selectedId, delta));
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
    <div class="flex flex-wrap items-center gap-2 border-b border-default p-3">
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
    <p v-if="!shown.length" class="p-4 text-sm text-muted">No action matches “{{ query.trim() }}”.</p>
    <ul
      v-else
      ref="listRef"
      role="listbox"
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
        role="option"
        :aria-selected="row.action.id === selectedId ? 'true' : 'false'"
        :data-action-id="row.action.id"
        :data-failed="row.action.error ? '' : undefined"
        class="flex cursor-pointer items-center gap-2 py-1 pr-3 text-sm"
        :class="row.action.id === selectedId ? SELECTED_ROW_CLASS : 'hover:bg-elevated/50'"
        :style="{ paddingLeft: `${0.75 + Math.min(row.depth, 8) * 0.875}rem` }"
        @click="pick(row.action.id)"
      >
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
        <span class="shrink-0 text-xs text-muted tabular-nums" :title="formatFromFailure(row.action.start, anchor)">
          <DurationValue :ms="row.duration" fallback="open" no-title />
        </span>
      </li>
    </ul>
  </div>
</template>
