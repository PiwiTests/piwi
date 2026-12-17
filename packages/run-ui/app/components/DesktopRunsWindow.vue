<script setup lang="ts">
/**
 * The Runs window: a whole run the shell started, live, as its hub tells it, for the host's page that frames it (the
 * dashboard's `/desktop/runs`, which holds the stream). Over it, the run shown (`desktopShownRun`: the one the person
 * picks in **Run**, or the page names in `chosen`, while the hub has it, else the newest live run, else the one shown
 * last, which ended, saying how it came out), its **Stop** while it runs, which the hub asks of the window that started
 * it, and **Settings** (`DesktopRunsWindowSettings`). Under it, its workers as tiles (`DesktopRunTile`), in the columns
 * that show them largest (`gridColumns`), each at the tiles' frames a second. A click on one, or on its row of the
 * timeline, shows that worker large as the Local runs tray shows a worker (`DesktopRunWorker`, its lane at the large
 * frames a second), the others as small tiles beside it, until **All workers**; a stop of the run shown shows its worker
 * large while every worker shows as a tile, and a test that waits for a person (`HubWorker.person`) shows its worker
 * large whatever shows. Under them, the run's timeline (`DesktopRunTimeline`). Beside them, what the host puts in the
 * `aside` slot (the dashboard's Tests panel). The window watches
 * every lane its run had since it showed it, and no other run's.
 */
import { canStopRun, type HubSession } from '@piwitests/core/run-hub';
import { FOCUSED_LANE_PACE } from '@piwitests/core/run-view';
import { gridColumns } from '@piwitests/run-model/grid';
import { progressWords } from '@piwitests/run-model/outcome';
import { desktopLaneKey, desktopRunName } from '../utils/run-view';
import { desktopShownRun } from '../utils/runs-window';
import type { RunUiPlainKey } from '../utils/run-ui-words';

const props = defineProps<{
  /** The run the page names (`?ref=`): shown while the hub has it, as one the person picked. */
  chosen?: string | null;
  /** The host opens the window as each run begins: its Settings say whether. */
  opensOnRun?: boolean;
}>();
const emit = defineEmits<{ announce: [text: string] }>();

const hub = useDesktopRunHub();
const words = useRunUiWords();
const { t } = words;
const settings = useRunsWindowSettings();
// The Runs window's image quality, set here or in another window of the app, for every lane watched.
watch(
  () => settings.value.quality,
  (quality) => hub.askLaneQuality(quality),
);

// ── The run shown ─────────────────────────────────────────────────────────────────────────────────────────────────

const sessions = computed(() => Object.values(hub.state.sessions) as HubSession[]);
/** The run the person picked, or the page named. */
const picked = ref<string | null>(props.chosen ?? null);
watch(
  () => props.chosen,
  (chosen) => {
    if (chosen) picked.value = chosen;
  },
);
/** The run shown last, and its name, kept once it ended. */
const last = ref<string | null>(null);
const lastName = ref<string | null>(null);
const shownRef = computed(() => desktopShownRun(sessions.value, picked.value, last.value));
const session = computed(() => (shownRef.value ? (hub.state.sessions[shownRef.value] ?? null) : null));
watch(
  [shownRef, session],
  ([ref, shown]) => {
    if (ref) last.value = ref;
    if (shown) lastName.value = desktopRunName(shown, words);
  },
  { immediate: true },
);

/** The runs **Run** offers: the live ones, newest first, and the one shown, which ended. */
const runItems = computed(() => {
  const live = sessions.value
    .filter((each) => !each.ended)
    .sort((a, b) => (b.started ?? 0) - (a.started ?? 0))
    .map((each) => ({ label: desktopRunName(each, words), value: each.ref }));
  const ref = shownRef.value;
  if (ref && !live.some((item) => item.value === ref)) live.push({ label: lastName.value ?? ref, value: ref });
  return live;
});
const runModel = computed({
  get: () => shownRef.value ?? undefined,
  set: (ref: string | undefined) => {
    picked.value = ref ?? null;
  },
});

/** The words of how a run ends. */
const END_WORDS: Record<string, RunUiPlainKey> = {
  passed: 'runui_resultPassed',
  failed: 'runui_resultFailed',
  timedout: 'runui_resultFailed',
  interrupted: 'runui_resultInterrupted',
};
/** The run shown ended: what the window says of it, as its process counted it. */
const endedText = computed(() => {
  const ref = shownRef.value;
  if (!ref || session.value) return null;
  const progress = hub.state.endedProgress[ref];
  if (!progress) return t('runui_runsWindowEnded');
  const end = END_WORDS[progress.status];
  const outcome = [...(end ? [t(end)] : []), ...progressWords(progress, words.run)].join(' · ');
  return t('runui_runsWindowEndedOutcome', { outcome });
});

// ── Its workers ───────────────────────────────────────────────────────────────────────────────────────────────────

const workers = computed(() => [...(session.value?.workers ?? [])].sort((a, b) => a.parallelIndex - b.parallelIndex));
/** The lanes the window watches, and of which run. */
let watching: { ref: string; lanes: Set<number> } | null = null;
/**
 * Watches each of `lanes` of the run `ref`, and stops watching another run's: a lane already asked is asked again only
 * when it is off and the hub did not refuse it, as after the person turned Watch off in the large view.
 */
function watchLanes(ref: string | null, lanes: readonly number[]): void {
  if (watching && watching.ref !== ref) {
    for (const lane of watching.lanes) void hub.setLaneWatch(watching.ref, lane, false);
    watching = null;
  }
  if (!ref) return;
  watching ??= { ref, lanes: new Set() };
  for (const lane of lanes) {
    const refused = !!hub.state.laneRefusals[desktopLaneKey(ref, lane)];
    if (watching.lanes.has(lane) && (refused || hub.watchesLane(ref, lane))) continue;
    watching.lanes.add(lane);
    void hub.setLaneWatch(ref, lane, true);
  }
}

/** The lane of the worker shown large; null while every worker shows as a tile. */
const focused = ref<number | null>(null);
onMounted(() => {
  // Back on the grid, every tile watches its lane again.
  watch(
    () => [shownRef.value, workers.value.map((worker) => worker.parallelIndex).join(), focused.value === null] as const,
    ([ref]) =>
      watchLanes(
        ref,
        workers.value.map((worker) => worker.parallelIndex),
      ),
    { immediate: true },
  );
});
onBeforeUnmount(() => watchLanes(null, []));
watch(shownRef, () => (focused.value = null));
const focusedWorker = computed(() => workers.value.find((worker) => worker.parallelIndex === focused.value) ?? null);
const others = computed(() => workers.value.filter((worker) => worker !== focusedWorker.value));
const focusedPace = computed(() => ({ ...FOCUSED_LANE_PACE, fps: settings.value.focusedFps }));

onMounted(() => {
  const off = hub.onStop((stopped, worker) => {
    if (stopped.ref === shownRef.value && focused.value === null) focused.value = worker.parallelIndex;
  });
  // A test that waits for a person comes forward, whichever worker shows large.
  const offPerson = hub.onPerson((waiting, worker) => {
    if (waiting.ref !== shownRef.value || !worker.person) return;
    focused.value = worker.parallelIndex;
    emit('announce', t('runui_personWaits', { text: worker.person.text }));
  });
  onBeforeUnmount(() => {
    off();
    offPerson();
  });
});

/** The space the tiles share, and the columns that show them largest there. */
const grid = useTemplateRef<HTMLElement>('grid');
const { width: gridWidth, height: gridHeight } = useElementSize(grid);
/** The bar over each tile's page and the gap between two tiles, in CSS pixels, as the grid draws them. */
const TILE_BAR_PX = 33;
const TILE_GAP_PX = 8;
const columns = computed(() =>
  gridColumns(workers.value.length, gridWidth.value, gridHeight.value, { bar: TILE_BAR_PX, gap: TILE_GAP_PX }),
);
/** The rows share the height, each tall enough to read its tile: past that, the grid scrolls. */
const gridStyle = computed(() => ({
  gridTemplateColumns: `repeat(${columns.value}, minmax(0, 1fr))`,
  gridTemplateRows: `repeat(${Math.max(1, Math.ceil(workers.value.length / columns.value))}, minmax(10rem, 1fr))`,
}));

// ── Its controls ──────────────────────────────────────────────────────────────────────────────────────────────────

const settingsOpen = ref(false);
/** Stop was asked of the run shown: the button waits until another run shows. */
const stopAsked = ref(false);
watch(shownRef, () => (stopAsked.value = false));
async function stop(): Promise<void> {
  const ref = shownRef.value;
  if (!ref || stopAsked.value) return;
  stopAsked.value = true;
  const answer = await hub.command({ type: 'stop', ref });
  if (!answer.ok) {
    stopAsked.value = false;
    emit('announce', answer.message);
  }
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col" data-testid="runs-window">
    <header class="flex flex-wrap items-center gap-2 border-b border-default px-3 py-2">
      <USelect
        v-if="runItems.length > 1"
        v-model="runModel"
        class="min-w-48 max-w-full"
        size="sm"
        :items="runItems"
        :aria-label="t('runui_runsWindowRun')"
      />
      <h1 v-else-if="shownRef" class="min-w-0 truncate text-sm font-semibold text-highlighted">
        {{ runItems[0]?.label ?? lastName }}
      </h1>
      <span class="flex-1" />
      <UButton
        v-if="focusedWorker"
        size="sm"
        color="neutral"
        variant="outline"
        icon="i-lucide-layout-grid"
        @click="focused = null"
      >
        {{ t('runui_runsWindowAllWorkers') }}
      </UButton>
      <UButton
        v-if="session && canStopRun(session)"
        size="sm"
        color="neutral"
        variant="outline"
        icon="i-lucide-square"
        :aria-disabled="stopAsked || undefined"
        :class="stopAsked ? 'opacity-50' : ''"
        @click="stop"
      >
        {{ t('runui_runStop') }}
      </UButton>
      <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-settings" @click="settingsOpen = true">
        {{ t('runui_runsWindowSettings') }}
      </UButton>
    </header>

    <div class="flex min-h-0 flex-1 flex-col lg:flex-row">
      <slot name="aside" />
      <div class="flex min-h-0 min-w-0 flex-1 flex-col">
        <div class="flex min-h-0 flex-1 flex-col p-2">
          <template v-if="session">
            <p v-if="!workers.length" class="p-2 text-sm text-muted">{{ t('runui_sessionStartingWorker') }}</p>
            <div v-else-if="focusedWorker" class="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
              <div class="min-h-0 flex-1 overflow-y-auto rounded-md border border-default">
                <DesktopRunWorker
                  :key="`${session.ref}:${focusedWorker.parallelIndex}`"
                  :session="session"
                  :worker="focusedWorker"
                  :lane-pace="focusedPace"
                  @announce="emit('announce', $event)"
                />
              </div>
              <div
                v-if="others.length"
                class="flex shrink-0 gap-2 overflow-x-auto lg:w-72 lg:flex-col lg:overflow-x-hidden lg:overflow-y-auto"
                role="list"
                :aria-label="t('runui_runsWindowWorkersLabel')"
              >
                <DesktopRunTile
                  v-for="worker in others"
                  :key="`${session.ref}:${worker.parallelIndex}`"
                  role="listitem"
                  class="h-44 w-64 shrink-0 lg:w-full"
                  :session="session"
                  :worker="worker"
                  :fps="settings.tileFps"
                  @focus="focused = worker.parallelIndex"
                />
              </div>
            </div>
            <div
              v-else
              ref="grid"
              class="grid min-h-0 flex-1 gap-2 overflow-y-auto"
              role="list"
              :aria-label="t('runui_runsWindowWorkersLabel')"
              :style="gridStyle"
            >
              <DesktopRunTile
                v-for="worker in workers"
                :key="`${session.ref}:${worker.parallelIndex}`"
                role="listitem"
                :session="session"
                :worker="worker"
                :fps="settings.tileFps"
                @focus="focused = worker.parallelIndex"
              />
            </div>
          </template>
          <p v-else-if="endedText" role="status" class="p-2 text-sm text-highlighted" data-testid="runs-window-ended">
            {{ endedText }}
          </p>
          <p v-else-if="hub.state.listed" class="p-2 text-sm text-muted">{{ t('runui_runsWindowNone') }}</p>
          <p v-else class="p-2 text-sm text-muted">{{ t('runui_runsWindowConnecting') }}</p>
        </div>

        <div v-if="shownRef" class="max-h-56 shrink-0 overflow-y-auto border-t border-default px-3 py-2">
          <DesktopRunTimeline
            :attempts="hub.state.attempts[shownRef] ?? null"
            :focused="focused"
            @focus="focused = $event"
          />
        </div>
      </div>
    </div>

    <DesktopRunsWindowSettings v-model:open="settingsOpen" :opens-on-run="opensOnRun" />
  </div>
</template>
