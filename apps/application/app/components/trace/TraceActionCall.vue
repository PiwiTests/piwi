<script setup lang="ts">
import type { TraceActionResponse, TraceModelAction } from '~~/types/api';
import type { TraceSource } from '~/utils/trace-source';
import { formatFromFailure } from '~/utils/timeline-axis';

const props = defineProps<{
  source: TraceSource;
  /** The selected action. */
  action: TraceModelAction | null;
  /** The moment its start reads from (epoch ms): the failure, else the trace's start. */
  anchor: number;
}>();

const details = ref<TraceActionResponse | null>(null);
const loading = ref(false);
const failed = ref(false);
// Each action's details are read once per source; the latest selection wins.
const read = new Map<string, TraceActionResponse>();
let asked = 0;
watch(
  () => [props.source, props.action?.id] as const,
  async ([source, id], before) => {
    if (before && before[0] !== source) read.clear();
    const ask = ++asked;
    failed.value = false;
    details.value = id ? (read.get(id) ?? null) : null;
    loading.value = !!id && !details.value;
    if (!id || details.value) return;
    try {
      const answer = await source.action(id);
      read.set(id, answer);
      if (ask === asked) details.value = answer;
    } catch {
      if (ask === asked) failed.value = true;
    } finally {
      if (ask === asked) loading.value = false;
    }
  },
  { immediate: true },
);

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

const params = computed(() => Object.entries(details.value?.params ?? {}));
const returned = computed(() => Object.entries(details.value?.returned ?? {}));
const assertion = computed(() => details.value?.assertion ?? null);
const log = computed(() => details.value?.log ?? []);
</script>

<template>
  <div data-shot="trace-action-call">
    <div class="border-b border-default px-3 py-2">
      <h2 class="text-sm font-semibold text-highlighted">Call</h2>
    </div>
    <EmptyState v-if="!action" text="Pick an action to see its call." />
    <div v-else class="space-y-4 p-3">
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

      <div v-if="log.length" class="space-y-1">
        <h3 class="text-sm font-semibold text-highlighted">Log</h3>
        <ol class="space-y-0.5 font-mono text-xs break-words text-muted" data-testid="trace-call-log">
          <li v-for="(line, i) in log" :key="i">{{ line }}</li>
        </ol>
      </div>

      <LoadingState v-if="loading" text="Loading the call…" :padded="false" />
      <p v-else-if="failed" class="text-sm text-muted">The call's details could not be loaded.</p>
    </div>
  </div>
</template>
