<script setup lang="ts">
/**
 * Desktop shell only: the trace view of the test a lane of a Local run runs now, read by the app's server from the
 * test's own growing trace on this machine (`laneTraceSource`), as it grows: its actions so far, each call's log and
 * error, its events and requests, and the page at each call from Inspect, which this page keeps open on the lane while
 * it shows (`useDesktopRunHub().setInspect`, `showInspect`). The run is named by `?ref=` and the lane by `?lane=`. When
 * the test ends, the view keeps what it last read and says so; the next test of the lane opens afresh.
 */
import { testName } from '@piwitests/run-model/stop';
import { workerNumber } from '#shared/worker-lane';
import { laneTraceSource } from '~/utils/lane-trace-source';

const route = useRoute();
const runRef = String(route.query.ref ?? '');
const lane = Number(route.query.lane);
const workerLabel = `Worker ${workerNumber(lane) ?? '?'}`;

const hub = useDesktopRunHub();
const inspectHost = inject(RUN_VIEW_HOST, PLAIN_RUN_VIEW_HOST).inspect;
const base = useRuntimeConfig().app.baseURL || '/';
const session = computed(() => hub.state.sessions[runRef]);
const worker = computed(() => session.value?.workers.find((w) => w.parallelIndex === lane) ?? null);
/** The attempt the lane runs now, which the view shows; null between tests and once the run ended. */
const attempt = computed(() => (worker.value?.test ? `${worker.value.test.id}#${worker.value.test.retry}` : null));
const title = computed(() => (worker.value?.test ? testName(worker.value.test) : null));

/** Whether this window has asked for Inspect on the lane, which the trace's routes need. */
const inspectOpen = ref(false);
/** Where the view reads the trace: the server, through the window's stream, while it is open. */
const reader = computed(() => {
  const viewer = hub.state.viewer;
  return viewer && inspectOpen.value
    ? laneTraceSource(base, { viewer, ref: runRef, lane }, (path, options) => $fetch(path, options))
    : null;
});

const { shown, said, failed } = useRunningTraceView({
  source: () => reader.value,
  attempt: () => attempt.value,
  title: () => title.value,
  query: () => ({ ref: runRef, lane: String(lane) }),
});

let unshow: (() => void) | null = null;
onMounted(async () => {
  // A refusal of Inspect is the trace routes' too, which the view then says.
  if (inspectHost && !hub.inspecting(runRef, lane)) {
    await hub.setInspect(runRef, lane, inspectHost).catch(() => undefined);
  }
  unshow = hub.showInspect(runRef, lane);
  inspectOpen.value = true;
});
onBeforeUnmount(() => unshow?.());

/** Why nothing more comes: the test ended, or the run did. */
const ended = computed(() => {
  if (!session.value) return 'The run ended: the view shows the trace as it last read it.';
  if (shown.value && shown.value.attempt !== attempt.value) {
    return 'The test ended: the view shows its trace as it last read it.';
  }
  return null;
});

useSeoMeta({ title: () => `Trace so far · ${shown.value?.title ?? title.value ?? workerLabel}` });
useViewScroll(() => dashboardPanelBody('lane-trace'));
</script>

<template>
  <UDashboardPanel id="lane-trace">
    <template #header>
      <UDashboardNavbar>
        <template #leading>
          <UDashboardSidebarCollapse />
          <BreadcrumbNav
            :items="[
              { label: 'Home', icon: 'i-lucide-house', to: '/' },
              { label: workerLabel },
              { label: shown?.title ?? title ?? 'Trace so far' },
            ]"
          />
        </template>
        <template #right>
          <HelpHint topic="trace.runningTest" />
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <p v-if="ended" class="text-xs text-muted max-sm:px-4" data-testid="lane-trace-ended">{{ ended }}</p>
      <p v-else-if="said && shown" class="text-xs text-muted max-sm:px-4" role="status" data-testid="lane-trace-said">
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
        data-testid="lane-trace-none"
      />
      <LoadingState v-else text="Reading the trace so far…" />
    </template>
  </UDashboardPanel>
</template>
