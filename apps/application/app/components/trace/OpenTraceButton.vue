<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { TraceInfo } from '~~/types/api';

/**
 * Open trace: the execution's trace view, with Playwright's own trace viewer one entry of its menu. Without an
 * execution, the viewer alone.
 */
const props = defineProps<{
  trace: TraceInfo;
  /** The execution the trace belongs to: its trace view opens. */
  testRunsCaseId?: number | null;
  icon?: string;
}>();

const { viewUrl, viewUnavailable, onView } = useTraceLinks(() => props.trace);

const traceViewTo = computed(() => (props.testRunsCaseId ? `/test-run-cases/${props.testRunsCaseId}/trace` : null));

const menuItems = computed<DropdownMenuItem[]>(() => [
  {
    label: "Open in Playwright's trace viewer",
    to: viewUrl.value ?? undefined,
    target: '_blank',
    disabled: !!viewUnavailable.value,
    onSelect: (event: Event) => onView(event as MouseEvent),
  },
]);
</script>

<template>
  <UFieldGroup v-if="traceViewTo" size="xs">
    <UButton
      :to="traceViewTo"
      :icon="icon"
      color="neutral"
      variant="outline"
      label="Open trace"
      title="Open this execution's trace: every action, the page at each one and what each call did"
    />
    <UDropdownMenu :items="menuItems" :content="{ align: 'end' }">
      <UButton
        color="neutral"
        variant="outline"
        icon="i-lucide-chevron-down"
        square
        aria-label="More ways to open the trace"
        title="More ways to open the trace"
      />
    </UDropdownMenu>
  </UFieldGroup>
  <UButton
    v-else
    :to="viewUrl ?? undefined"
    target="_blank"
    :icon="icon"
    size="xs"
    color="neutral"
    variant="outline"
    label="Open trace"
    :title="viewUnavailable ?? 'Open this trace in Playwright\'s trace viewer'"
    :disabled="!!viewUnavailable"
    @click="onView"
  />
</template>
