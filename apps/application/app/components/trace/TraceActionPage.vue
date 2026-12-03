<script setup lang="ts">
import type { TraceModelAction } from '~~/types/api';
import type { SnapshotDocument, TraceSource } from '~/utils/trace-source';

const props = defineProps<{
  source: TraceSource;
  /** The selected action. */
  action: TraceModelAction | null;
  /** The moment of the action the page shows. */
  phase: 'before' | 'after';
  /** The page's viewport as the trace recorded it; the frame fills the stage when unknown. */
  viewport: { width: number; height: number } | null;
  /** The trace was recorded without snapshots. */
  noSnapshots?: boolean;
}>();

const emit = defineEmits<{ 'update:phase': [phase: 'before' | 'after'] }>();

const PHASES = [
  { value: 'before', label: 'Before' },
  { value: 'after', label: 'After' },
] as const;

const document = ref<SnapshotDocument | null>(null);
const loading = ref(false);
const failed = ref(false);

// The latest request wins: a slower answer for an action left since is dropped.
let asked = 0;
watch(
  () => [props.source, props.action?.id, props.phase] as const,
  async ([source, id, phase]) => {
    const ask = ++asked;
    document.value = null;
    failed.value = false;
    if (!id || props.noSnapshots) return;
    loading.value = true;
    try {
      const answer = await source.snapshotDocument(id, phase);
      if (ask === asked) document.value = answer;
    } catch {
      if (ask === asked) failed.value = true;
    } finally {
      if (ask === asked) loading.value = false;
    }
  },
  { immediate: true },
);

const frameTitle = computed(() => `The page ${props.phase} ${props.action?.title ?? 'the action'}`);
const empty = computed(() => {
  if (props.noSnapshots) return 'The trace was recorded without snapshots, so it holds no page.';
  if (failed.value) return 'The page could not be loaded.';
  return `The trace captured no page ${props.phase} this action.`;
});
</script>

<template>
  <div class="flex flex-col" data-shot="trace-action-page">
    <div class="flex flex-wrap items-center gap-2 border-b border-default px-3 py-2">
      <h2 class="text-sm font-semibold text-highlighted">Page</h2>
      <div
        role="group"
        aria-label="Moment"
        class="ml-auto inline-flex shrink-0 gap-0.5 rounded-md bg-elevated/60 p-0.5"
      >
        <button
          v-for="option in PHASES"
          :key="option.value"
          type="button"
          :aria-pressed="phase === option.value ? 'true' : 'false'"
          class="rounded px-2 py-0.5 text-xs whitespace-nowrap outline-none transition-colors focus-visible:outline-2 focus-visible:outline-primary"
          :class="phase === option.value ? SEGMENTED_SELECTED_CLASS : 'text-muted hover:text-default'"
          @click="emit('update:phase', option.value)"
        >
          {{ option.label }}
        </button>
      </div>
    </div>
    <div class="p-3">
      <DomSnapshotFrame
        v-if="document"
        :key="'url' in document ? document.url : document.html.length"
        :frame-src="'url' in document ? document.url : undefined"
        :src-doc="'html' in document ? document.html : undefined"
        :viewport="viewport"
        :title="frameTitle"
        stage-class="h-[28rem] lg:h-[32rem]"
      />
      <LoadingState v-else-if="loading" text="Loading the page…" />
      <EmptyState v-else :text="empty" />
    </div>
  </div>
</template>
