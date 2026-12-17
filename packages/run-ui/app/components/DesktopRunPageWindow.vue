<script setup lang="ts">
/**
 * Desktop shell only: a page of a running test in a window of its own (a page window, the dashboard's
 * `/desktop/run-page`), at its real size, or smaller to fit the window, never larger (`desktopPageFit`). In its bar, the
 * worker, where it stands (`tabStatus`) and its test; the page's address and viewport, and the share of its real size it
 * shows at while smaller; and **Real size**, for a host that sizes the window (`realSize`, a page window asked again at
 * the page's viewport). It shows `page`, one of the lane's pages (`HubWorker.pages`, pinned for this window:
 * `pinPage`), or the page its test shows; once that page closes, or its worker leaves the lane, the page the test shows,
 * and its bar says so. The window watches the lane while it shows, and hears its frames while the document shows, at
 * the large frames a second of the Runs window's Settings and the size the page shows at (`viewPace`).
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { viewPace } from '@piwitests/run-model/grid';
import { lanePageName, lanePageSize } from '@piwitests/run-model/pages';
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
import { desktopPageFit, desktopPageWindowAsk, type DesktopPageWindowAsk } from '../utils/runs-window';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
  /** The page the window opened on (`HubWorker.pages`' `page`); null for the page the test shows. */
  page: string | null;
  /** The host sizes the window: **Real size** shows. */
  resizable?: boolean;
}>();
const emit = defineEmits<{ realSize: [ask: DesktopPageWindowAsk] }>();

const hub = useDesktopRunHub();
const words = useRunUiWords();
const { t } = words;
const settings = useRunsWindowSettings();
// The Runs window's image quality, set here or in another window of the app, for every lane watched.
watch(
  () => settings.value.quality,
  (quality) => hub.askLaneQuality(quality),
);

const runRef = computed(() => props.session.ref);
const lane = computed(() => props.worker.parallelIndex);
const name = computed(() => words.say('runs_worker', { number: String(lane.value + 1) }));
const status = computed(() => tabStatus(props.worker));
const statusWords = computed(() => words.say(status.value.message.key, status.value.message.args));
const test = computed(() => (props.worker.test ? testName(props.worker.test) : null));
const refused = computed(() => hub.state.laneRefusals[desktopLaneKey(runRef.value, lane.value)] ?? null);

// ── The page shown ────────────────────────────────────────────────────────────────────────────────────────────────

/** The page the window opened on closed, or its worker left the lane: the window shows the page the test shows. */
const lost = ref(false);
const pinned = computed(() => {
  const pin = hub.lanePin(runRef.value, lane.value);
  return pin && pin.worker === props.worker.worker ? pin.page : null;
});
/** The page shown, as the worker's reporter lists it; null for a reporter that lists none. */
const shownPage = computed(
  () => props.worker.pages?.find((each) => (pinned.value ? each.page === pinned.value : each.shown)) ?? null,
);

onMounted(() => {
  void hub.setLaneWatch(runRef.value, lane.value, true);
  const opened = props.page;
  if (!opened) return;
  const worker = props.worker.worker;
  void hub.pinPage(runRef.value, lane.value, { worker, page: opened });
  watch(
    () => [props.worker.worker, props.worker.pages?.map((each) => each.page).join() ?? null] as const,
    ([now, listed]) => {
      if (lost.value) return;
      if (now !== worker || (listed !== null && !listed.split(',').includes(opened))) {
        lost.value = true;
        void hub.pinPage(runRef.value, lane.value, null);
      }
    },
    { immediate: true },
  );
});

// ── Its size ──────────────────────────────────────────────────────────────────────────────────────────────────────

const room = useTemplateRef<HTMLElement>('room');
const { width: roomWidth, height: roomHeight } = useElementSize(room);
/** The page's viewport: as the reporter lists it, else the size of the last frame. */
const frameSize = ref<{ width: number; height: number } | null>(null);
const viewport = computed(() =>
  shownPage.value?.width && shownPage.value.height
    ? { width: shownPage.value.width, height: shownPage.value.height }
    : frameSize.value,
);
const fit = computed(() => desktopPageFit(viewport.value, { width: roomWidth.value, height: roomHeight.value }));
const sizeText = computed(() => {
  const size = shownPage.value ? lanePageSize(shownPage.value) : null;
  if (!size || !fit.value || fit.value.scale >= 1) return size;
  const percent = new Intl.NumberFormat(words.language, { style: 'percent' }).format(fit.value.scale);
  return t('runui_pageWindowScaled', { size, percent });
});
const imageStyle = computed(() =>
  fit.value ? { width: `${fit.value.width}px`, height: `${fit.value.height}px` } : { width: '100%', height: '100%' },
);

/** Sizes this window to the real size of the page it shows: its own page, else the test's once its own closed. */
function realSize(): void {
  const shownSize = desktopPageWindowAsk(runRef.value, props.worker, lost.value ? null : props.page);
  emit('realSize', { ...shownSize, page: props.page });
}

// ── The frames ────────────────────────────────────────────────────────────────────────────────────────────────────

const liveImage = useTemplateRef<DesktopLiveImageHandle>('liveImage');
const { pixelRatio } = useDevicePixelRatio();
const visibility = useDocumentVisibility();
const pace = computed(() =>
  viewPace(
    fit.value?.width ?? roomWidth.value,
    fit.value?.height ?? roomHeight.value,
    pixelRatio.value,
    settings.value.focusedFps,
  ),
);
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
    frameSize.value = { width: frame.width, height: frame.height };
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
    () => visibility.value === 'visible' && hub.watchesLane(runRef.value, lane.value),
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
  <div class="flex h-full min-h-0 flex-col" data-shot="desktop-page-window">
    <header class="flex h-[41px] shrink-0 items-center gap-2 border-b border-default px-3 text-sm">
      <UIcon
        :name="DESKTOP_RUN_ICONS[status.icon]"
        class="size-4 shrink-0"
        :style="{ color: DESKTOP_TONE_COLORS[status.tone] }"
        :title="statusWords"
      />
      <span class="sr-only">{{ statusWords }}</span>
      <span class="shrink-0 font-semibold text-highlighted">{{ name }}</span>
      <span class="min-w-0 truncate text-xs text-muted">{{ test ?? t('runui_tileIdle') }}</span>
      <span class="flex-1" />
      <span
        v-if="lost"
        class="min-w-0 truncate text-xs text-muted"
        :title="t('runui_pageWindowFollowsTitle')"
        data-testid="page-window-follows"
      >
        {{ t('runui_pageWindowFollows') }}
      </span>
      <span
        v-if="shownPage"
        class="hidden max-w-64 truncate text-xs text-muted sm:inline"
        :title="shownPage.url"
        data-testid="page-window-url"
      >
        {{ lanePageName(shownPage) }}
      </span>
      <span
        v-if="sizeText"
        class="hidden shrink-0 text-xs text-muted tabular-nums min-[480px]:inline"
        data-testid="page-window-size"
      >
        {{ sizeText }}
      </span>
      <UButton
        v-if="resizable"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-scaling"
        class="shrink-0"
        :aria-label="t('runui_pageWindowRealSize')"
        :title="t('runui_pageWindowRealSizeTitle')"
        @click="realSize"
      >
        <span class="hidden min-[420px]:inline">{{ t('runui_pageWindowRealSize') }}</span>
      </UButton>
    </header>
    <div ref="room" class="relative grid min-h-0 flex-1 place-items-center overflow-hidden bg-muted">
      <div :style="imageStyle">
        <DesktopRunLiveImage
          ref="liveImage"
          fit
          :alt="test ?? name"
          :input="null"
          :dimmed="!current"
          :mark="current ? 'live' : shown ? 'running' : null"
        />
      </div>
      <p v-if="refused" class="absolute inset-0 grid place-items-center p-4 text-center text-sm text-muted">
        {{ refused }}
      </p>
      <p v-else-if="!shown" class="absolute inset-0 grid place-items-center p-4 text-center text-sm text-muted">
        {{ t('runui_tileNoFrame') }}
      </p>
    </div>
  </div>
</template>
