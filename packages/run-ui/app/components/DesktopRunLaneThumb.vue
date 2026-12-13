<script setup lang="ts">
/**
 * Desktop shell only: a worker's lane as a small live image, the whole page fitted in it (`DesktopRunLiveImage`'s
 * `fit`), dimmed while the image is not the page as it is now (`laneFrameNow`), or why the hub would not show the lane:
 * a tile of the Runs window (`DesktopRunTile`) and a worker's tab in the Local runs tray (`DesktopRunSession`). It
 * listens for the lane's frames only while it is on screen and the window watches the lane, at the pace it shows them
 * at (`viewPace`: its size times the screen's pixel ratio, and `fps`), told again as it is resized; it only shows the
 * lane, never watches it.
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { viewPace } from '@piwitests/run-model/grid';
import { laneFrameNow } from '@piwitests/run-model/stop';
import type { DesktopLaneFrame } from '../composables/useDesktopRunHub';
import { desktopLaneKey, type DesktopLaneAt, type DesktopLiveImageHandle } from '../utils/run-view';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
  /** The frames a second it shows the page at. */
  fps: number;
  /** What the image is of, for its alternative text. */
  alt: string;
  /** Say nothing over the image before its first frame or when the hub refuses the lane: the place is too small. */
  quiet?: boolean;
}>();

const hub = useDesktopRunHub();
const { t } = useRunUiWords();

const runRef = computed(() => props.session.ref);
const lane = computed(() => props.worker.parallelIndex);
/** Why the hub would not show the lane, the last time the window asked. */
const refused = computed(() => hub.state.laneRefusals[desktopLaneKey(runRef.value, lane.value)] ?? null);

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
  <div ref="box" class="relative min-h-0 overflow-hidden bg-muted" aria-hidden="true">
    <DesktopRunLiveImage ref="liveImage" fit class="absolute inset-0" :alt="alt" :input="null" :dimmed="!current" />
    <template v-if="!quiet">
      <p v-if="refused" class="absolute inset-0 grid place-items-center p-3 text-center text-xs text-muted">
        {{ refused }}
      </p>
      <p v-else-if="!shown" class="absolute inset-0 grid place-items-center p-3 text-center text-xs text-muted">
        {{ t('runui_tileNoFrame') }}
      </p>
    </template>
  </div>
</template>
