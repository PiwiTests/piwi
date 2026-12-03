<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui';
import type { TraceInfo } from '~~/types/api';
import { traceViewPath, type TraceViewState } from '~/utils/trace-view-url';

/**
 * Open trace: the execution's trace view, with Playwright's own trace viewer one entry of its menu. Without an
 * execution, the viewer alone.
 */
const props = defineProps<{
  trace: TraceInfo;
  /** The execution the trace belongs to: its trace view opens. */
  testRunsCaseId?: number | null;
  icon?: string;
  /** What the trace view opens on: a details tab, an action. */
  at?: TraceViewState;
}>();

const { viewUrl, viewUnavailable, onView } = useTraceLinks(() => props.trace);
const { isDesktop, openWindow } = useDesktopWindow();

const traceViewTo = computed(() => (props.testRunsCaseId ? traceViewPath(props.testRunsCaseId, props.at) : null));

/** The desktop shell opens the viewer in a window of its own; a browser follows the entry's link to a new tab. */
const menuItems = computed<DropdownMenuItem[]>(() => [
  {
    label: "Open in Playwright's trace viewer",
    description: viewUnavailable.value ?? undefined,
    to: isDesktop ? undefined : (viewUrl.value ?? undefined),
    target: isDesktop ? undefined : '_blank',
    disabled: !!viewUnavailable.value,
    onSelect: () => {
      if (isDesktop && viewUrl.value) void openWindow(viewUrl.value);
    },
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
