<script setup lang="ts">
/**
 * One worker of a run as a tile of the Runs window (`DesktopRunsWindow`): in its bar, its number, where it stands
 * (`tabStatus`, its icon and tone) and its test; under it, its page, the whole page fitted in the tile
 * (`DesktopRunLiveImage`'s `fit`), dimmed while the image is not the page as it is now (`laneFrameNow`), or why the hub
 * would not show the lane. The tile listens for its lane's frames only while it is on screen, at the pace it shows them
 * at (`viewPace`: its image's size times the screen's pixel ratio, and `fps`), told again as it is resized; the window
 * watches the lane, the tile only shows it. A click on the bar or the page shows the worker large (`focus`).
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { viewPace } from '@piwitests/run-model/grid';
import { tabStatus } from '@piwitests/run-model/status';
import { laneFrameNow, testName } from '@piwitests/run-model/stop';
import type { DesktopLaneFrame } from '../composables/useDesktopRunHub';
import {
  DESKTOP_RUN_ICONS,
  DESKTOP_TONE_COLORS,
  desktopLaneKey,
  type DesktopLaneAt,
  type DesktopLiveImageHandle,
} from '../utils/run-view';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
  /** The frames a second the tile shows its page at. */
  fps: number;
}>();
const emit = defineEmits<{ focus: [] }>();

const hub = useDesktopRunHub();
const words = useRunUiWords();
const { t } = words;

const runRef = computed(() => props.session.ref);
const lane = computed(() => props.worker.parallelIndex);
const number = computed(() => String(lane.value + 1));
const name = computed(() => words.say('runs_worker', { number: number.value }));
const status = computed(() => tabStatus(props.worker));
const statusWords = computed(() => words.say(status.value.message.key, status.value.message.args));
const test = computed(() => (props.worker.test ? testName(props.worker.test) : null));
/** Why the hub would not show the lane, the last time the window asked. */
const refused = computed(() => hub.state.laneRefusals[desktopLaneKey(runRef.value, lane.value)] ?? null);

// ── The frames ────────────────────────────────────────────────────────────────────────────────────────────────────

const box = useTemplateRef<HTMLElement>('box');
const liveImage = useTemplateRef<DesktopLiveImageHandle>('liveImage');
const onScreen = useElementVisibility(box);
const { width, height } = useElementSize(box);
const { pixelRatio } = useDevicePixelRatio();
const pace = computed(() => viewPace(width.value, height.value, pixelRatio.value, props.fps));
/** Where the image shown stands: the worker that sent it, its test, its stop, and the view of the lane it came in. */
const shown = ref<(DesktopLaneAt & { view: number }) | null>(null);
const current = computed(
  () =>
    !!shown.value &&
    shown.value.view === hub.laneView(runRef.value, lane.value) &&
    laneFrameNow(shown.value, props.worker),
);

function heard(frame: DesktopLaneFrame, view: number): void {
  if ('refused' in frame) {
    liveImage.value?.drop();
    return;
  }
  const at: DesktopLaneAt = { worker: frame.worker, test: frame.test, since: frame.since };
  liveImage.value?.draw(frame, () => {
    shown.value = { ...at, view };
  });
}

let unlisten: (() => void) | null = null;
function listen(on: boolean): void {
  if (on && !unlisten) unlisten = hub.onLaneFrame(runRef.value, lane.value, heard, pace.value);
  else if (!on && unlisten) {
    unlisten();
    unlisten = null;
  }
}

onMounted(() => {
  watch(
    () => onScreen.value && hub.watchesLane(runRef.value, lane.value),
    (on) => listen(on),
    { immediate: true, flush: 'post' },
  );
});
watch(pace, (next) => {
  if (unlisten) hub.paceLane(runRef.value, lane.value, heard, next);
});
onBeforeUnmount(() => listen(false));
</script>

<template>
  <article
    class="flex min-h-0 flex-col overflow-hidden rounded-md border border-default bg-default"
    :data-lane="lane"
    data-testid="runs-window-tile"
  >
    <button
      type="button"
      class="flex min-w-0 items-center gap-2 border-b border-default px-2 py-1.5 text-left hover:bg-elevated/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      :aria-label="t('runui_runsWindowShowLarge', { number })"
      :title="test ? `${statusWords} · ${test}` : statusWords"
      @click="emit('focus')"
    >
      <UIcon
        :name="DESKTOP_RUN_ICONS[status.icon]"
        class="size-4 shrink-0"
        :style="{ color: DESKTOP_TONE_COLORS[status.tone] }"
        aria-hidden="true"
      />
      <span class="shrink-0 text-sm font-semibold text-highlighted">{{ name }}</span>
      <span class="min-w-0 truncate text-xs text-muted">{{ test ?? t('runui_tileIdle') }}</span>
    </button>
    <div ref="box" class="relative min-h-0 flex-1 cursor-pointer bg-muted" aria-hidden="true" @click="emit('focus')">
      <DesktopRunLiveImage
        ref="liveImage"
        fit
        class="absolute inset-0"
        :alt="test ?? name"
        :input="null"
        :dimmed="!current"
      />
      <p v-if="refused" class="absolute inset-0 grid place-items-center p-3 text-center text-xs text-muted">
        {{ refused }}
      </p>
      <p v-else-if="!shown" class="absolute inset-0 grid place-items-center p-3 text-center text-xs text-muted">
        {{ t('runui_tileNoFrame') }}
      </p>
    </div>
  </article>
</template>
