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
import type { TraceModel } from '~~/types/api';
import type { TraceSource } from '~/utils/trace-source';
import { laneTraceSource } from '~/utils/lane-trace-source';

const route = useRoute();
const router = useRouter();
const runRef = String(route.query.ref ?? '');
const lane = Number(route.query.lane);
const workerLabel = `Worker ${workerNumber(lane) ?? '?'}`;

/** How often the view reads the trace again while the test runs. */
const READ_EVERY_MS = 2000;

const hub = useDesktopRunHub();
const inspectHost = inject(RUN_VIEW_HOST, PLAIN_RUN_VIEW_HOST).inspect;
const base = useRuntimeConfig().app.baseURL || '/';
const session = computed(() => hub.state.sessions[runRef]);
const worker = computed(() => session.value?.workers.find((w) => w.parallelIndex === lane) ?? null);
/** The attempt the lane runs now, which the view shows; null between tests and once the run ended. */
const attempt = computed(() => (worker.value?.test ? `${worker.value.test.id}#${worker.value.test.retry}` : null));
const title = computed(() => (worker.value?.test ? testName(worker.value.test) : null));

/** Where the view reads the trace: the server, through the window's stream, while it is open. */
const reader = computed(() => {
  const viewer = hub.state.viewer;
  return viewer ? laneTraceSource(base, { viewer, ref: runRef, lane }, (path, options) => $fetch(path, options)) : null;
});

/**
 * What the view shows: the attempt it last read, its title, its model, and the source its panes read, a new one each
 * time the trace grew, so the details and the requests of a call that went on are read again.
 */
const shown = shallowRef<{ attempt: string; title: string | null; model: TraceModel; source: TraceSource } | null>(
  null,
);

/** What changes as a trace grows: its actions, those that ended, its events and its errors. */
function grown(model: TraceModel): string {
  const ended = model.actions.filter((action) => action.end !== undefined).length;
  return `${model.actions.length}:${ended}:${model.events.length}:${model.errors.length}`;
}
/** Why the trace does not show now, in the server's words; null while it reads. */
const said = ref<string | null>(null);
const reading = ref(false);

async function read(): Promise<void> {
  const now = attempt.value;
  const source = reader.value;
  if (reading.value || !source || !now) return;
  reading.value = true;
  try {
    const answer = await source.model();
    if (attempt.value !== now) return;
    if (answer.status === 'ok' && answer.model) {
      const before = shown.value?.attempt === now ? shown.value : null;
      if (!before || grown(before.model) !== grown(answer.model)) {
        shown.value = { attempt: now, title: title.value, model: answer.model, source: { ...source } };
      }
      said.value = null;
    }
  } catch (error) {
    if (attempt.value === now) said.value = errorMessage(error);
  } finally {
    reading.value = false;
  }
}

let unshow: (() => void) | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
onMounted(async () => {
  if (inspectHost && !hub.inspecting(runRef, lane)) await hub.setInspect(runRef, lane, inspectHost);
  unshow = hub.showInspect(runRef, lane);
  void read();
  timer = setInterval(() => void read(), READ_EVERY_MS);
});
onBeforeUnmount(() => {
  unshow?.();
  if (timer) clearInterval(timer);
});
// The lane's next test opens afresh: its own selection, and nothing said of the test before.
watch(attempt, async (next) => {
  if (next && shown.value && shown.value.attempt !== next) {
    shown.value = null;
    said.value = null;
    await router.replace({ query: { ref: runRef, lane: String(lane) } });
    clearViewState(route.path);
  }
  if (next) void read();
});

/** Why nothing more comes: the test ended, or the run did. */
const ended = computed(() => {
  if (!session.value) return 'The run ended: the view shows the trace as it last read it.';
  if (shown.value && shown.value.attempt !== attempt.value) {
    return 'The test ended: the view shows its trace as it last read it.';
  }
  return null;
});
const failed = computed(() => !!shown.value?.model.actions.some((a) => a.error));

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
