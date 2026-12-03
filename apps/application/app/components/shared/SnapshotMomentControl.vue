<script setup lang="ts">
/**
 * **Before**, **Action** and **After**: the moment of a call whose page a view shows, for a running test's Inspect and
 * a stored trace's view alike. A moment the call has nothing of is off.
 */
import type { SnapshotPhase } from '@piwitests/core/live-inspect';
import { SNAPSHOT_PHASES } from '~/utils/live-inspect';
import { SEGMENTED_SELECTED_CLASS } from '~/utils';

defineProps<{
  /** The moment shown; none while no page shows. */
  modelValue: SnapshotPhase | null | undefined;
  /** The moments the call has a page of: every other one is off. */
  available: readonly SnapshotPhase[];
  /** What a moment's button says it shows, before its words (`The page`). */
  what?: string;
  /** Each button's test id is this prefix and its moment. */
  testIdPrefix?: string;
}>();

const emit = defineEmits<{ 'update:modelValue': [phase: SnapshotPhase] }>();
</script>

<template>
  <div
    role="group"
    aria-label="When the page was taken"
    class="inline-flex shrink-0 rounded-lg border border-default bg-elevated/40 p-0.5"
  >
    <button
      v-for="moment in SNAPSHOT_PHASES"
      :key="moment.key"
      type="button"
      class="rounded-md px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50"
      :class="modelValue === moment.key ? SEGMENTED_SELECTED_CLASS : 'text-muted hover:text-highlighted'"
      :aria-pressed="modelValue === moment.key"
      :disabled="!available.includes(moment.key)"
      :title="`${what ?? 'The page'} ${moment.words}`"
      :data-testid="testIdPrefix ? `${testIdPrefix}${moment.key}` : undefined"
      @click="emit('update:modelValue', moment.key)"
    >
      {{ moment.label }}
    </button>
  </div>
</template>
