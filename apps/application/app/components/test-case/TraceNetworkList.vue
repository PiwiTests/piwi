<script setup lang="ts">
/**
 * The "Full trace" network view: every request the page made (all resource
 * types) on a shared relative waterfall, with the failing action's window
 * shaded so the requests in flight at the moment of failure stand out; a host
 * that passes `windows` (the trace view: the selected action, the range shown)
 * shades and filters by those instead.
 * A request's duration and bar take the one warning tone only when the
 * duration stands out in the test (`durationStandout`, by its share: the
 * trace's requests have no usual duration), a failed request's bar keeps the
 * failed outcome color. Clicking a row opens the detail drawer (headers,
 * timings, body preview).
 */
import type { TraceNetworkEntry, TraceNetworkResponse } from '~~/types/api';
import { durationStandout, standoutReasonText, type DurationStandout } from '#shared/duration-standout';
import { requestIn, TRACE_LIST_FILTERS, type NetworkWindow } from '~/utils/trace-details';

const props = defineProps<{
  data: TraceNetworkResponse;
  runId: number | null;
  testRunsCaseId: number;
  /** The test's duration, in ms — a request's duration stands out against it. */
  testDurationMs?: number | null;
  /**
   * Spans to narrow the list to, on its clock (ms after its first request), offered in this order; the first is
   * shaded. Without them, the failing action's window is.
   */
  windows?: readonly NetworkWindow[] | null;
  /** How many requests the trace's list kept, when `data` holds only some of them (one page's). */
  kept?: number | null;
}>();

/** `all`, `failed`, `duringFailure` without windows, or a window's key. */
const filter = useViewState<string>(TRACE_LIST_FILTERS[2], () => 'all');

const requests = computed(() => props.data.requests ?? []);
const windows = computed(() => props.windows ?? null);
const totals = computed(() => ({
  total: requests.value.length,
  failed: requests.value.filter((r) => r.failed).length,
  duringFailure: requests.value.filter((r) => r.duringFailure).length,
}));

const filterItems = computed(() => {
  const items = [
    { label: `All (${totals.value.total})`, value: 'all' },
    { label: `Failed (${totals.value.failed})`, value: 'failed', disabled: totals.value.failed === 0 },
  ];
  if (!windows.value) {
    const n = totals.value.duringFailure;
    return [...items, { label: `During failure (${n})`, value: 'duringFailure', disabled: n === 0 }];
  }
  return [
    ...items,
    ...windows.value.map((w) => {
      const n = requests.value.filter((r) => requestIn(r, w)).length;
      return { label: `${w.label} (${n})`, value: w.key, disabled: n === 0 && filter.value !== w.key };
    }),
  ];
});

// A window the host no longer offers (the range shown, once the axis is reset) gives the whole list back.
watch(
  windows,
  (list) => {
    if (list && !['all', 'failed'].includes(filter.value) && !list.some((w) => w.key === filter.value)) {
      filter.value = 'all';
    }
  },
  { immediate: true },
);

const visible = computed(() => {
  if (filter.value === 'failed') return requests.value.filter((r) => r.failed);
  if (filter.value === 'duringFailure') return requests.value.filter((r) => r.duringFailure);
  const shown = windows.value?.find((w) => w.key === filter.value);
  return shown ? requests.value.filter((r) => requestIn(r, shown)) : requests.value;
});
const emptyText = computed(() =>
  filter.value === 'failed'
    ? 'No request failed.'
    : (windows.value?.find((w) => w.key === filter.value)?.empty ?? 'No request matches.'),
);

/** Display the path portion of a request URL; full URL stays available on hover. */
function toPath(url: string): string {
  try {
    return new URL(url).pathname || url;
  } catch {
    return url;
  }
}

const timeline = computed(() => Math.max(1, props.data.timelineDuration ?? 1));

function barStyle(entry: TraceNetworkEntry): Record<string, string> {
  const left = Math.max(0, Math.min(100, (entry.start / timeline.value) * 100));
  const width = Math.min(100 - left, Math.max(1.5, (entry.duration / timeline.value) * 100));
  return { left: `${left}%`, width: `${width}%` };
}

/**
 * The shaded span: the host's first window, else the failing action's, behind every bar, cut to the waterfall; none
 * for a span that holds no moment of it.
 */
const shaded = computed(() => (windows.value ? (windows.value[0] ?? null) : (props.data.failingWindow ?? null)));
const windowStyle = computed<Record<string, string> | null>(() => {
  const w = shaded.value;
  if (!w) return null;
  const start = Math.max(0, w.start);
  const end = Math.min(timeline.value, w.end);
  if (end <= start) return null;
  const left = (start / timeline.value) * 100;
  const width = Math.max(0.5, Math.min(100 - left, ((end - start) / timeline.value) * 100));
  return { left: `${left}%`, width: `${width}%` };
});

function standoutOf(entry: TraceNetworkEntry): DurationStandout | null {
  return durationStandout({ ms: entry.duration, testMs: props.testDurationMs });
}
function standoutTitle(entry: TraceNetworkEntry): string | undefined {
  const standout = standoutOf(entry);
  return standout ? `${formatDuration(entry.duration)}, ${standoutReasonText(standout, formatDuration)}` : undefined;
}

function barColor(entry: TraceNetworkEntry): string {
  if (standoutOf(entry)) return STANDOUT_BAR_CLASS;
  if (entry.failed) return STATUS_PALETTE.failed.bg;
  return DURATION_BAR_CLASS;
}

function rowAccent(entry: TraceNetworkEntry): string {
  if (entry.failed) return 'border-l-2 border-l-status-failed';
  if (windows.value) {
    const first = windows.value[0];
    return first && requestIn(entry, first) ? 'border-l-2 border-l-inverted/40' : 'border-l-2 border-l-transparent';
  }
  if (entry.duringFailure) return 'border-l-2 border-l-amber-400 dark:border-l-amber-600';
  return 'border-l-2 border-l-transparent';
}

const selected = ref<TraceNetworkEntry | null>(null);
const drawerOpen = ref(false);
function openDrawer(entry: TraceNetworkEntry) {
  selected.value = entry;
  drawerOpen.value = true;
}
</script>

<template>
  <div>
    <div class="flex items-center justify-between gap-2 mb-2">
      <UTabs
        v-model="filter"
        color="neutral"
        :items="filterItems"
        size="xs"
        variant="link"
        :ui="{ list: 'gap-2', trigger: 'px-1.5' }"
      />
      <span v-if="windows && windows[0]" class="hidden sm:flex items-center gap-1.5 text-xs text-muted">
        <span class="inline-block w-3 h-2 rounded-sm bg-inverted/10 border border-inverted/30" />
        {{ windows[0].label.toLowerCase() }}
      </span>
      <span v-else-if="data.failingWindow" class="hidden sm:flex items-center gap-1.5 text-xs text-gray-400">
        <span class="inline-block w-3 h-2 rounded-sm bg-status-failed/10 border border-status-failed/40" />
        failing action
      </span>
    </div>

    <div class="space-y-1 max-h-[28rem] overflow-y-auto">
      <button
        v-for="entry in visible"
        :key="entry.index"
        type="button"
        :class="rowAccent(entry)"
        class="w-full rounded bg-gray-50/60 dark:bg-gray-800/40 py-1.5 px-2 text-left cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-800"
        :title="entry.url"
        @click="openDrawer(entry)"
      >
        <div class="flex items-center gap-2 text-sm min-w-0">
          <UBadge :color="httpMethodColor(entry.method)" variant="soft" size="xs" class="font-mono shrink-0">
            {{ entry.method }}
          </UBadge>
          <UBadge
            :color="httpStatusColor(entry.status)"
            variant="soft"
            size="xs"
            class="font-mono shrink-0 tabular-nums"
            :title="entry.failureText || entry.statusText"
          >
            {{ entry.status > 0 ? entry.status : '—' }}
          </UBadge>
          <code class="truncate text-xs flex-1 min-w-0">{{ toPath(entry.url) }}</code>
          <span v-if="entry.resourceType" class="shrink-0 text-xs text-gray-400 font-mono hidden md:inline">
            {{ entry.resourceType }}
          </span>
          <span
            v-if="entry.responseBodySize != null"
            class="shrink-0 text-xs text-gray-400 tabular-nums hidden sm:inline"
          >
            {{ formatBytes(entry.responseBodySize) }}
          </span>
          <span
            class="ml-1 shrink-0 text-xs tabular-nums"
            :data-standout="standoutOf(entry)?.reason"
            :title="standoutTitle(entry)"
          >
            <DurationValue
              :ms="entry.duration"
              :class="standoutOf(entry) ? STANDOUT_TEXT_CLASS : DURATION_TEXT_CLASS"
              unit-class="opacity-60"
              :no-title="Boolean(standoutOf(entry))"
            />
          </span>
        </div>
        <!-- Waterfall track: this request's span, with the failing window shaded behind it -->
        <div class="relative h-1.5 mt-1 rounded bg-gray-100 dark:bg-gray-800 overflow-hidden">
          <div
            v-if="windowStyle"
            data-testid="network-window-shade"
            class="absolute inset-y-0 border-x"
            :class="windows ? 'bg-inverted/10 border-inverted/30' : 'bg-status-failed/10 border-status-failed/30'"
            :style="windowStyle"
          />
          <div class="absolute inset-y-0 rounded-full" :class="barColor(entry)" :style="barStyle(entry)" />
        </div>
      </button>
      <p v-if="!visible.length" class="py-2 text-sm text-muted">{{ emptyText }}</p>
    </div>

    <p v-if="data.truncated" class="mt-2 text-xs text-gray-400 dark:text-gray-500">
      Showing the first {{ kept ?? requests.length }} of {{ data.totalBeforeCap }} requests recorded in the trace.
    </p>

    <TraceNetworkDrawer
      v-model:open="drawerOpen"
      :entry="selected"
      :run-id="runId"
      :test-runs-case-id="testRunsCaseId"
    />
  </div>
</template>
