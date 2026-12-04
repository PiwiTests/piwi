<script setup lang="ts">
/**
 * The trace view's page pane: the selected action's page as the trace captured it, as a **Screenshot**, its **DOM**
 * (rendered read-only, nothing of the page run) or its **Accessibility tree**, **Before** it, at its input (**Action**)
 * or **After** it; or the execution's **Video**, seeked to the action's start or end. At its input, the screenshot marks the element the action acted on and the point it clicked. **Pick
 * a locator** opens the picker on the DOM shown; **Open in a new tab** opens the page or the screenshot alone; **Copy
 * tree** copies the tree. While another action is previewed (its row under the pointer), the pane shows that action's
 * page and names it. Above the page: its address at the moment shown and, in a trace of several pages, the pages open
 * then by browser context, the action's own marked; another page selects its last action by then (`select`). The DOM
 * finds and outlines the locator `locate` names (`located`), and the pane says whether it shows one to look in
 * (`locatable`). From `sm` up the page fills the pane's height, which the parent sets; on a phone it is 28rem high.
 */
import type { SnapshotPhase } from '@piwitests/core/live-inspect';
import type { TraceModel, TraceModelAction } from '~~/types/api';
import type { SnapshotDocument, TracePageView, TraceSource, TraceVideo } from '~/utils/trace-source';
import type { DomSnapshotMoment } from '~/composables/useDomSnapshot';
import type { LightboxImage } from '~/utils/lightbox';
import { snapshotTabDocument } from '~/utils/snapshot-tab';
import type { Locatable, LocateAnswer, LocateRequest } from '~/utils/snapshot-locator';
import { actionUrl, momentOf, openPagesAt, shortUrl, type OpenPage } from '~/utils/trace-pages';

const props = defineProps<{
  source: TraceSource;
  /** The execution whose trace it is, which the picker reads its page from; none for a trace read in the browser. */
  testRunsCaseId: number | null;
  /** The action whose page is shown: the selected one, or the one previewed. */
  action: TraceModelAction | null;
  /** Whether `action` is previewed rather than selected. */
  previewing?: boolean;
  /** The moment chosen: the page shows it when the action has it, else the nearest moment it has. */
  phase: SnapshotPhase;
  /** The views the trace holds anything for, in the order they are offered; none for a trace recorded without them. */
  views: readonly TracePageView[];
  /** The view chosen; the DOM, else the first view the trace holds, when none is or the trace holds none of it. */
  view?: TracePageView | null;
  /** The video the execution recorded, which the `video` view plays. */
  video?: TraceVideo | null;
  /** The page's viewport as the trace recorded it; the frame fills the stage when unknown. */
  viewport: { width: number; height: number } | null;
  /** The trace's pages, contexts, actions and events: the page's address and the pages open beside it read from them. */
  model?: Pick<TraceModel, 'pages' | 'contexts' | 'actions' | 'events'> | null;
  /** The locator to find and outline in the DOM shown; none takes the outlines off. */
  locate?: LocateRequest | null;
}>();

const emit = defineEmits<{
  'update:phase': [phase: SnapshotPhase];
  'update:view': [view: TracePageView];
  /** Another open page was chosen: the action to select to show it. */
  select: [actionId: string];
  /** What the DOM shown found for `locate`; null while it has not answered, or with nothing asked. */
  located: [answer: LocateAnswer | null];
  /** Whether the pane shows a DOM to find a locator in, and why not. */
  locatable: [locatable: Locatable];
}>();

const VIEW_LABELS: Record<TracePageView, string> = {
  screenshot: 'Screenshot',
  dom: 'DOM',
  aria: 'Accessibility tree',
  video: 'Video',
};
const NOUNS: Record<TracePageView, string> = {
  screenshot: 'screenshot',
  dom: 'page',
  aria: 'accessibility tree',
  video: 'video',
};
/**
 * The trace's first page, which the execution's video films: one video per page is attached under the same name, and
 * its clock is the first page's.
 */
const videoPage = computed(() => {
  const pages = props.model?.pages ?? [];
  return pages.length > 1 ? [...pages].sort((a, b) => a.firstSeen - b.firstSeen)[0]!.id : null;
});
/** Whether the video films the action's page: always in a trace of one page. */
const videoShowsAction = computed(
  () => !videoPage.value || !props.action?.pageId || props.action.pageId === videoPage.value,
);
/** How the picker names the moment, before the action's title. */
const PICKER_WORDS: Record<SnapshotPhase, string> = { before: 'before', action: 'at the input of', after: 'after' };
const MOMENT_WORDS: Record<SnapshotPhase, string> = {
  before: 'before this action',
  action: 'at this action’s input',
  after: 'after this action',
};
/** The moments shown in place of a moment the action lacks, nearest first. */
const NEAREST: Record<SnapshotPhase, SnapshotPhase[]> = {
  before: ['action', 'after'],
  action: ['after', 'before'],
  after: ['action', 'before'],
};

/** The view shown: the one chosen when the trace holds it, else the DOM, else the first view it holds. */
const view = computed<TracePageView>(() => {
  if (props.view && props.views.includes(props.view)) return props.view;
  return props.views.includes('dom') ? 'dom' : (props.views[0] ?? 'dom');
});

/** The moments the selected action has something of in the view shown. */
const available = computed<SnapshotPhase[]>(() => {
  const has = props.action?.has;
  if (!has) return [];
  // The video shows the page as the action starts (`before`) and, once it ended, as it ends (`after`): it has no input
  // moment of its own.
  if (view.value === 'video') {
    if (!props.video || !videoShowsAction.value) return [];
    return props.action?.end != null ? ['before', 'after'] : ['before'];
  }
  if (view.value === 'screenshot') return has.screen;
  if (view.value === 'aria') return has.aria;
  return has.dom;
});
/** The moment shown: the one chosen when the action has it in this view, else the nearest it has. */
const shown = computed<SnapshotPhase>(() => {
  const list = available.value;
  if (list.includes(props.phase)) return props.phase;
  return NEAREST[props.phase].find((phase) => list.includes(phase)) ?? props.phase;
});

const document = ref<SnapshotDocument | null>(null);
const screenshot = ref<string | null>(null);
const tree = ref<string | null>(null);
const loading = ref(false);
const failed = ref(false);

// The latest request wins: a slower answer for an action, a moment or a view left since is dropped. A page at a
// moment never changes, so a new source alone (a running test's trace that grew) keeps the page shown.
let asked = 0;
watch(
  () => [props.source, props.action?.id, shown.value, view.value, available.value.includes(shown.value)] as const,
  async ([source, id, phase, kind, offered], before) => {
    const same = before && before[1] === id && before[2] === phase && before[3] === kind && before[4] === offered;
    if (same && !failed.value && (document.value || screenshot.value || tree.value)) return;
    const ask = ++asked;
    document.value = null;
    screenshot.value = null;
    tree.value = null;
    failed.value = false;
    loading.value = false;
    if (!id || !available.value.includes(phase) || kind === 'video') return;
    loading.value = true;
    try {
      if (kind === 'dom') {
        const answer = await source.snapshotDocument(id, phase);
        if (ask === asked) document.value = answer;
      } else if (kind === 'screenshot') {
        const answer = await source.screenshot(id, phase);
        if (ask === asked) screenshot.value = answer;
      } else {
        const answer = await source.ariaTree(id, phase);
        if (ask === asked) tree.value = answer;
      }
    } catch {
      if (ask === asked) failed.value = true;
    } finally {
      if (ask === asked) loading.value = false;
    }
  },
  { immediate: true },
);

/** A screenshot whose image did not load reads as one that could not be loaded. */
function screenshotFailed(): void {
  screenshot.value = null;
  failed.value = true;
}

// ── Where the action acted, over its screenshot at its input ─────────────────
/** The shown screenshot's own size, once it loaded. */
const imageSize = ref<{ width: number; height: number } | null>(null);
watch(screenshot, () => (imageSize.value = null));
function screenshotLoaded(event: Event): void {
  const image = event.target as HTMLImageElement;
  imageSize.value = { width: image.naturalWidth, height: image.naturalHeight };
}
const percent = (value: number, of: number) => `${(value / of) * 100}%`;
/**
 * The box of the element the action acted on and the point it clicked, placed over the screenshot at its input, in
 * percent of the viewport: only when the screenshot is of a viewport of the shape the trace recorded.
 */
const targetMarks = computed(() => {
  const target = props.action?.target;
  const vp = target?.viewport ?? props.viewport;
  const size = imageSize.value;
  if (view.value !== 'screenshot' || shown.value !== 'action' || !target || !vp || !size) return null;
  if (Math.abs(size.width / size.height - vp.width / vp.height) > 0.02) return null;
  const { box, point } = target;
  return {
    box: box
      ? {
          left: percent(box.x, vp.width),
          top: percent(box.y, vp.height),
          width: percent(box.width, vp.width),
          height: percent(box.height, vp.height),
        }
      : null,
    point: point ? { left: percent(point.x, vp.width), top: percent(point.y, vp.height) } : null,
  };
});

// ── The execution's video, seeked to the moment shown ────────────────────────
const videoEl = ref<HTMLVideoElement | null>(null);
/** Where the moment shown is in the video, in seconds, before its start when negative; null without a video or an action. */
const videoAt = computed<number | null>(() => {
  if (view.value !== 'video' || !props.video || !props.action) return null;
  return (momentOf(props.action, shown.value) - props.video.startMs) / 1000;
});
/** The video's length, once it is known: a moment past it shows its last frame, and says so. */
const videoLength = ref<number | null>(null);
watch(
  () => props.video?.src,
  () => (videoLength.value = null),
);
function readVideoLength(): void {
  const duration = videoEl.value?.duration;
  videoLength.value = duration !== undefined && Number.isFinite(duration) ? duration : null;
}
/** The selected action's moment the video was last seeked to: a playing video stays where it plays until it changes. */
let seekedFor: string | null = null;
/**
 * Seek the video to the moment shown, and pause it there. A playing video is left playing while another action is
 * previewed, and when the preview ends on the moment it was seeked to; `force` seeks it all the same.
 */
function seekVideo(force = false): void {
  const el = videoEl.value;
  // Before its metadata the video has no time to seek to: `loadedmetadata` seeks it then.
  if (!el || videoAt.value === null || el.readyState < 1) return;
  const moment = `${props.action?.id}@${shown.value}`;
  if (!force && !el.paused && (props.previewing || moment === seekedFor)) return;
  if (!props.previewing) seekedFor = moment;
  readVideoLength();
  el.pause();
  const at = Math.max(0, videoAt.value);
  el.currentTime = videoLength.value === null ? at : Math.min(at, videoLength.value);
}
watch(
  () => [videoAt.value, shown.value, props.action?.id] as const,
  () => seekVideo(),
  { flush: 'post' },
);
function videoFailed(): void {
  failed.value = true;
}
/** `0:04.2`: a moment in the video, as its controls show it, to a tenth of a second. */
function videoTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${(seconds - minutes * 60).toFixed(1).padStart(4, '0')}`;
}
const videoNote = computed(() => {
  const at = videoAt.value;
  if (at === null) return null;
  const moment = shown.value === 'after' ? 'this action ended' : 'this action started';
  if (at < 0) return `The video starts after ${moment}: it shows its first frame.`;
  if (videoLength.value !== null && at > videoLength.value) {
    return `The video ends before ${moment}: it shows its last frame, at ${videoTime(videoLength.value)}.`;
  }
  return `At ${videoTime(at)} in the video, as ${moment}.`;
});

// ── The page's address and the pages open beside it ─────────────────────────
const url = computed(() => (props.model && props.action ? actionUrl(props.model, props.action, shown.value) : null));
/** The pages open at the moment shown, by browser context: listed only for a trace of several pages. */
const openPages = computed(() => {
  const { model, action } = props;
  if (!model || !action || model.pages.length < 2) return [];
  return openPagesAt(model, momentOf(action, shown.value), action.pageId);
});
function pageTitle(page: OpenPage): string {
  const parts = [page.url ?? 'No address recorded'];
  if (page.openerNumber) parts.push(`opened by Page ${page.openerNumber}`);
  if (page.current) parts.push('the page this action ran in');
  else if (page.actionId) parts.push('select its last action by then');
  else parts.push('no action of the trace names it');
  return parts.join(' · ');
}

const shownTitle = computed(
  () => `The ${NOUNS[view.value]} ${MOMENT_WORDS[shown.value]}: ${props.action?.title ?? 'the action'}`,
);
const empty = computed(() => {
  if (!props.views.length) return 'The trace was recorded without snapshots or screenshots, so it holds no page.';
  if (failed.value) return `The ${NOUNS[view.value]} could not be loaded.`;
  if (view.value === 'video' && props.video && props.action && !videoShowsAction.value) {
    return 'The video films the test’s first page, not the page this action ran in.';
  }
  if (tree.value === '') return `The page ${MOMENT_WORDS[shown.value]} held no accessible element.`;
  return `The trace captured no ${NOUNS[view.value]} ${MOMENT_WORDS[shown.value]}.`;
});

const locatable = computed<Locatable>(() => {
  if (view.value === 'dom') return document.value ? 'dom' : loading.value ? 'loading' : 'none';
  return props.views.includes('dom') && !!props.action?.has.dom.length ? 'other-view' : 'none';
});
watch(locatable, (state) => emit('locatable', state), { immediate: true });
onBeforeUnmount(() => emit('locatable', 'none'));

const lightbox = ref<number | null>(null);
const lightboxImages = computed<LightboxImage[]>(() =>
  screenshot.value ? [{ src: screenshot.value, name: shownTitle.value, step: props.action?.title ?? null }] : [],
);

// ── Actions ──────────────────────────────────────────────────────────────────
const picking = ref(false);
const pickAt = computed<DomSnapshotMoment | null>(() =>
  props.testRunsCaseId != null && props.action && document.value
    ? { callId: props.action.id, phase: shown.value, exact: true }
    : null,
);

/** An inline document opens from a URL of its own, let go when the next one is made or the pane goes. */
let inlineUrl: string | null = null;
function letInlineGo(): void {
  if (inlineUrl) URL.revokeObjectURL(inlineUrl);
  inlineUrl = null;
}
onBeforeUnmount(letInlineGo);

const { openWindow } = useDesktopWindow();
/** The page served alone in a tab: read-only, without the locator tool its pane runs. */
function readonlyUrl(url: string): string {
  return url.replace(/([?&]mode=)locate(?=&|$)/, '$1readonly');
}
const openable = computed(() =>
  view.value === 'dom' ? !!document.value : view.value === 'screenshot' && !!screenshot.value,
);
function openInNewTab(): void {
  const doc = view.value === 'dom' ? document.value : null;
  if (doc && 'html' in doc) {
    letInlineGo();
    const tab = snapshotTabDocument(doc.html, shownTitle.value);
    inlineUrl = URL.createObjectURL(new Blob([tab], { type: 'text/html;charset=utf-8' }));
    window.open(inlineUrl, '_blank', 'noopener');
    return;
  }
  const url = doc ? readonlyUrl(doc.url) : view.value === 'screenshot' ? screenshot.value : null;
  if (url) void openWindow(url);
}

const { copy, copied } = useCopy();
</script>

<template>
  <div class="flex flex-col" data-shot="trace-action-page">
    <div class="flex flex-wrap items-center gap-2 border-b border-default px-2 py-1.5">
      <h2 class="text-sm font-semibold text-highlighted">Page</h2>
      <div
        v-if="views.length > 1"
        role="group"
        aria-label="View"
        class="inline-flex shrink-0 rounded-lg border border-default bg-elevated/40 p-0.5"
      >
        <button
          v-for="option in views"
          :key="option"
          type="button"
          class="rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors"
          :class="view === option ? SEGMENTED_SELECTED_CLASS : 'text-muted hover:text-highlighted'"
          :aria-pressed="view === option"
          @click="emit('update:view', option)"
        >
          {{ VIEW_LABELS[option] }}
        </button>
      </div>
      <p
        v-if="previewing && action"
        class="min-w-0 flex-1 basis-0 truncate text-xs text-muted"
        :title="action.title"
        data-testid="trace-page-preview"
      >
        Previewing {{ action.title }}
      </p>
      <SnapshotMomentControl
        v-if="views.length"
        class="sm:ml-auto"
        :model-value="shown"
        :available="available"
        :what="`The ${NOUNS[view]}`"
        @update:model-value="emit('update:phase', $event)"
      />
    </div>
    <div class="space-y-2 p-2 sm:flex sm:min-h-0 sm:flex-1 sm:flex-col sm:gap-2 sm:space-y-0">
      <div
        v-if="openPages.length"
        role="group"
        aria-label="Pages open at this moment"
        class="flex flex-wrap items-center gap-x-4 gap-y-2"
        data-testid="trace-open-pages"
      >
        <div
          v-for="context in openPages"
          :key="context.number"
          class="flex min-w-0 flex-wrap items-center gap-2"
          :data-context="context.number"
        >
          <span class="text-xs text-muted">
            Context {{ context.number }}<template v-if="context.browser"> · {{ context.browser }}</template>
          </span>
          <div class="inline-flex min-w-0 flex-wrap rounded-lg border border-default bg-elevated/40 p-0.5">
            <button
              v-for="page in context.pages"
              :key="page.id"
              type="button"
              class="inline-flex min-w-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs whitespace-nowrap transition-colors disabled:cursor-not-allowed"
              :class="page.current ? SEGMENTED_SELECTED_CLASS : 'text-muted enabled:hover:text-highlighted'"
              :aria-current="page.current ? 'true' : undefined"
              :disabled="!page.current && !page.actionId"
              :title="pageTitle(page)"
              @click="!page.current && page.actionId && emit('select', page.actionId)"
            >
              <span class="font-medium">Page {{ page.number }}</span>
              <span v-if="page.url" class="max-w-40 truncate">{{ shortUrl(page.url) }}</span>
            </button>
          </div>
        </div>
      </div>
      <div v-if="url || pickAt || openable || tree" class="flex flex-wrap items-center gap-2">
        <p
          v-if="url"
          class="min-w-0 flex-1 basis-64 truncate rounded-md border border-default bg-elevated/40 px-2.5 py-1 font-mono text-xs text-highlighted"
          :title="url"
          data-testid="trace-page-url"
        >
          <span class="sr-only">Address: </span>{{ url }}
        </p>
        <UButton
          v-if="pickAt"
          size="xs"
          color="neutral"
          variant="outline"
          label="Pick a locator"
          title="Click an element of this page to get the locators that target it"
          @click="picking = true"
        />
        <UButton
          v-if="view === 'screenshot' && screenshot"
          size="xs"
          color="neutral"
          variant="outline"
          label="View larger"
          title="Open the screenshot larger, with what it shows"
          @click="lightbox = 0"
        />
        <UButton
          v-if="openable"
          size="xs"
          color="neutral"
          variant="outline"
          label="Open in a new tab"
          :title="`Open the ${NOUNS[view]} alone in a new tab`"
          @click="openInNewTab"
        />
        <UButton
          v-if="tree"
          size="xs"
          color="neutral"
          variant="outline"
          :label="copied ? 'Copied' : 'Copy tree'"
          :icon="copied ? 'i-lucide-check' : undefined"
          @click="copy(tree, { toast: 'Accessibility tree copied' })"
        />
      </div>
      <DomSnapshotFrame
        v-if="view === 'dom' && document"
        :key="'url' in document ? document.url : document.html.length"
        :frame-src="'url' in document ? document.url : undefined"
        :src-doc="'html' in document ? document.html : undefined"
        :viewport="viewport"
        :title="shownTitle"
        :locate="locate"
        stage-class="max-sm:h-[28rem] sm:min-h-0 sm:flex-1"
        @located="emit('located', $event)"
      />
      <template v-else-if="view === 'screenshot' && screenshot">
        <div
          class="flex items-center justify-center overflow-hidden rounded-md border border-default bg-elevated/40 sm:min-h-0 sm:flex-1 sm:[container-type:size]"
        >
          <div class="relative w-full sm:w-auto sm:max-w-full">
            <img
              :src="screenshot"
              :alt="shownTitle"
              class="block w-full cursor-zoom-in sm:max-h-[calc(100cqh-2px)] sm:w-auto sm:max-w-full"
              @click="lightbox = 0"
              @load="screenshotLoaded"
              @error="screenshotFailed"
            />
            <div
              v-if="targetMarks"
              class="pointer-events-none absolute inset-0 overflow-hidden"
              data-testid="trace-screenshot-target"
            >
              <div
                v-if="targetMarks.box"
                class="absolute rounded-sm border-2 border-sky-500 bg-sky-500/20 shadow-[0_0_0_3px_rgb(14_165_233/0.35)]"
                :style="targetMarks.box"
                data-testid="trace-screenshot-target-box"
              />
              <div
                v-if="targetMarks.point"
                class="absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-sky-500 shadow-[0_0_0_1px_#0369a1]"
                :style="targetMarks.point"
                data-testid="trace-screenshot-target-point"
              />
            </div>
          </div>
        </div>
        <p v-if="targetMarks" class="text-xs text-muted">
          {{
            targetMarks.point
              ? 'The box marks the element the action acted on, the dot where it clicked.'
              : 'The box marks the element the action acted on.'
          }}
        </p>
      </template>
      <div
        v-else-if="view === 'aria' && tree"
        role="region"
        tabindex="0"
        class="overflow-auto rounded-md max-sm:max-h-[28rem] sm:min-h-0 sm:flex-1 border border-default outline-none focus-visible:outline-2 focus-visible:outline-primary"
        :aria-label="shownTitle"
      >
        <MarkdownPreview :text="'```yaml\n' + tree + '\n```'" />
      </div>
      <template v-else-if="view === 'video' && video && action && videoShowsAction && !failed">
        <div
          class="flex items-center justify-center overflow-hidden rounded-md border border-default bg-black sm:min-h-0 sm:flex-1 sm:[container-type:size]"
        >
          <video
            ref="videoEl"
            :src="video.src"
            controls
            muted
            preload="auto"
            :aria-label="shownTitle"
            class="block w-full max-sm:max-h-[28rem] sm:max-h-[calc(100cqh-2px)] sm:w-auto sm:max-w-full"
            data-testid="trace-video"
            @loadedmetadata="seekVideo(true)"
            @durationchange="readVideoLength"
            @error="videoFailed"
          />
        </div>
        <p v-if="videoNote" class="text-xs text-muted" data-testid="trace-video-moment">{{ videoNote }}</p>
      </template>
      <LoadingState v-else-if="loading" :text="`Loading the ${NOUNS[view]}…`" />
      <EmptyState v-else :text="empty" />
    </div>
    <SnapshotLocatorPicker
      v-if="pickAt && testRunsCaseId != null"
      v-model:open="picking"
      :test-runs-case-id="testRunsCaseId"
      :at="pickAt"
      :at-words="action ? { words: PICKER_WORDS[shown], title: action.title } : null"
      :failing-locator="null"
    />
    <ScreenshotLightbox v-model="lightbox" :images="lightboxImages" />
  </div>
</template>
