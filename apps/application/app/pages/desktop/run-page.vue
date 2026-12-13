<script setup lang="ts">
/**
 * Desktop shell only: a page window, a page of a running test in a window of its own at its real size
 * (`desktop_open_page_window`, from a worker's **Open in a window** in the Local runs tray or the Runs window, a page of
 * a lane's row of pages, a tile of the Runs window), as the layer draws it (`DesktopRunPageWindow`). The run is named
 * by `?ref=`, the worker by its lane, `?lane=` (Playwright's `parallelIndex`, which the worker replacing a failed one
 * keeps), and the page by `?page=`, one of the lane's pages, or none for the page its test shows. **Real size** asks the
 * dashboard window to size the window to the page's viewport (`openDesktopPageWindow`). The window holds the runs' hub
 * stream itself (`useDesktopRunHub`) while its run goes on, present on the runs while it is not hidden, and lets it go
 * once the run ended; the hub plugin leaves it alone. Once the run ended, it says how the run came out, as its process
 * counted it, and **Show in Local runs** asks the dashboard window over `RUN_OUTPUT_CHANNEL` to open its tray on the run
 * and come to the front. A window of its own: no layout.
 */
import { isLanePageId } from '@piwitests/core/run-channel';
import { progressWords } from '@piwitests/run-model/outcome';
import { testName } from '@piwitests/run-model/stop';
import { englishRunSpeaker } from '@piwitests/run-model/words';
import type { DesktopPageWindowAsk } from '@piwitests/run-ui/runs-window';
import { DESKTOP_APP_NAME } from '#shared/piwi-ecosystem';
import { openDesktopPageWindow } from '~/utils/desktop-runs-window';
import { RUN_OUTPUT_CHANNEL, type RunOutputMessage } from '~/utils/run-output-channel';

definePageMeta({ layout: false });

const route = useRoute();
const runRef = String(route.query.ref ?? '');
const lane = Number(route.query.lane);
const page = isLanePageId(route.query.page) ? route.query.page : null;

const hub = useDesktopRunHub();
const session = computed(() => hub.state.sessions[runRef]);
const worker = computed(() => session.value?.workers.find((w) => w.parallelIndex === lane));
/** The run ended: the stream listed the live runs without it, or let it go after holding it. */
const ended = ref(false);

/** How a run ends, in words. */
const END_WORDS: Record<string, string> = {
  passed: 'Passed',
  failed: 'Failed',
  timedout: 'Timed out',
  interrupted: 'Interrupted',
  other: 'Ended',
};

/** How the run came out, as its process counted it: its end, then how far it came; null for a run that did not say. */
const outcome = computed(() => {
  const progress = hub.state.endedProgress[runRef];
  if (!progress) return null;
  return [END_WORDS[progress.status] ?? 'Ended', ...progressWords(progress, englishRunSpeaker)].join(' · ');
});

let channel: BroadcastChannel | null = null;
onMounted(() => (channel = new BroadcastChannel(RUN_OUTPUT_CHANNEL)));
onBeforeUnmount(() => channel?.close());

function showInLocalRuns() {
  channel?.postMessage({ type: 'show-run', ref: runRef } satisfies RunOutputMessage);
}

function realSize(ask: DesktopPageWindowAsk) {
  void openDesktopPageWindow(ask);
}

useHead({
  title: computed(() => {
    const test = worker.value?.test;
    return test ? `${testName(test)} · ${DESKTOP_APP_NAME}` : DESKTOP_APP_NAME;
  }),
});

const visibility = useDocumentVisibility();
function letGo() {
  hub.present(false);
  hub.want(false);
}
onMounted(() => {
  hub.want(true);
  watch(visibility, (shown) => hub.present(!ended.value && shown === 'visible'), { immediate: true });
  watch(
    () => hub.state.listed && !session.value,
    (gone) => {
      if (!gone || ended.value) return;
      ended.value = true;
      letGo();
    },
    { immediate: true },
  );
});
onBeforeUnmount(letGo);
</script>

<template>
  <main class="h-dvh bg-default">
    <DesktopRunPageWindow
      v-if="session && worker"
      :session="session"
      :worker="worker"
      :page="page"
      resizable
      @real-size="realSize"
    />
    <div v-else-if="ended" class="space-y-3 p-4">
      <p role="status" class="text-sm text-highlighted" data-testid="run-page-outcome">
        {{ outcome ? `This run ended: ${outcome}.` : 'This run ended.' }}
      </p>
      <UButton size="sm" color="neutral" variant="outline" icon="i-lucide-panel-bottom-open" @click="showInLocalRuns">
        Show in Local runs
      </UButton>
    </div>
    <p v-else-if="hub.state.listed" class="p-4 text-sm text-muted">This worker has no test running now.</p>
    <p v-else class="p-4 text-sm text-muted">Connecting to the run…</p>
  </main>
</template>
