<script setup lang="ts">
/**
 * The trace view's page pane: the selected action's page as the trace captured it, as a **Screenshot**, its **DOM**
 * (rendered read-only, nothing of the page run) or its **Accessibility tree**, **Before** it, at its input (**Action**)
 * or **After** it. **Pick a locator** opens the picker on the DOM shown; **Open in a new tab** opens the page or the
 * screenshot alone; **Copy tree** copies the tree.
 */
import type { SnapshotPhase } from '@piwitests/core/live-inspect';
import type { TraceModelAction } from '~~/types/api';
import type { SnapshotDocument, TracePageView, TraceSource } from '~/utils/trace-source';
import type { DomSnapshotMoment } from '~/composables/useDomSnapshot';
import type { LightboxImage } from '~/utils/lightbox';
import { snapshotTabDocument } from '~/utils/snapshot-tab';

const props = defineProps<{
  source: TraceSource;
  /** The execution whose trace it is: the picker reads its page from there. */
  testRunsCaseId: number;
  /** The selected action. */
  action: TraceModelAction | null;
  /** The moment chosen: the page shows it when the action has it, else the nearest moment it has. */
  phase: SnapshotPhase;
  /** The views the trace holds anything for, in the order they are offered; none for a trace recorded without them. */
  views: readonly TracePageView[];
  /** The page's viewport as the trace recorded it; the frame fills the stage when unknown. */
  viewport: { width: number; height: number } | null;
}>();

const emit = defineEmits<{ 'update:phase': [phase: SnapshotPhase] }>();

const VIEW_LABELS: Record<TracePageView, string> = { screenshot: 'Screenshot', dom: 'DOM', aria: 'Accessibility tree' };
const NOUNS: Record<TracePageView, string> = { screenshot: 'screenshot', dom: 'page', aria: 'accessibility tree' };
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

const view = ref<TracePageView>(props.views.includes('dom') ? 'dom' : (props.views[0] ?? 'dom'));
watch(
  () => props.views,
  (views) => {
    if (!views.includes(view.value) && views[0]) view.value = views[0];
  },
);

/** The moments the selected action has something of in the view shown. The DOM is rendered before and after it. */
const available = computed<SnapshotPhase[]>(() => {
  const has = props.action?.has;
  if (!has) return [];
  if (view.value === 'screenshot') return has.screen;
  if (view.value === 'aria') return has.aria;
  return has.dom.filter((phase) => phase !== 'action');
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

// The latest request wins: a slower answer for an action, a moment or a view left since is dropped.
let asked = 0;
watch(
  () => [props.source, props.action?.id, shown.value, view.value] as const,
  async ([source, id, phase, kind]) => {
    const ask = ++asked;
    document.value = null;
    screenshot.value = null;
    tree.value = null;
    failed.value = false;
    loading.value = false;
    if (!id || !available.value.includes(phase)) return;
    loading.value = true;
    try {
      if (kind === 'dom') {
        const answer = phase === 'action' ? null : await source.snapshotDocument(id, phase);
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

const shownTitle = computed(
  () => `The ${NOUNS[view.value]} ${MOMENT_WORDS[shown.value]}: ${props.action?.title ?? 'the action'}`,
);
const empty = computed(() => {
  if (!props.views.length) return 'The trace was recorded without snapshots or screenshots, so it holds no page.';
  if (failed.value) return `The ${NOUNS[view.value]} could not be loaded.`;
  if (tree.value === '') return `The page ${MOMENT_WORDS[shown.value]} held no accessible element.`;
  const has = props.action?.has;
  if (view.value === 'dom' && shown.value === 'action' && has?.dom.includes('action')) {
    const kept = [
      has.screen.includes('action') && props.views.includes('screenshot') ? 'screenshot' : null,
      has.aria.includes('action') && props.views.includes('aria') ? 'accessibility tree' : null,
    ].filter((noun) => noun !== null);
    if (kept.length) return `The page at this action’s input shows as its ${kept.join(' and ')}.`;
  }
  return `The trace captured no ${NOUNS[view.value]} ${MOMENT_WORDS[shown.value]}.`;
});

const lightbox = ref<number | null>(null);
const lightboxImages = computed<LightboxImage[]>(() =>
  screenshot.value ? [{ src: screenshot.value, name: shownTitle.value, step: props.action?.title ?? null }] : [],
);

// ── Actions ──────────────────────────────────────────────────────────────────
const picking = ref(false);
const pickAt = computed<DomSnapshotMoment | null>(() =>
  props.action && document.value && shown.value !== 'action'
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
  const url = doc ? doc.url : view.value === 'screenshot' ? screenshot.value : null;
  if (url) void openWindow(url);
}

const { copy, copied } = useCopy();
</script>

<template>
  <div class="flex flex-col" data-shot="trace-action-page">
    <div class="flex flex-wrap items-center gap-2 border-b border-default px-3 py-2">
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
          @click="view = option"
        >
          {{ VIEW_LABELS[option] }}
        </button>
      </div>
      <SnapshotMomentControl
        v-if="views.length"
        class="sm:ml-auto"
        :model-value="shown"
        :available="available"
        :what="`The ${NOUNS[view]}`"
        @update:model-value="emit('update:phase', $event)"
      />
    </div>
    <div class="space-y-3 p-3">
      <div v-if="pickAt || openable || tree" class="flex flex-wrap items-center gap-2">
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
        stage-class="h-[28rem] lg:h-[32rem]"
      />
      <div
        v-else-if="view === 'screenshot' && screenshot"
        class="flex items-center justify-center overflow-hidden rounded-md border border-default bg-elevated/40 sm:h-[28rem] lg:h-[32rem]"
      >
        <img
          :src="screenshot"
          :alt="shownTitle"
          class="w-full cursor-zoom-in object-contain sm:max-h-full sm:w-auto sm:max-w-full"
          @click="lightbox = 0"
          @error="screenshotFailed"
        />
      </div>
      <div
        v-else-if="view === 'aria' && tree"
        role="region"
        tabindex="0"
        class="max-h-[32rem] overflow-auto rounded-md border border-default outline-none focus-visible:outline-2 focus-visible:outline-primary"
        :aria-label="shownTitle"
      >
        <MarkdownPreview :text="'```yaml\n' + tree + '\n```'" />
      </div>
      <LoadingState v-else-if="loading" :text="`Loading the ${NOUNS[view]}…`" />
      <EmptyState v-else :text="empty" />
    </div>
    <SnapshotLocatorPicker
      v-if="pickAt"
      v-model:open="picking"
      :test-runs-case-id="testRunsCaseId"
      :at="pickAt"
      :at-words="action ? { words: shown === 'before' ? 'before' : 'after', title: action.title } : null"
      :failing-locator="null"
    />
    <ScreenshotLightbox v-model="lightbox" :images="lightboxImages" />
  </div>
</template>
