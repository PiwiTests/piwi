<script setup lang="ts">
/** The details' Call tab: the selected action's title, start and duration, error, assertion, arguments and result. */
import type { TraceActionResponse, TraceModelAction } from '~~/types/api';
import { formatFromFailure } from '~/utils/timeline-axis';

const props = defineProps<{
  /** The selected action. */
  action: TraceModelAction | null;
  /** Its details, once read. */
  details: TraceActionResponse | null;
  loading: boolean;
  failed: boolean;
  /** The moment its start reads from (epoch ms): the failure, else the trace's start. */
  anchor: number;
}>();

const duration = computed(() => {
  const a = props.action;
  return a && typeof a.end === 'number' ? Math.max(0, a.end - a.start) : null;
});

/** A parameter's value as text: a string as is, anything else as JSON. */
function shown(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const params = computed(() => Object.entries(props.details?.params ?? {}));
const returned = computed(() => Object.entries(props.details?.returned ?? {}));
const assertion = computed(() => props.details?.assertion ?? null);
</script>

<template>
  <div data-shot="trace-action-call">
    <EmptyState v-if="!action" text="Pick an action to see its call." />
    <div v-else class="space-y-4">
      <div class="space-y-1">
        <p class="font-mono text-sm break-words text-highlighted" data-testid="trace-call-title">{{ action.title }}</p>
        <p class="text-xs text-muted">
          {{ action.kind }} · started {{ formatFromFailure(action.start, anchor) }} ·
          <DurationValue :ms="duration" fallback="never ended" />
        </p>
      </div>

      <ErrorText v-if="action.error" :text="action.error" mode="block" />

      <dl v-if="assertion" class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <template v-if="assertion.matcher">
          <dt class="text-xs text-muted">Matcher</dt>
          <dd class="font-mono break-words">{{ assertion.negated ? 'not.' : '' }}{{ assertion.matcher }}</dd>
        </template>
        <template v-if="assertion.locator">
          <dt class="text-xs text-muted">Locator</dt>
          <dd><LocatorCode :locator="assertion.locator" plain class="font-mono break-words" /></dd>
        </template>
        <template v-if="assertion.expected !== undefined">
          <dt class="text-xs text-muted">Expected</dt>
          <dd class="font-mono break-words">{{ assertion.expected }}</dd>
        </template>
        <template v-if="assertion.received !== undefined">
          <dt class="text-xs text-muted">Received</dt>
          <dd class="font-mono break-words">{{ assertion.received }}</dd>
        </template>
      </dl>

      <dl v-if="params.length && !assertion" class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <template v-for="[key, value] in params" :key="key">
          <dt class="font-mono text-xs text-muted">{{ key }}</dt>
          <dd class="font-mono break-words">{{ shown(value) }}</dd>
        </template>
      </dl>

      <dl v-if="returned.length" class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        <dt class="col-span-2 text-sm font-semibold text-highlighted">Returned</dt>
        <template v-for="[key, value] in returned" :key="key">
          <dt class="font-mono text-xs text-muted">{{ key }}</dt>
          <dd class="font-mono break-words">{{ value }}</dd>
        </template>
      </dl>

      <LoadingState v-if="loading" text="Loading the call…" :padded="false" />
      <p v-else-if="failed" class="text-sm text-muted">The call's details could not be loaded.</p>
    </div>
  </div>
</template>
