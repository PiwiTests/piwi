<script setup lang="ts">
/**
 * The "Full trace" network view: every request the page made (all resource
 * types) on a shared relative waterfall, with the failing action's window
 * shaded so the requests in flight at the moment of failure stand out; a host
 * that passes `windows` (the trace view: the selected action, the range shown)
 * shades and filters by those instead, and one that passes `startedBy` offers
 * the requests the selected action started.
 * The list narrows by text and by type, sorts by any column, tags a request the
 * test's own route answered, passed on or aborted and one of its API client,
 * and ticks a WebSocket's messages on its bar. It downloads as a HAR file.
 * A request's duration and bar take the one warning tone only when the
 * duration stands out in the test (`durationStandout`, by its share: the
 * trace's requests have no usual duration), a failed request's bar keeps the
 * failed outcome color. Clicking a row opens the detail drawer.
 */
import type { TraceBodyResponse, TraceNetworkEntry, TraceNetworkResponse } from '~~/types/api';
import { durationStandout, standoutReasonText, type DurationStandout } from '#shared/duration-standout';
import { requestIn, TRACE_LIST_FILTERS, TRACE_LIST_SEARCH, type NetworkWindow } from '~/utils/trace-details';
import {
  matchesNetworkText,
  NETWORK_SORTS,
  NETWORK_TYPES,
  networkTypeOf,
  requestPath,
  requestsAsHar,
  sortRequests,
  type NetworkSort,
  type NetworkType,
  type RequestAction,
} from '~/utils/trace-network';
import { logLevelRank } from '~/utils/backend-logs';

const props = defineProps<{
  data: TraceNetworkResponse;
  runId: number | null;
  /** The execution the requests belong to; none for a trace read in the browser. */
  testRunsCaseId: number | null;
  /** Reads a body by its `sha1` in the trace, from wherever the trace is (the drawer's `readBody`). */
  readBody?: ((sha1: string) => Promise<TraceBodyResponse>) | null;
  /** The test's duration, in ms — a request's duration stands out against it. */
  testDurationMs?: number | null;
  /**
   * Spans to narrow the list to, on its clock (ms after its first request), offered in this order; the first is
   * shaded. Without them, the failing action's window is.
   */
  windows?: readonly NetworkWindow[] | null;
  /** How many requests the trace's list kept, when `data` holds only some of them (one page's). */
  kept?: number | null;
  /** The action each request started under, by its index; its drawer links to it. */
  actions?: ReadonlyMap<number, RequestAction> | null;
  /** The requests the selected action started, by their index: offered as a filter. */
  startedBy?: ReadonlySet<number> | null;
}>();

const emit = defineEmits<{ 'select-action': [id: string] }>();

/** `all`, `failed`, `duringFailure` without windows, `startedBy` with it, or a window's key. */
const filter = useViewState<string>(TRACE_LIST_FILTERS[2], () => 'all');
const typeFilter = useViewState<NetworkType>(TRACE_LIST_FILTERS[3], () => 'all');
const search = useViewState<string>(TRACE_LIST_SEARCH, () => '');
const sortBy = useViewState<NetworkSort>('trace-network-sort', () => 'start');
const descending = useViewState<boolean>('trace-network-descending', () => false);

const requests = computed(() => props.data.requests ?? []);
const windows = computed(() => props.windows ?? null);
const startedBy = computed(() => props.startedBy ?? null);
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
    items.push({ label: `During failure (${n})`, value: 'duringFailure', disabled: n === 0 });
  } else {
    for (const w of windows.value) {
      const n = requests.value.filter((r) => requestIn(r, w)).length;
      items.push({ label: `${w.label} (${n})`, value: w.key, disabled: n === 0 && filter.value !== w.key });
    }
  }
  if (startedBy.value) {
    const n = requests.value.filter((r) => startedBy.value!.has(r.index)).length;
    items.push({
      label: `Started by this action (${n})`,
      value: 'startedBy',
      disabled: n === 0 && filter.value !== 'startedBy',
    });
  }
  return items;
});

// A window the host no longer offers (the range shown, once the axis is reset) gives the whole list back.
watch(
  [windows, startedBy],
  ([list, started]) => {
    if (filter.value === 'startedBy') {
      if (!started) filter.value = 'all';
      return;
    }
    if (list && !['all', 'failed'].includes(filter.value) && !list.some((w) => w.key === filter.value)) {
      filter.value = 'all';
    }
  },
  { immediate: true },
);

const typeItems = computed(() =>
  NETWORK_TYPES.map((type) => {
    const n =
      type.value === 'all'
        ? requests.value.length
        : requests.value.filter((r) => networkTypeOf(r) === type.value).length;
    return { label: `${type.label} (${n})`, value: type.value, disabled: n === 0 && typeFilter.value !== type.value };
  }),
);
const sortItems = NETWORK_SORTS.map((sort) => ({ label: sort.label, value: sort.value }));

/** The requests the span filter keeps, before the type and text filters. */
const inSpan = computed(() => {
  if (filter.value === 'failed') return requests.value.filter((r) => r.failed);
  if (filter.value === 'duringFailure') return requests.value.filter((r) => r.duringFailure);
  if (filter.value === 'startedBy' && startedBy.value)
    return requests.value.filter((r) => startedBy.value!.has(r.index));
  const shown = windows.value?.find((w) => w.key === filter.value);
  return shown ? requests.value.filter((r) => requestIn(r, shown)) : requests.value;
});
const visible = computed(() => {
  const type = typeFilter.value;
  const kept = inSpan.value.filter(
    (r) => (type === 'all' || networkTypeOf(r) === type) && matchesNetworkText(r, search.value),
  );
  return sortRequests(kept, sortBy.value, descending.value);
});
const emptyText = computed(() => {
  if (inSpan.value.length) return 'No request matches.';
  if (filter.value === 'failed') return 'No request failed.';
  if (filter.value === 'startedBy') return 'This action started no request.';
  return windows.value?.find((w) => w.key === filter.value)?.empty ?? 'No request matches.';
});

const timeline = computed(() => Math.max(1, props.data.timelineDuration ?? 1));
const percent = (ms: number) => `${Math.max(0, Math.min(100, (ms / timeline.value) * 100))}%`;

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

const ROUTE_TITLES: Record<NonNullable<TraceNetworkEntry['route']>, string> = {
  fulfilled: "The test's own route answered it: no server did",
  continued: "The test's own route passed it on to the server",
  aborted: "The test's own route aborted it",
};

/** How many of a request's backend logs are errors, and whether its backend recorded anything. */
function backendOf(entry: TraceNetworkEntry): { errors: number; any: boolean } {
  const logs = entry.serverLogs ?? [];
  return {
    errors: logs.filter((log) => logLevelRank(log.level) >= 2).length,
    any: logs.length > 0 || (entry.serverTraces?.length ?? 0) > 0,
  };
}

// ── The requests as a HAR file ───────────────────────────────────────────────
const { saveBlob } = useDesktopDownload();
async function downloadHar(): Promise<void> {
  const har = requestsAsHar(requests.value, props.data.origin);
  await saveBlob(new Blob([har], { type: 'application/json' }), `requests-${props.testRunsCaseId ?? 'trace'}.har`);
}

const selected = ref<TraceNetworkEntry | null>(null);
const drawerOpen = ref(false);
function openDrawer(entry: TraceNetworkEntry) {
  selected.value = entry;
  drawerOpen.value = true;
}
function showAction(id: string) {
  drawerOpen.value = false;
  emit('select-action', id);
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
        class="min-w-0"
        :ui="{ list: 'gap-2 overflow-x-auto', trigger: 'px-1.5 shrink-0' }"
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

    <div class="flex flex-wrap items-center gap-2 mb-2">
      <UInput
        v-model="search"
        size="xs"
        icon="i-lucide-search"
        placeholder="Filter by address, method or status"
        aria-label="Filter the requests"
        class="w-full sm:w-64"
        data-testid="trace-network-search"
      />
      <USelect
        v-model="typeFilter"
        :items="typeItems"
        size="xs"
        aria-label="Type"
        class="w-32"
        data-testid="trace-network-type"
      />
      <div class="flex items-center gap-1">
        <USelect
          v-model="sortBy"
          :items="sortItems"
          size="xs"
          aria-label="Sort by"
          class="w-36"
          data-testid="trace-network-sort"
        />
        <UButton
          color="neutral"
          variant="ghost"
          size="xs"
          :icon="descending ? 'i-lucide-arrow-down-wide-narrow' : 'i-lucide-arrow-up-narrow-wide'"
          :aria-label="descending ? 'Descending: sort ascending' : 'Ascending: sort descending'"
          :title="descending ? 'Descending' : 'Ascending'"
          data-testid="trace-network-direction"
          @click="descending = !descending"
        />
      </div>
      <UButton
        color="neutral"
        variant="ghost"
        size="xs"
        icon="i-lucide-download"
        label="HAR"
        class="ml-auto"
        title="Download the requests of this list as a HAR file: addresses, headers and posted data masked, no response body"
        data-testid="trace-network-har"
        @click="downloadHar"
      />
    </div>

    <div class="space-y-1 max-h-[28rem] overflow-y-auto">
      <button
        v-for="entry in visible"
        :key="entry.index"
        type="button"
        :class="rowAccent(entry)"
        class="w-full rounded bg-gray-50/60 dark:bg-gray-800/40 py-1.5 px-2 text-left cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-800"
        :title="entry.url"
        data-testid="trace-network-row"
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
          <code class="truncate text-xs flex-1 min-w-0">{{ requestPath(entry.url) }}</code>
          <span
            v-if="entry.api"
            class="shrink-0 text-xs text-muted"
            title="Sent by the test's API client (the request fixture), not by a page"
            data-testid="trace-network-api"
            >API</span
          >
          <span
            v-if="entry.route"
            class="shrink-0 text-xs text-muted"
            :title="ROUTE_TITLES[entry.route]"
            data-testid="trace-network-route"
            >route {{ entry.route }}</span
          >
          <span v-if="entry.messageCount" class="shrink-0 text-xs text-muted tabular-nums">
            {{ entry.messageCount }} message{{ entry.messageCount === 1 ? '' : 's' }}
          </span>
          <span
            v-if="backendOf(entry).errors > 0"
            class="shrink-0 inline-flex items-center gap-1 text-xs"
            :class="STATUS_PALETTE.failed.text"
            :title="`${backendOf(entry).errors} backend error log(s)`"
          >
            <UIcon name="i-lucide-octagon-alert" class="size-3.5" />{{ backendOf(entry).errors }}
          </span>
          <UIcon
            v-else-if="backendOf(entry).any"
            name="i-lucide-server"
            class="size-3.5 shrink-0 text-muted"
            title="The backend's logs and spans for this request are in its details"
          />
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
          <span
            v-for="(message, i) in entry.messages ?? []"
            :key="i"
            class="absolute inset-y-0 w-px"
            :class="message.direction === 'sent' ? 'bg-inverted/80' : 'bg-inverted/40'"
            :style="{ left: percent(message.at) }"
            data-testid="trace-network-message-tick"
          />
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
      :action="selected ? (actions?.get(selected.index) ?? null) : null"
      :run-id="runId"
      :test-runs-case-id="testRunsCaseId"
      :read-body="readBody"
      @select-action="showAction"
    />
  </div>
</template>
