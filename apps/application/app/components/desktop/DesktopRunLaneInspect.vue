<script setup lang="ts">
/**
 * Desktop shell only: **Inspect** of a watched lane in the Local runs tray, under its page in its card: the page of
 * the lane's running test at each of its calls, which the app's server reads from the test's own trace on this machine
 * while this view shows (`useDesktopRunHub().showInspect`), kept by the window (`useDesktopLaneInspects().inspectOf`),
 * shown as the run page's lane panel shows it (`LaneInspect`), each page read rendered from the server through the
 * window's stream (`desktopInspectSource`). Each next test of the lane starts it afresh; between two tests it says the
 * test ended. **Open in the trace view** opens the trace view of the lane's running test so far (`pages/desktop/lane-trace.vue`).
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { NO_DESKTOP_INSPECT, desktopInspectSource } from '~/utils/live-inspect';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
}>();

const hub = useDesktopRunHub();
const inspects = useDesktopLaneInspects();
const base = (useRuntimeConfig().app.baseURL || '/').replace(/\/$/, '');
const runRef = computed(() => props.session.ref);
const lane = computed(() => props.worker.parallelIndex);
const inspect = computed(() => inspects.inspectOf(runRef.value, lane.value) ?? NO_DESKTOP_INSPECT);
/** Where each page is read: the server, through the window's stream, while it is open. */
const source = computed(() => desktopInspectSource(base, hub.state.viewer, { ref: runRef.value, lane: lane.value }));
/** No test runs on the lane now: the server let the last one's pages go. */
const testEnded = computed(() => !props.worker.test);
/**
 * The trace view opens in the main window, beside its tray: a window of its own (a worker's, a run's output) holds the
 * runs' stream only while it shows its own page.
 */
const opensTraceView = useRoute().meta.layout !== false;

let unshow: (() => void) | null = null;
onMounted(() => {
  unshow = hub.showInspect(runRef.value, lane.value);
});
onBeforeUnmount(() => unshow?.());
</script>

<template>
  <div>
    <div v-if="opensTraceView && !testEnded" class="flex justify-end border-t border-default px-2.5 pt-2">
      <UButton
        size="xs"
        color="neutral"
        variant="outline"
        label="Open in the trace view"
        title="The trace view of this test so far: its actions, each call's log and error, its events and requests"
        :to="{ path: '/desktop/lane-trace', query: { ref: runRef, lane: String(lane) } }"
        data-testid="desktop-lane-trace-open"
      />
    </div>
    <LaneInspect
      class="px-2.5 py-2"
      :class="opensTraceView && !testEnded ? '' : 'border-t border-default'"
      :source="source"
      :heard="inspect.heard"
      :refused="inspect.refused"
      :turn="inspect.turn"
      :test-ended="testEnded"
      :ended="null"
      data-shot="desktop-run-inspect"
    />
  </div>
</template>
