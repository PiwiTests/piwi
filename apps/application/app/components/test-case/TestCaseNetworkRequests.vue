<script setup lang="ts">
/**
 * The execution's captured requests, failures and requests with backend logs
 * first, each with its status, its backend logs and spans, and its duration.
 * A duration takes the one warning tone (`app/utils/duration-tone.ts`) only
 * when it stands out by the timeline's rule (`durationStandout`): in the test,
 * or against the request's usual duration, which then shows beside it. With a
 * trace, the *Full trace* view lists every request the page made.
 */
import type { NetworkRequest, ServerLogEntry, ServerSpanEntry } from '~~/types/api';
import { durationStandout, standoutReasonText, type DurationStandout } from '#shared/duration-standout';
import { logLevelRank } from '~/utils/backend-logs';
import SectionCard from '../shared/SectionCard.vue';
import CollapsibleSectionCard from '../shared/CollapsibleSectionCard.vue';

const props = defineProps<{
  requests: NetworkRequest[];
  /** The test's duration, in ms — a request's duration stands out against it. */
  testDurationMs?: number | null;
  /** Each request's usual duration over the test's last passing runs, in ms, by its index in `requests`. */
  usualByIndex?: ReadonlyMap<number, number> | null;
  /** Run + case ids and trace presence — enable the "Full trace" go-deeper view. */
  runId?: number | null;
  testRunsCaseId?: number | null;
  hasTrace?: boolean;
  /** When set, the card folds to a header with a peek (persisted per user). */
  storageKey?: string;
  /** Whether the card starts folded on first visit (no stored cookie). */
  defaultFolded?: boolean;
  /** Mark the request list as recovered from the trace (the capture fixtures were absent). */
  derivedFromTrace?: boolean;
  /** Drop the card frame and padding — render a plain heading row over the body. */
  embedded?: boolean;
  /** The request a citation just opened (its index in `requests`): ringed, and shown whatever the filter. */
  highlightIndex?: number | null;
}>();

const cardComponent = computed(() =>
  props.embedded ? SectionCard : props.storageKey ? CollapsibleSectionCard : SectionCard,
);
const cardBind = computed(() =>
  props.embedded
    ? { embedded: true }
    : props.storageKey
      ? { storageKey: props.storageKey, defaultFolded: props.defaultFolded }
      : {},
);

type Filter = 'all' | 'failed' | 'logs';
const filter = ref<Filter>('all');

// ── Captured vs full-trace view ─────────────────────────────────────────────
// The fixture-captured requests stay the baseline; when the execution has a
// trace, a second view shows every request from the trace's network stream.
// A trace-only execution (no fixture capture) opens directly on the trace.
const {
  data: traceNet,
  pending: tracePending,
  load: loadTraceNet,
} = useTraceNetwork(
  () => props.runId,
  () => props.testRunsCaseId,
  () => !!props.hasTrace,
);

const manualView = ref<'captured' | 'trace' | null>(null);
const view = computed<'captured' | 'trace'>({
  get: () => manualView.value ?? (props.requests.length === 0 && props.hasTrace ? 'trace' : 'captured'),
  set: (value) => {
    manualView.value = value;
  },
});

// Load the trace network on the first switch into the full-trace view. A
// `watch` on the view (not `watchEffect`) keeps `load()`'s internal reactive
// reads out of the dependency set, so toggling pending doesn't re-trigger it.
watch(
  () => view.value === 'trace',
  (isTrace) => {
    if (isTrace) loadTraceNet();
  },
  { immediate: true },
);

// A cited request shows in the captured list, whatever filter or view was open.
watch(
  () => props.highlightIndex,
  (index) => {
    if (index == null || index >= props.requests.length) return;
    filter.value = 'all';
    manualView.value = 'captured';
  },
  { immediate: true },
);

const traceCount = computed(() => (traceNet.value?.status === 'ok' ? (traceNet.value.requests?.length ?? 0) : null));
const viewItems = computed(() => [
  { label: `Captured (${props.requests.length})`, value: 'captured' as const, disabled: props.requests.length === 0 },
  { label: traceCount.value != null ? `Full trace (${traceCount.value})` : 'Full trace', value: 'trace' as const },
]);

/** Flip to the full-trace view (diagnosis citation reveal). */
function showTraceMode() {
  if (props.hasTrace) manualView.value = 'trace';
}

// Forward reveal so a jump chip or diagnosis citation can unfold + scroll to this card.
const card = ref<{ reveal?: () => void; $el?: HTMLElement } | null>(null);
function reveal() {
  if (card.value?.reveal) card.value.reveal();
  else card.value?.$el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
}
defineExpose({ showTraceMode, reveal });

/** Folded peek: the captured request count and the first request, or the trace-only hint. */
const peek = computed(() => {
  const n = props.requests.length;
  if (n === 0) return 'Full network activity from the trace';
  const first = props.requests[0]!;
  return `${n} request${n === 1 ? '' : 's'} · ${first.method} ${toPath(first.url)} → ${first.failure || first.status}`;
});

/** Per-request expansion state (keyed by stable index). */
const expanded = ref<Set<number>>(new Set());
function toggle(i: number) {
  const next = new Set(expanded.value);
  if (next.has(i)) next.delete(i);
  else next.add(i);
  expanded.value = next;
}

interface DecoratedRequest extends NetworkRequest {
  _index: number;
  logs: ServerLogEntry[];
  spans: ServerSpanEntry[];
  serverMs: number | null;
  errorLogCount: number;
  warnLogCount: number;
  failed: boolean;
  hasDetail: boolean;
  path: string;
  /** Why the request's duration stands out, or null when it does not. */
  standout: DurationStandout | null;
}

/** Display the path portion of a request URL; full URL stays available on hover. */
function toPath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname || url;
  } catch {
    return url;
  }
}

/** Shorten common content types for a compact per-request label (e.g. `application/json` → `json`). */
function shortContentType(ct: string): string {
  const sub = ct.split('/')[1] ?? ct;
  return sub.replace(/^vnd\.[^+]*\+?/, '').replace(/^x-/, '') || ct;
}

function fullTimestamp(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleString();
}

const decorated = computed<DecoratedRequest[]>(() => {
  return props.requests.map((req, i) => {
    const logs = Array.isArray(req.serverLogs) ? req.serverLogs : [];
    const spans = Array.isArray(req.serverTraces) ? req.serverTraces : [];
    let errorLogCount = 0;
    let warnLogCount = 0;
    for (const log of logs) {
      const rank = logLevelRank(log.level);
      if (rank >= 2) errorLogCount++;
      else if (rank === 1) warnLogCount++;
    }
    // Root request span (no parent) carries server-side processing time.
    const rootSpan = spans.find((s) => !s.parentId) ?? spans[0];
    return {
      ...req,
      _index: i,
      logs: [...logs].sort((a, b) => a.timestamp - b.timestamp),
      spans,
      serverMs: rootSpan ? rootSpan.durMs : null,
      errorLogCount,
      warnLogCount,
      failed: req.status >= 400 || !!req.failure,
      hasDetail: logs.length > 0 || spans.length > 0,
      path: toPath(req.url),
      standout: durationStandout({
        ms: req.duration,
        testMs: props.testDurationMs,
        usualMs: props.usualByIndex?.get(i),
      }),
    };
  });
});

/** A standing-out duration's hover: the duration and why it stands out. */
function standoutTitle(req: DecoratedRequest): string | undefined {
  return req.standout && req.duration != null
    ? `${formatDuration(req.duration)}, ${standoutReasonText(req.standout, formatDuration)}`
    : undefined;
}

const totals = computed(() => {
  let failed = 0;
  let withLogs = 0;
  let withSpans = 0;
  let errorLogs = 0;
  let warnLogs = 0;
  for (const r of decorated.value) {
    if (r.failed) failed++;
    if (r.logs.length > 0) withLogs++;
    if (r.spans.length > 0) withSpans++;
    errorLogs += r.errorLogCount;
    warnLogs += r.warnLogCount;
  }
  return { total: decorated.value.length, failed, withLogs, withSpans, errorLogs, warnLogs };
});

const hasServerTraces = computed(() => totals.value.withSpans > 0);

const visibleRequests = computed<DecoratedRequest[]>(() => {
  let list = decorated.value;
  if (filter.value === 'failed') list = list.filter((r) => r.failed);
  else if (filter.value === 'logs') list = list.filter((r) => r.logs.length > 0);
  // Surface the requests that matter most: failures and those carrying backend
  // logs float to the top; the rest follow their start time when the capture
  // recorded one, else their original order.
  return [...list].sort((a, b) => {
    const score = (r: DecoratedRequest) =>
      (r.errorLogCount > 0 ? 3 : 0) + (r.failed ? 2 : 0) + (r.logs.length > 0 ? 1 : 0);
    return score(b) - score(a) || (a.startTime ?? 0) - (b.startTime ?? 0) || a._index - b._index;
  });
});

const filterItems = computed(() => [
  { label: `All (${totals.value.total})`, value: 'all' as const },
  { label: `Failed (${totals.value.failed})`, value: 'failed' as const, disabled: totals.value.failed === 0 },
  { label: `With logs (${totals.value.withLogs})`, value: 'logs' as const, disabled: totals.value.withLogs === 0 },
]);

/** Accent border for a request row based on the worst signal it carries. */
function rowAccent(r: DecoratedRequest): string {
  if (r.errorLogCount > 0 || r.status >= 500 || r.failure) return 'border-l-2 border-l-status-failed';
  if (r.failed || r.warnLogCount > 0) return 'border-l-2 border-l-amber-400 dark:border-l-amber-600';
  return 'border-l-2 border-l-transparent';
}
</script>

<template>
  <component
    :is="cardComponent"
    ref="card"
    v-bind="cardBind"
    :icon="embedded ? undefined : 'i-lucide-network'"
    :title="embedded ? '' : 'Network requests'"
    :count="embedded ? null : view === 'trace' ? traceCount : totals.total"
    :help="embedded ? undefined : 'case.network'"
  >
    <template v-if="storageKey" #folded>{{ peek }}</template>
    <template #actions>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <TraceDerivedChip v-if="derivedFromTrace" />
        <template v-if="view === 'captured'">
          <div v-if="totals.errorLogs > 0 || totals.warnLogs > 0" class="flex items-center gap-2 text-xs">
            <span v-if="totals.errorLogs > 0" class="flex items-center gap-1" :class="STATUS_PALETTE.failed.text">
              <UIcon name="i-lucide-octagon-alert" class="size-3.5" />{{ totals.errorLogs }}
            </span>
            <span v-if="totals.warnLogs > 0" class="flex items-center gap-1 text-amber-600 dark:text-amber-400">
              <UIcon name="i-lucide-triangle-alert" class="size-3.5" />{{ totals.warnLogs }}
            </span>
          </div>
          <UTabs
            v-model="filter"
            color="neutral"
            :items="filterItems"
            size="xs"
            variant="link"
            :ui="{ list: 'gap-2', trigger: 'px-1.5' }"
          />
        </template>
        <UTabs
          v-if="hasTrace"
          v-model="view"
          color="neutral"
          :items="viewItems"
          size="xs"
          variant="pill"
          :ui="{ list: 'gap-1 p-0.5', trigger: 'px-2' }"
        />
      </div>
    </template>

    <!-- Full trace view: every request from the trace's network stream -->
    <template v-if="view === 'trace'">
      <LoadingState v-if="tracePending || !traceNet" text="Parsing trace network stream…" />
      <TraceNetworkList
        v-else-if="traceNet.status === 'ok'"
        :data="traceNet"
        :run-id="runId ?? null"
        :test-runs-case-id="testRunsCaseId ?? 0"
        :test-duration-ms="testDurationMs ?? null"
      />
      <p v-else class="text-xs text-gray-400 py-2">No network activity recorded in this trace.</p>
    </template>

    <div v-else class="space-y-1 max-h-[28rem] overflow-y-auto">
      <div
        v-for="req in visibleRequests"
        :key="req._index"
        :class="[rowAccent(req), req._index === highlightIndex ? CITED_ROW_CLASS : '']"
        class="rounded bg-gray-50/60 dark:bg-gray-800/40 transition-shadow"
        :data-cited="req._index === highlightIndex ? '' : undefined"
      >
        <!-- Request line -->
        <button
          type="button"
          class="w-full flex items-center gap-2 py-1.5 px-2 text-sm text-left"
          :class="req.hasDetail ? 'cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-800' : 'cursor-default'"
          :disabled="!req.hasDetail"
          @click="req.hasDetail && toggle(req._index)"
        >
          <UIcon
            v-if="req.hasDetail"
            :name="expanded.has(req._index) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
            class="size-3.5 shrink-0 text-gray-400"
          />
          <span v-else class="size-3.5 shrink-0" />

          <UBadge :color="httpMethodColor(req.method)" variant="soft" size="xs" class="font-mono shrink-0">
            {{ req.method }}
          </UBadge>
          <UBadge
            v-if="req.failure"
            color="error"
            variant="soft"
            size="xs"
            class="shrink-0"
            :title="`No response: ${req.failure}`"
          >
            failed
          </UBadge>
          <UBadge
            v-else
            :color="httpStatusColor(req.status)"
            variant="soft"
            size="xs"
            class="font-mono shrink-0 tabular-nums"
          >
            {{ req.status || '—' }}
          </UBadge>

          <UBadge
            v-if="req.fulfilled"
            color="neutral"
            variant="outline"
            size="xs"
            class="shrink-0"
            title="No server sent this response: the test's route handler fulfilled it, or a cache or a service worker served it"
          >
            fulfilled
          </UBadge>
          <code class="truncate text-xs flex-1 min-w-0" :title="req.url">{{ req.path }}</code>
          <code
            v-if="req.failure"
            class="truncate text-xs min-w-0 max-w-[45%]"
            :class="STATUS_PALETTE.failed.text"
            :title="req.failure"
            >{{ req.failure }}</code
          >

          <span
            v-if="req.contentType"
            class="shrink-0 text-xs text-gray-400 font-mono hidden md:inline"
            :title="`Response content type: ${req.contentType}`"
            >{{ shortContentType(req.contentType) }}</span
          >

          <span
            v-if="req.errorLogCount > 0"
            class="shrink-0 inline-flex items-center gap-1 text-xs"
            :class="STATUS_PALETTE.failed.text"
            :title="`${req.errorLogCount} backend error log(s)`"
          >
            <UIcon name="i-lucide-octagon-alert" class="size-3.5" />{{ req.errorLogCount }}
          </span>
          <span
            v-if="req.warnLogCount > 0"
            class="shrink-0 inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400"
            :title="`${req.warnLogCount} backend warning log(s)`"
          >
            <UIcon name="i-lucide-triangle-alert" class="size-3.5" />{{ req.warnLogCount }}
          </span>

          <span
            v-if="req.serverMs != null"
            class="shrink-0 inline-flex items-center gap-1 text-xs text-muted tabular-nums"
            :title="`Server-side processing time (${req.spans.length} span${req.spans.length === 1 ? '' : 's'})`"
          >
            <UIcon name="i-lucide-server" class="size-3.5" /><DurationValue :ms="req.serverMs" no-title />
          </span>

          <span
            v-if="req.startTime"
            class="shrink-0 text-xs text-gray-400 hidden sm:inline"
            :title="fullTimestamp(req.startTime)"
          >
            <ClientDate :date="req.startTime" relative />
          </span>
          <span
            class="ml-1 shrink-0 inline-flex items-baseline gap-1.5 text-xs tabular-nums"
            :data-standout="req.standout?.reason"
            :title="standoutTitle(req)"
          >
            <DurationValue
              :ms="req.duration"
              :class="req.standout ? STANDOUT_TEXT_CLASS : DURATION_TEXT_CLASS"
              unit-class="opacity-60"
              :no-title="Boolean(req.standout)"
            />
            <span v-if="req.standout?.reason === 'usual'" class="text-muted" data-testid="usual-duration"
              >usually <DurationValue :ms="req.standout.usual" unit-class="opacity-60" no-title
            /></span>
          </span>
        </button>

        <!-- What the backend recorded while answering it -->
        <RequestBackendEvidence
          v-if="req.hasDetail && expanded.has(req._index)"
          :logs="req.logs"
          :spans="req.spans"
          class="px-2 pt-1.5 pb-2 pl-7"
        />
      </div>
    </div>

    <p v-if="!hasTrace" class="mt-3 flex items-center gap-1.5 text-xs text-gray-400 dark:text-gray-500">
      <UIcon name="i-lucide-info" class="size-3.5 shrink-0" />
      <span>
        Want to go deeper? Record traces (<code>trace: 'retain-on-failure'</code>) to see every request with headers,
        timing and bodies here.
        <DocLink to="features/evidence#trace-powered-deep-views" no-icon :class="['text-inherit', SENTENCE_LINK_CLASS]"
          >Learn more</DocLink
        >
      </span>
    </p>
  </component>
</template>
