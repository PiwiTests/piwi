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

const props = defineProps<{
  source: TraceSource;
  /** The execution whose trace it is: the picker reads its page from there. */
  testRunsCaseId: number;
  /** The selected action. */
  action: TraceModelAction | null;
  /** The moment of the action the page shows. */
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

const document = ref<SnapshotDocument | null>(null);
const screenshot = ref<string | null>(null);
const tree = ref<string | null>(null);
const loading = ref(false);
const failed = ref(false);

// The latest request wins: a slower answer for an action, a moment or a view left since is dropped.
let asked = 0;
watch(
  () => [props.source, props.action?.id, props.phase, view.value] as const,
  async ([source, id, phase, shown]) => {
    const ask = ++asked;
    document.value = null;
    screenshot.value = null;
    tree.value = null;
    failed.value = false;
    if (!id || !available.value.includes(phase)) return;
    loading.value = true;
    try {
      if (shown === 'dom') {
        const answer = phase === 'action' ? null : await source.snapshotDocument(id, phase);
        if (ask === asked) document.value = answer;
      } else if (shown === 'screenshot') {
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

const shownTitle = computed(
  () => `The ${NOUNS[view.value]} ${MOMENT_WORDS[props.phase]}: ${props.action?.title ?? 'the action'}`,
);
const empty = computed(() => {
  if (!props.views.length) return 'The trace was recorded without snapshots or screenshots, so it holds no page.';
  if (failed.value) return `The ${NOUNS[view.value]} could not be loaded.`;
  if (view.value === 'dom' && props.phase === 'action' && props.action?.has.dom.includes('action')) {
    return 'The page at this action’s input shows as its screenshot and accessibility tree.';
  }
  return `The trace captured no ${NOUNS[view.value]} ${MOMENT_WORDS[props.phase]}.`;
});

// ── Actions ──────────────────────────────────────────────────────────────────
const picking = ref(false);
const pickAt = computed<DomSnapshotMoment | null>(() =>
  props.action && document.value && props.phase !== 'action'
    ? { callId: props.action.id, phase: props.phase, exact: true }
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
  let url = view.value === 'screenshot' ? screenshot.value : null;
  const doc = view.value === 'dom' ? document.value : null;
  if (doc && 'url' in doc) url = doc.url;
  else if (doc) {
    letInlineGo();
    inlineUrl = URL.createObjectURL(new Blob([doc.html], { type: 'text/html' }));
    url = inlineUrl;
  }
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
        :model-value="phase"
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
        class="flex h-[28rem] items-center justify-center overflow-hidden rounded-md border border-default bg-elevated/40 lg:h-[32rem]"
      >
        <img :src="screenshot" :alt="shownTitle" class="max-h-full max-w-full object-contain" />
      </div>
      <div
        v-else-if="view === 'aria' && tree"
        class="max-h-[32rem] overflow-auto rounded-md border border-default"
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
      :at-words="action ? { words: phase === 'before' ? 'before' : 'after', title: action.title } : null"
      :failing-locator="null"
    />
  </div>
</template>
