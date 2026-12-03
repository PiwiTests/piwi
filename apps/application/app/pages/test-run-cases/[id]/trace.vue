<script setup lang="ts">
import { testLabel } from '#shared/utils/test-label';
import { resolveLocationRoot, stripLocationRoot } from '#shared/locator-chain';
import type { TimelineItem, TimelineLanes } from '#shared/failure-timeline';
import { TIMELINE_TYPES } from '~/utils/timeline-type-filter';
import type { SnapshotPhase } from '@piwitests/core/live-inspect';
import type { ApiResponse, TraceInfo } from '~~/types/api';
import { storedTraceSource, type TracePageView } from '~/utils/trace-source';
import { replaceQuery } from '~/utils/route-query';
import { traceViewQuery, traceViewStateFromQuery, type TraceDetailsTab } from '~/utils/trace-view-url';
import { TRACE_LIST_FILTERS, TRACE_LIST_SEARCH } from '~/utils/trace-details';
import { executionBreadcrumb } from '~/utils/execution-breadcrumb';
import { actionAt, capturedPage, traceActionRows } from '~/utils/trace-action-list';
import { MAX_SCREEN_LANES, placeTraceFrames, type ScreenFrames } from '~/utils/timeline-frames';
import type { TimelineDomain } from '~/utils/timeline-axis';
import { useExecutionTimeline } from '~/composables/useExecutionTimeline';
import { useTraceFrames } from '~/composables/useTraceFrames';
import type { Locatable, LocateAnswer, LocateRequest } from '~/utils/snapshot-locator';

const route = useRoute();
const router = useRouter();
const testRunsCaseId = Number(route.params.id);
/** What the address asks the view to show: the action, the moment and view of its page, the details tab, the locator. */
const asked = traceViewStateFromQuery(route.query);

type ExecutionDetail = ApiResponse<typeof import('~~/server/api/test-run-cases/[id].get').default>;
const { data: execution, error: executionError } = await useFetch<ExecutionDetail>(
  `/api/test-run-cases/${testRunsCaseId}`,
);
if (executionError.value) showPageLoadError(executionError.value, 'execution');

const config = useRuntimeConfig();
const source = storedTraceSource(testRunsCaseId, {
  fetch: (path, options) => $fetch(path, options),
  baseURL: config.app.baseURL || '/',
  demo: !!config.public.demoMode,
});

// The trace is read in the browser: the page around it renders first.
const {
  data: modelAnswer,
  status: modelStatus,
  error: modelError,
  refresh: readModelAgain,
} = useAsyncData(`trace-view-model-${testRunsCaseId}`, () => source.model(), { server: false, lazy: true });
const model = computed(() => modelAnswer.value?.model ?? null);

const { data: traces, status: tracesStatus } = useFetch(`/api/test-run-cases/${testRunsCaseId}/traces`, {
  server: false,
  lazy: true,
  transform: (r: { items: TraceInfo[] }) => r.items,
});
const { viewUrl, viewUnavailable, downloadUrl, onView, onDownload } = useTraceLinks(() => traces.value?.[0] ?? null);

const loading = (status: string) => status === 'idle' || status === 'pending';
/** What the page can show: the trace, a trace it could not read, or no trace at all. */
const state = computed<'loading' | 'ready' | 'unreadable' | 'none'>(() => {
  if (model.value) return 'ready';
  if (loading(modelStatus.value)) return 'loading';
  if (modelError.value) return 'unreadable';
  if (loading(tracesStatus.value)) return 'loading';
  return traces.value?.length ? 'unreadable' : 'none';
});

const rows = computed(() => (model.value ? traceActionRows(model.value.actions) : []));

/** The page's views the trace holds anything for: its DOM, the screenshots and the accessibility trees it took. */
const pageViews = computed<TracePageView[]>(() => {
  const m = model.value;
  if (!m) return [];
  const views: TracePageView[] = [];
  if (m.actions.some((a) => a.has.screen.length)) views.push('screenshot');
  if (!m.missing.includes('snapshots')) views.push('dom');
  if (m.actions.some((a) => a.has.aria.length)) views.push('aria');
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
    ? { expression: locatorText.value, index: locatorIndex.value, testIdAttribute: model.value?.testIdAttribute }
    : null,
);

// The action the address names is selected first, else the one whose page shows at the moment it names, else the
// failing action, else the first that failed, else the first action.
watch(
  model,
  (m) => {
    if (!m || (selectedId.value && byId.value.has(selectedId.value))) return;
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

// The address follows the selection, so a link to it opens the view as it is; never once the page is being left.
const viewPath = route.path;
watch([selectedId, phase, view, tab, locatorText], ([action, moment, shown, details, locator]) => {
  if (!action || router.currentRoute.value.path !== viewPath) return;
  const looked = details === 'locator' ? locator : null;
  void replaceQuery(router, traceViewQuery({ action, phase: moment, view: shown, tab: details, locator: looked }));
});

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
const mounted = ref(false);
onMounted(() => (mounted.value = true));
const { data: timeline } = useExecutionTimeline(testRunsCaseId, mounted);
/** Whether the execution failed: times then read from its failure, else from its start. */
const failed = computed(() => !execution.value || isFailedStatus(execution.value.status));
const showAxis = computed(() => {
  const tl = timeline.value;
  if (!tl) return false;
  return Object.values(tl.lanes).reduce((n, items) => n + items.length, 0) >= 2;
});
const zoom = ref<TimelineDomain | null>(null);
const domain = computed<TimelineDomain>(() => {
  const tl = timeline.value;
  if (zoom.value) return zoom.value;
  return { start: 0, end: tl ? Math.max(1, tl.end - tl.origin) : 1 };
});
const shade = computed(() => (zoom.value || !timeline.value?.failedStep ? null : timeline.value.window));

/** Each lane's items that overlap the span shown: only those are drawn. */
const axisLanes = computed<TimelineLanes | null>(() => {
  const lanes = timeline.value?.lanes;
  if (!lanes) return null;
  const { start, end } = domain.value;
  const keep = (items: TimelineItem[]) =>
    items.filter((item) => item.at + (item.duration ?? 0) >= start && item.at <= end);
  return Object.fromEntries(TIMELINE_TYPES.map((lane) => [lane, keep(lanes[lane])])) as unknown as TimelineLanes;
});

const { data: framesData, frameUrl } = useTraceFrames(testRunsCaseId, showAxis);
const framePages = computed(() => {
  const tl = timeline.value;
  if (!tl) return [];
  return placeTraceFrames(framesData.value, tl).slice(0, MAX_SCREEN_LANES);
});
const screenFrames = computed<ScreenFrames | null>(() =>
  framePages.value.length
    ? { pages: framePages.value, url: frameUrl, sampled: framesData.value?.capped === true }
    : null,
);

const selectedItemId = computed(
  () => timeline.value?.lanes.steps.find((item) => item.actionId === selectedId.value)?.id ?? null,
);
/**
 * A mark under the pointer previews the page of its action: a step's own, any other mark's the innermost action that
 * captured its page running at its moment, else the last one before it. None shows the selection's.
 */
function previewItem(itemId: string | null): void {
  const tl = timeline.value;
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
} = useTimelineResources(() => timeline.value?.resources);

/** The trace's clock less the axis's, as the timeline placed the trace (`traceShift`): every pane reads it. */
const clockOffset = computed(() => timeline.value?.traceShift ?? 0);

/** A moment of the axis (ms after its origin) as the action whose page shows then (`capturedPage`). */
function selectAt(at: number): void {
  const tl = timeline.value;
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

const locationRoot = computed(() =>
  resolveLocationRoot([], execution.value?.filePath ?? null, execution.value?.testRun?.metadata?.workingDir ?? null),
);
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
  const m = model.value;
  if (!m) return 0;
  const tl = timeline.value;
  if (tl) return tl.origin + (failed.value ? tl.failureAt : tl.testStart) + clockOffset.value;
  const failing = failed.value
    ? ((m.failingActionId ? byId.value.get(m.failingActionId) : undefined) ??
      rows.value.find((r) => r.action.error)?.action)
    : undefined;
  return failing ? (failing.end ?? failing.start) : m.start;
});

/** The span the axis shows while zoomed, on the trace's clock: the details' Console and Network narrow to it. */
const range = computed(() => {
  const tl = timeline.value;
  if (!zoom.value || !tl) return null;
  const at = tl.origin + clockOffset.value;
  return { start: at + zoom.value.start, end: at + zoom.value.end };
});

const viewport = computed(() => {
  const value = model.value?.contexts.find((c) => c.options.viewport)?.options.viewport as
    | { width?: unknown; height?: unknown }
    | undefined;
  return typeof value?.width === 'number' && typeof value.height === 'number'
    ? { width: value.width, height: value.height }
    : null;
});

const executionLabel = computed(
  () => (execution.value ? testLabel(execution.value) : '') || `Execution #${testRunsCaseId}`,
);
useSeoMeta({ title: () => `Trace · ${executionLabel.value}` });
useViewScroll(() => dashboardPanelBody('trace-view'));
</script>

<template>
  <UDashboardPanel id="trace-view">
    <template #header>
      <UDashboardNavbar data-tour="trace-view-heading">
        <template #leading>
          <UDashboardSidebarCollapse />
          <BreadcrumbNav
            :items="[
              ...executionBreadcrumb(execution, testRunsCaseId, `/test-run-cases/${testRunsCaseId}`),
              { label: 'Trace' },
            ]"
          />
        </template>
        <template #right>
          <div class="flex shrink-0 items-center gap-1">
            <HelpHint topic="case.traceView" />
            <UButton
              v-if="viewUrl || viewUnavailable"
              :to="viewUrl ?? undefined"
              target="_blank"
              size="xs"
              color="neutral"
              variant="outline"
              label="Playwright's trace viewer"
              :title="viewUnavailable ?? 'Open this trace in Playwright\'s trace viewer'"
              :disabled="!!viewUnavailable"
              @click="onView"
            />
            <UButton
              v-if="downloadUrl"
              :to="downloadUrl"
              target="_blank"
              size="xs"
              color="neutral"
              variant="outline"
              icon="i-lucide-download"
              aria-label="Download the trace"
              title="Download the trace"
              @click="onDownload"
            />
          </div>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <LoadingState v-if="state === 'loading'" text="Reading the trace…" />
      <ErrorState v-else-if="state === 'unreadable'" text="The trace could not be read.">
        <template #action>
          <UButton size="xs" color="neutral" variant="outline" label="Try again" @click="readModelAgain()" />
        </template>
      </ErrorState>
      <EmptyState
        v-else-if="!model"
        icon="i-lucide-file-archive"
        text="This execution kept no trace. Its steps are on the execution's Timeline."
      />
      <template v-else>
        <div
          v-if="showAxis && timeline && axisLanes"
          class="rounded-lg border border-default bg-default p-3 max-sm:rounded-none max-sm:border-x-0"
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

        <div class="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(16rem,24rem)_minmax(0,1fr)]" data-shot="trace-view">
          <TraceActionList
            ref="listRef"
            :rows="rows"
            :selected-id="selectedId"
            :anchor="anchor"
            class="rounded-lg border border-default bg-default max-sm:rounded-none max-sm:border-x-0 max-lg:max-h-[50vh] lg:sticky lg:top-0 lg:max-h-[calc(100dvh-8rem)]"
            @select="select"
            @hover="preview"
          />
          <div class="min-w-0 space-y-4">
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
              :locate="locate"
              class="rounded-lg border border-default bg-default max-sm:rounded-none max-sm:border-x-0"
              @select="listRef?.reveal($event)"
              @located="located = $event"
              @locatable="locatable = $event"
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
              :run-id="execution?.testRun?.id ?? null"
              :attachments="execution?.attachments ?? []"
              :project-key="execution?.testRun?.project?.id ?? null"
              :project-name="execution?.testRun?.project?.name ?? null"
              class="rounded-lg border border-default bg-default max-sm:rounded-none max-sm:border-x-0"
              @select="listRef?.reveal($event)"
              @show-dom="view = 'dom'"
            />
          </div>
        </div>
      </template>
    </template>
  </UDashboardPanel>
</template>
