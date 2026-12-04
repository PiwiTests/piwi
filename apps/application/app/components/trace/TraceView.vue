<script setup lang="ts">
/**
 * The trace view of one trace, whatever holds it: an execution's stored trace, or a trace read in the browser. Its
 * time axis over the whole test (when the test is placed on one), its action list, the selected action's page and its
 * details. The address follows the selection, so a link to it opens the view as it is.
 */
import { resolveLocationRoot, stripLocationRoot } from '#shared/locator-chain';
import type { FailureTimeline, TimelineItem, TimelineLanes } from '#shared/failure-timeline';
import { TIMELINE_TYPES } from '~/utils/timeline-type-filter';
import type { SnapshotPhase } from '@piwitests/core/live-inspect';
import type { AttachmentInfo, TraceFramesResponse, TraceModel } from '~~/types/api';
import type { TracePageView, TraceSource, TraceVideo } from '~/utils/trace-source';
import { replaceQuery } from '~/utils/route-query';
import { traceViewQuery, traceViewStateFromQuery, type TraceDetailsTab } from '~/utils/trace-view-url';
import { TRACE_LIST_FILTERS, TRACE_LIST_SEARCH } from '~/utils/trace-details';
import { actionAt, capturedPage, traceActionRows } from '~/utils/trace-action-list';
import { MAX_SCREEN_LANES, placeTraceFrames, type ScreenFrames } from '~/utils/timeline-frames';
import type { TimelineDomain } from '~/utils/timeline-axis';
import type { Locatable, LocateAnswer, LocateRequest } from '~/utils/snapshot-locator';

const props = withDefaults(
  defineProps<{
    source: TraceSource;
    model: TraceModel;
    /** The test on the Timeline's time axis, its steps joined to the trace's actions; none shows no axis. */
    timeline: FailureTimeline | null;
    /** Whether the test failed: times then read from its failure, else from its start. */
    failed: boolean;
    /** The execution whose trace it is; none for a trace read in the browser. */
    testRunsCaseId?: number | null;
    runId?: number | null;
    /** The execution's stored files: an attachment an action made opens from there. */
    attachments?: readonly AttachmentInfo[];
    /** The video the execution recorded, one more view of the page; none for a trace without one. */
    video?: TraceVideo | null;
    projectKey?: string | number | null;
    projectName?: string | null;
    /** The test's spec file and the working directory it ran in: a call's location reads from the project's root. */
    specFile?: string | null;
    workingDir?: string | null;
  }>(),
  {
    testRunsCaseId: null,
    runId: null,
    attachments: () => [],
    video: null,
    projectKey: null,
    projectName: null,
    specFile: null,
    workingDir: null,
  },
);

// ── Pane sizes ───────────────────────────────────────────────────────────────
// From `lg` up the view fills the panel's height and each pane scrolls on its own, the page never. The action list's
// width (from `lg` up) and the page pane's height (from `sm` up, leaving the details 12rem from `lg` up) are set by
// their handles and kept for the next trace, in rem. Below `lg` the panes stack and the page scrolls as one document.
const LIST_WIDTH = { min: 14, initial: 24, max: 48 } as const;
const PAGE_HEIGHT = { min: 12, initial: 32, max: 80 } as const;
const listWidth = useLocalStorage<number>('piwi-trace-list-width', LIST_WIDTH.initial, { initOnMounted: true });
const pageHeight = useLocalStorage<number>('piwi-trace-page-height', PAGE_HEIGHT.initial, { initOnMounted: true });
const paneSizes = computed(() => ({
  '--trace-list': `${listWidth.value}rem`,
  '--trace-page': `${pageHeight.value}rem`,
}));

const route = useRoute();
const router = useRouter();
/** What the address asks the view to show: the action, the moment and view of its page, the details tab, the locator. */
const asked = traceViewStateFromQuery(route.query);

const rows = computed(() => traceActionRows(props.model.actions));

/**
 * The page's views the trace holds anything for: its DOM, the screenshots and the accessibility trees it took; then the
 * execution's video, when it recorded one.
 */
const pageViews = computed<TracePageView[]>(() => {
  const m = props.model;
  const views: TracePageView[] = [];
  if (m.actions.some((a) => a.has.screen.length)) views.push('screenshot');
  if (!m.missing.includes('snapshots')) views.push('dom');
  if (m.actions.some((a) => a.has.aria.length)) views.push('aria');
  if (props.video) views.push('video');
  return views;
});
const byId = computed(() => new Map(rows.value.map((row) => [row.action.id, row.action])));

const selectedId = ref<string | null>(null);
const phase = ref<SnapshotPhase>(asked.phase ?? 'after');
const view = ref<TracePageView | null>(asked.view ?? null);
const tab = useViewState<TraceDetailsTab>('trace-details-tab', () => 'call');
if (asked.tab) tab.value = asked.tab;
/** The filters of the details' lists, which a mark or a link that opens a list sets back to the whole list. */
const listFilters = TRACE_LIST_FILTERS.map((key) => useViewState<string>(key, () => 'all'));
const listSearch = useViewState<string>(TRACE_LIST_SEARCH, () => '');
function showWholeLists(): void {
  for (const filter of listFilters) filter.value = 'all';
  listSearch.value = '';
}
if (asked.tab && asked.at != null) showWholeLists();
const selected = computed(() => (selectedId.value ? (byId.value.get(selectedId.value) ?? null) : null));

// ── The **Locator** tab: a locator looked for in the DOM the page pane shows ──
const locatorText = useViewState<string>('trace-locator', () => '');
if (asked.locator) locatorText.value = asked.locator;
const locatorIndex = ref(0);
watch(selectedId, () => (locatorIndex.value = 0));
/** What the page pane found, and whether it shows a DOM to look in. */
const located = ref<LocateAnswer | null>(null);
const locatable = ref<Locatable>('none');
const locate = computed<LocateRequest | null>(() =>
  tab.value === 'locator' && locatorText.value.trim()
    ? { expression: locatorText.value, index: locatorIndex.value, testIdAttribute: props.model.testIdAttribute }
    : null,
);

// The address follows the selection, so a link to it opens the view as it is; never once the page is being left. It
// is watched before the selection is first made, which it then writes.
const viewPath = route.path;
watch([selectedId, phase, view, tab, locatorText], ([action, moment, shown, details, locator]) => {
  if (!action || router.currentRoute.value.path !== viewPath) return;
  const looked = details === 'locator' ? locator : null;
  void replaceQuery(router, traceViewQuery({ action, phase: moment, view: shown, tab: details, locator: looked }));
});

// The action the address names is selected first, else the one whose page shows at the moment it names, else the
// failing action, else the first that failed, else the first action.
watch(
  () => props.model,
  (m) => {
    if (selectedId.value && byId.value.has(selectedId.value)) return;
    const first = [
      asked.action,
      asked.at != null ? actionAt(rows.value, asked.at, capturedPage) : null,
      m.failingActionId,
      rows.value.find((row) => row.action.error)?.action.id,
    ].find((id) => id && byId.value.has(id));
    selectedId.value = first ?? rows.value[0]?.action.id ?? null;
  },
  { immediate: true },
);

const listRef = ref<{ reveal: (id: string | null) => void } | null>(null);
function select(id: string | null): void {
  if (id == null) return;
  selectedId.value = id;
}

// ── Previewing an action's page ──────────────────────────────────────────────
// The page pane shows the action whose row or step mark is under the pointer, the selection and the details staying
// as they are; it shows the selected action again once the pointer leaves, or the selection changes.
/** How long the pointer rests on an action before its page shows, so a sweep across the list loads nothing. */
const PREVIEW_DELAY_MS = 120;
const hoveredId = ref<string | null>(null);
let previewTimer: ReturnType<typeof setTimeout> | undefined;
function preview(id: string | null): void {
  clearTimeout(previewTimer);
  if (id === null) hoveredId.value = null;
  else previewTimer = setTimeout(() => (hoveredId.value = id), PREVIEW_DELAY_MS);
}
onBeforeUnmount(() => clearTimeout(previewTimer));
watch(selectedId, () => preview(null));
const previewed = computed(() =>
  hoveredId.value && hoveredId.value !== selectedId.value ? (byId.value.get(hoveredId.value) ?? null) : null,
);

// ── The time axis ────────────────────────────────────────────────────────────
// The Timeline's axis over the whole test, its steps joined to the trace's actions: a mark selects its action, and
// the selected action's mark is outlined. Times read from the failure, or from the test's start when it passed.
const showAxis = computed(() => {
  const tl = props.timeline;
  if (!tl) return false;
  return Object.values(tl.lanes).reduce((n, items) => n + items.length, 0) >= 2;
});
const zoom = ref<TimelineDomain | null>(null);
const domain = computed<TimelineDomain>(() => {
  const tl = props.timeline;
  if (zoom.value) return zoom.value;
  return { start: 0, end: tl ? Math.max(1, tl.end - tl.origin) : 1 };
});
const shade = computed(() => (zoom.value || !props.timeline?.failedStep ? null : props.timeline.window));

/** Each lane's items that overlap the span shown: only those are drawn. */
const axisLanes = computed<TimelineLanes | null>(() => {
  const lanes = props.timeline?.lanes;
  if (!lanes) return null;
  const { start, end } = domain.value;
  const keep = (items: TimelineItem[]) =>
    items.filter((item) => item.at + (item.duration ?? 0) >= start && item.at <= end);
  return Object.fromEntries(TIMELINE_TYPES.map((lane) => [lane, keep(lanes[lane])])) as unknown as TimelineLanes;
});

/** The screencast's frames, read once the axis shows. */
const framesData = ref<TraceFramesResponse | null>(null);
watch(
  showAxis,
  async (shown) => {
    if (!shown || framesData.value) return;
    framesData.value = await props.source.frames().catch(() => null);
  },
  { immediate: true },
);
const framePages = computed(() => {
  const tl = props.timeline;
  if (!tl) return [];
  return placeTraceFrames(framesData.value, tl).slice(0, MAX_SCREEN_LANES);
});
const screenFrames = computed<ScreenFrames | null>(() =>
  framePages.value.length
    ? { pages: framePages.value, url: props.source.image, sampled: framesData.value?.capped === true }
    : null,
);

const selectedItemId = computed(
  () => props.timeline?.lanes.steps.find((item) => item.actionId === selectedId.value)?.id ?? null,
);
/**
 * A mark under the pointer previews the page of its action: a step's own, any other mark's the innermost action that
 * captured its page running at its moment, else the last one before it. None shows the selection's.
 */
function previewItem(itemId: string | null): void {
  const tl = props.timeline;
  const item = itemId && tl ? TIMELINE_TYPES.flatMap((lane) => tl.lanes[lane]).find((i) => i.id === itemId) : null;
  if (!item) return preview(null);
  const own = item.actionId && byId.value.has(item.actionId) ? item.actionId : null;
  const at = tl!.origin + item.at + clockOffset.value;
  preview(own ?? (item.lane === 'steps' ? null : actionAt(rows.value, at, capturedPage)));
}

const {
  show: showResources,
  rows: resourceRows,
  on: resourcesOn,
  shownRows: shownResourceRows,
  factsText: resourceFactsText,
} = useTimelineResources(() => props.timeline?.resources);

/** The trace's clock less the axis's, as the timeline placed the trace (`traceShift`): every pane reads it. */
const clockOffset = computed(() => props.timeline?.traceShift ?? 0);

/** A moment of the axis (ms after its origin) as the action whose page shows then (`capturedPage`). */
function selectAt(at: number): void {
  const tl = props.timeline;
  if (tl) listRef.value?.reveal(actionAt(rows.value, tl.origin + at + clockOffset.value, capturedPage));
}
/** The details tab that lists a mark of a lane, besides its action's own. */
const LANE_TABS: Partial<Record<TimelineItem['lane'], TraceDetailsTab>> = {
  console: 'console',
  output: 'console',
  network: 'network',
};
/**
 * A mark selects its action, a step's own or the one whose page shows at its moment, and opens the tab that lists it,
 * whole.
 */
function revealItem(item: TimelineItem): void {
  if (item.lane === 'steps' && item.actionId && byId.value.has(item.actionId)) listRef.value?.reveal(item.actionId);
  else selectAt(item.at);
  const listed = LANE_TABS[item.lane];
  if (!listed) return;
  tab.value = listed;
  showWholeLists();
}
function openFrame(page: number, frame: number): void {
  const placed = framePages.value[page]?.frames[frame];
  if (placed) selectAt(placed.at);
}

const locationRoot = computed(() => resolveLocationRoot([], props.specFile, props.workingDir));
function displayLocation(location: string): string {
  return stripLocationRoot(location, locationRoot.value);
}

// ── Clock and viewport ───────────────────────────────────────────────────────
/**
 * The moment offsets read from, on the trace's clock, so the list, the call and the axis read from one zero: the
 * axis's failure, or the test's start when it passed; without an axis, when the action that failed the test ended,
 * else the trace's start.
 */
const anchor = computed(() => {
  const m = props.model;
  const tl = props.timeline;
  if (tl) return tl.origin + (props.failed ? tl.failureAt : tl.testStart) + clockOffset.value;
  const failing = props.failed
    ? ((m.failingActionId ? byId.value.get(m.failingActionId) : undefined) ??
      rows.value.find((r) => r.action.error)?.action)
    : undefined;
  return failing ? (failing.end ?? failing.start) : m.start;
});

/** The span the axis shows while zoomed, on the trace's clock: the details' Console and Network narrow to it. */
const range = computed(() => {
  const tl = props.timeline;
  if (!zoom.value || !tl) return null;
  const at = tl.origin + clockOffset.value;
  return { start: at + zoom.value.start, end: at + zoom.value.end };
});

const viewport = computed(() => {
  const value = props.model.contexts.find((c) => c.options.viewport)?.options.viewport as
    | { width?: unknown; height?: unknown }
    | undefined;
  return typeof value?.width === 'number' && typeof value.height === 'number'
    ? { width: value.width, height: value.height }
    : null;
});
</script>

<template>
  <div class="flex flex-col gap-1.5 lg:min-h-0 lg:flex-1" :style="paneSizes">
    <div
      v-if="showAxis && timeline && axisLanes"
      class="shrink-0 rounded-lg border border-default bg-default p-2 max-sm:rounded-none max-sm:border-x-0"
      data-shot="trace-view-axis"
    >
      <div v-if="resourceRows.length > 0" class="mb-2 flex items-center gap-2">
        <TimelineToggle
          v-model="showResources"
          data-testid="timeline-resources-toggle"
          icon="i-lucide-cpu"
          label="Resources"
          title-on="Hide the CPU, memory and open pages of the worker that ran the test"
          title-off="Show the CPU, memory and open pages of the worker that ran the test"
        />
      </div>
      <TimelineAxis
        :timeline="timeline"
        :lanes="axisLanes"
        :domain="domain"
        :shade="shade"
        :frames="screenFrames"
        :resources="shownResourceRows"
        :hot-item-id="selectedItemId"
        :display-location="displayLocation"
        screen-lane-action="select the action running at that moment"
        :from-start="!failed"
        @zoom="zoom = $event"
        @reveal="revealItem"
        @open-frame="openFrame"
        @hover="previewItem"
      />
      <p
        v-if="resourcesOn && resourceFactsText"
        data-testid="timeline-resources-facts"
        class="mt-2 text-xs text-muted tabular-nums"
      >
        {{ resourceFactsText }}
      </p>
    </div>

    <div
      class="grid grid-cols-1 gap-1.5 lg:min-h-0 lg:flex-1 lg:grid-cols-[var(--trace-list)_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]"
      data-shot="trace-view"
    >
      <div class="relative min-w-0 lg:min-h-0">
        <TraceActionList
          ref="listRef"
          :rows="rows"
          :selected-id="selectedId"
          :anchor="anchor"
          class="rounded-lg border border-default bg-default max-sm:rounded-none max-sm:border-x-0 max-lg:max-h-[50vh] lg:h-full"
          @select="select"
          @hover="preview"
        />
        <ResizeHandle
          v-model:size="listWidth"
          :min="LIST_WIDTH.min"
          :max="LIST_WIDTH.max"
          :initial="LIST_WIDTH.initial"
          label="Resize the action list"
          axis="x"
          class="absolute inset-y-0 -right-1.5 w-1.5 rounded-full max-lg:hidden"
          data-testid="trace-list-resize"
        />
      </div>
      <div class="flex min-w-0 flex-col lg:min-h-0">
        <TraceActionPage
          v-model:phase="phase"
          v-model:view="view"
          :source="source"
          :test-runs-case-id="testRunsCaseId"
          :action="previewed ?? selected"
          :previewing="!!previewed"
          :views="pageViews"
          :viewport="viewport"
          :model="model"
          :video="video"
          :locate="locate"
          class="shrink-0 rounded-lg border border-default bg-default max-sm:rounded-none max-sm:border-x-0 sm:h-(--trace-page) lg:h-[min(var(--trace-page),calc(100%-12.375rem))]"
          @select="listRef?.reveal($event)"
          @located="located = $event"
          @locatable="locatable = $event"
        />
        <ResizeHandle
          v-model:size="pageHeight"
          :min="PAGE_HEIGHT.min"
          :max="PAGE_HEIGHT.max"
          :initial="PAGE_HEIGHT.initial"
          label="Resize the page"
          axis="y"
          measure="previous"
          class="h-1.5 shrink-0 rounded-full max-sm:invisible"
          data-testid="trace-page-resize"
        />
        <TraceActionDetails
          v-model:tab="tab"
          v-model:locator="locatorText"
          v-model:locator-index="locatorIndex"
          :located="located"
          :locatable="locatable"
          :source="source"
          :test-runs-case-id="testRunsCaseId"
          :model="model"
          :action="selected"
          :anchor="anchor"
          :range="range"
          :run-id="runId"
          :attachments="attachments"
          :project-key="projectKey"
          :project-name="projectName"
          class="rounded-lg border border-default bg-default max-sm:rounded-none max-sm:border-x-0 lg:min-h-0 lg:flex-1"
          @select="listRef?.reveal($event)"
          @show-dom="view = 'dom'"
        />
      </div>
    </div>
  </div>
</template>
