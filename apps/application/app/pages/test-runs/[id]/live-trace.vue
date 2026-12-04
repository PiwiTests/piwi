<script setup lang="ts">
/**
 * The trace view of the test a worker of a live run runs now, as far as it ran: its actions so far, each call's log and
 * error, its events and requests, built by the instance from the lines of its trace the worker sends while Inspect is
 * open (`liveTraceSource`), and the page at each call from Inspect. The page holds a watch of its own on the worker,
 * Inspect open, at a small size (`useLiveWatch`), while it shows. The worker is named by `?worker=`, `?shard=` and
 * `?slot=` as the run's live view names it. When the test ends, the view keeps what it last read and says so; the
 * worker's next test opens afresh.
 */
import type { LiveWorkerId } from '@piwitests/core/live-view';
import { liveWorkerName } from '#shared/live-view';
import type { TestRunDetails } from '~~/types/api';
import type { LiveFocusEvent } from '~/composables/useLiveWatch';
import { liveTraceSource } from '~/utils/live-trace-source';

const route = useRoute();
const runId = Number(route.params.id);
const { data: testRun, error: testRunError } = await useFetch<TestRunDetails>(`/api/test-runs/${runId}`);
if (testRunError.value) showPageLoadError(testRunError.value, 'test run');

/** A whole number of the query, or null. */
function queryNumber(value: unknown): number | null {
  const number = typeof value === 'string' && /^\d{1,6}$/.test(value) ? Number(value) : Number.NaN;
  return Number.isInteger(number) ? number : null;
}
const workerIndex = queryNumber(route.query.worker) ?? 0;
const shard = queryNumber(route.query.shard);
const slot = queryNumber(route.query.slot);
const worker: LiveWorkerId = { shard, worker: workerIndex, ...(slot !== null ? { slot } : {}) };
const workerLabel = capitalize(liveWorkerName(worker));
const query = () => ({
  worker: String(workerIndex),
  ...(shard !== null ? { shard: String(shard) } : {}),
  ...(slot !== null ? { slot: String(slot) } : {}),
});

/** The small size the page asks the worker's image at: it shows none, and the watch takes the image all the same. */
const IMAGE_SIZE = { width: 320, height: 200 };

const live = useLiveWatch(() => runId);
/** The test the worker runs now, counted: each next test is a new attempt the view opens afresh; null between tests. */
const test = ref<string | null>(null);
const turn = ref(0);
/** Why the worker's view ended, as the watch said; null while it is open. */
const viewEnded = ref<string | null>(null);

function hear(event: LiveFocusEvent): void {
  if (event.kind === 'state') {
    if (event.state.kind === 'closed') viewEnded.value = 'The view of this worker closed.';
    return;
  }
  if (event.kind === 'refused') return;
  const message = event.message;
  if (message.type === 'test-ended') {
    test.value = null;
    return;
  }
  if (message.type === 'end') {
    viewEnded.value =
      message.reason === 'run-ended'
        ? 'The run ended: the view shows the trace as it last read it.'
        : 'The view of this worker ended: the view shows the trace as it last read it.';
    return;
  }
  const title = 'test' in message ? message.test : null;
  if (title && title !== test.value) {
    test.value = title;
    turn.value++;
  }
}

let unshow: (() => void) | null = null;
onMounted(() => {
  unshow = live.show(worker, hear);
  live.resize(IMAGE_SIZE);
  live.showInspect(true);
});
onBeforeUnmount(() => {
  live.showInspect(false);
  unshow?.();
});

const base = useRuntimeConfig().app.baseURL || '/';
const demo = !!useRuntimeConfig().public.demoMode;
const reader = computed(() => {
  const watch = live.watchId.value;
  return watch
    ? liveTraceSource(base, { runId, watch, worker }, (path, options) => $fetch(path, options as never), demo)
    : null;
});
const attempt = computed(() => (test.value ? `${turn.value}:${test.value}` : null));

const { shown, said, failed } = useRunningTraceView({
  source: () => reader.value,
  attempt: () => attempt.value,
  title: () => test.value,
  query,
});

/** Why nothing more comes: the view ended, or the test did. */
const ended = computed(() => {
  if (viewEnded.value) return viewEnded.value;
  if (shown.value && shown.value.attempt !== attempt.value) {
    return 'The test ended: the view shows its trace as it last read it.';
  }
  return null;
});

const runLabel = computed(() => testRun.value?.label || `Run #${runId}`);
useSeoMeta({ title: () => `Trace so far · ${shown.value?.title ?? test.value ?? workerLabel}` });
useViewScroll(() => dashboardPanelBody('live-trace'));

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}
</script>

<template>
  <UDashboardPanel id="live-trace">
    <template #header>
      <UDashboardNavbar>
        <template #leading>
          <UDashboardSidebarCollapse />
          <BreadcrumbNav
            :items="[
              { label: 'Home', icon: 'i-lucide-house', to: '/' },
              { label: runLabel, to: `/test-runs/${runId}` },
              { label: workerLabel },
              { label: shown?.title ?? test ?? 'Trace so far' },
            ]"
          />
        </template>
        <template #right>
          <HelpHint topic="trace.runningTest" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <p v-if="ended" class="text-xs text-muted max-sm:px-4" data-testid="live-trace-ended">{{ ended }}</p>
      <p v-else-if="said && shown" class="text-xs text-muted max-sm:px-4" role="status" data-testid="live-trace-said">
        {{ said }}
      </p>
      <TraceView
        v-if="shown"
        :key="shown.attempt"
        :source="shown.source"
        :model="shown.model"
        :timeline="null"
        :failed="failed"
      />
      <EmptyState
        v-else-if="said || !attempt"
        icon="i-lucide-file-archive"
        :text="said ?? 'This worker runs no test now: the trace view shows the test it runs next.'"
        data-testid="live-trace-none"
      />
      <LoadingState v-else text="Reading the trace so far…" />
    </template>
  </UDashboardPanel>
</template>
