<script setup lang="ts">
/**
 * The failure timeline: one SVG time axis that places this execution's steps,
 * console entries, network requests and backend log entries on the same clock,
 * with the moment of failure marked and a default window around the failed step.
 * Below the axis sits one steps table: each step carries its offset from the
 * failure (`t-N s`), its title (the failed step in the failed outcome color,
 * with its error) and its duration; network, console and backend items in the
 * same window are interleaved as their own rows in time order, a request with
 * its duration too. A duration is a number, a share of the test and a bar on the
 * test's clock, colored only when it stands out in the test or against its
 * usual time over the last passing runs (`#shared/duration-standout`, the
 * `usual` the timeline sends with each step and request). A step's parameters show when its title is
 * opened. The *Around the failure* / *Whole test* switch drives both the axis
 * and the table, and so does the type filter beside it: one chip per item type
 * in the window, keying its lane, the choice kept per browser. The axis draws
 * only the items in the window, a bar the window cuts ending in an arrow at the
 * cut edge, and the failing step always shows. A row the Most likely line cites
 * says so in meta text.
 *
 * The table reads the steps as Playwright's tree: a `test.step`'s steps sit
 * indented under it, and the hooks and fixtures that ran before and after the
 * test body fold into a Setup and a Teardown section — open when the failure
 * happened there. In an execution that failed, the rows of the test body that
 * passed before the failure fold under one Passed row, but for the last steps
 * before it, every problem, every duration that stands out and what Most likely
 * cites (`passedRowsToFold`); whether they fold is the viewer's choice, kept
 * per browser and folded by default. The step that failed is the innermost of the failing chain
 * that carries the execution's error; every step around it carries the failed
 * mark too. An error the test caught and went on from (a probe in a
 * `try`/`catch`, a retried `toPass` attempt) is shown muted, never as the
 * failure. The capture's own steps are never listed, and locations read
 * relative to the project.
 *
 * A passing execution has no failure moment: the axis is hidden and the table
 * lists every step without offsets.
 *
 * With the run's resource report, a **Resources** switch (off until the viewer
 * turns it on, the choice kept per browser) adds rows under the lanes on the
 * same clock: the CPU and memory of the worker that ran the test with the
 * browsers it started, and the pages open in that worker, each in its own color;
 * the failure line crosses them. While they show, a line follows the pointer
 * across the whole chart, the lanes included, with the moment on the axis and
 * each row's value beside it; a line under the axis says what the test
 * measured itself.
 *
 * A test that stood paused at an editor breakpoint keeps its clock: each stop
 * is a Paused band on the axis, a row of its own above the lanes and a hatched
 * shade across them, the bars read on the test's whole clock span, and a step
 * that ran across a stop says how long it stood paused, which its share and
 * its rule leave out. A request that ran during a stop keeps its clock time,
 * and its share reads against the test's clock span.
 *
 * The axis data comes pre-built from `/timeline` (the pure `buildFailureTimeline`);
 * step detail (error, params, duration) comes from the `steps` prop. Times
 * shown are relative to the failure moment (`t+0`), so the axis and the table read
 * against the same anchor. The axis is `TimelineAxis` and the list
 * `TimelineStepList`: the card holds the window, the type filter, the toggles,
 * the full-screen frames and the rows the list shows.
 */
import type { FailureTimeline, TimelineItem, TimelineLane, TimelineLanes } from '#shared/failure-timeline';
import type { AttachmentInfo, PerformanceStep } from '~~/types/api';
import { useClusterSectionLocator } from '~/composables/useClusterSectionLocator';
import { traceViewPath } from '~/utils/trace-view-url';
import { useExecutionTimeline } from '~/composables/useExecutionTimeline';
import { useTraceFrames } from '~/composables/useTraceFrames';
import { useTimelinePageView } from '~/composables/useTimelinePageView';
import { useTimelineTypeFilter } from '~/composables/useTimelineTypeFilter';
import {
  TIMELINE_TYPES,
  TIMELINE_TYPE_META,
  effectiveHiddenTypes,
  isTimelineItemShown,
  timelineItemSeverity,
} from '~/utils/timeline-type-filter';
import SectionCard from '../shared/SectionCard.vue';
import ChartLegend from '../shared/ChartLegend.vue';
import TimelineAxis from './TimelineAxis.vue';
import TimelineStepList from './TimelineStepList.vue';
import TimelineTypeFilter from './TimelineTypeFilter.vue';
import TimelineToggle from './TimelineToggle.vue';
import { executionFailed } from '#shared/file-classify';
import { resolveLocationRoot, stepLocations, stripLocationRoot } from '#shared/locator-chain';
import { timelinePauseSpans } from '#shared/failure-timeline';
import type { StepPhase } from '#shared/step-tree';
import { durationStandout } from '#shared/duration-standout';
import {
  barPlace,
  buildStepTreeView,
  citedItemIds,
  groupRowsBySection,
  passedFoldSummary,
  passedRowsToFold,
  sectionSummaryText,
  stepsTrack,
  testTrack,
  type BarPlace,
  type BarTrack,
  type TimelineCitation,
  type TimelineEntry,
  type TimelineEventEntry,
  type TimelineSection,
  type TimelineSectionEntry,
  type TimelineStepEntry,
} from '~/utils/timeline-rows';
import type { LightboxImage, LightboxSubject } from '~/utils/lightbox';
import {
  MAX_SCREEN_LANES,
  frameIndexAt,
  placeTraceFrames,
  type PageView,
  type PlacedFramePage,
  type ScreenFrames,
} from '~/utils/timeline-frames';
import {
  callSpans,
  formatAxisTick,
  formatFromFailure,
  pausesInWindow,
  stepAt,
  stepLabelAt,
  type TimelineDomain,
} from '~/utils/timeline-axis';
import { pausedOverlap, stepLabel } from '@piwitests/core/step-analysis';

const props = defineProps<{
  testRunsCaseId: number;
  /** The execution's steps — the table's rows and the per-step share and bar. */
  steps: PerformanceStep[];
  /** The execution's total duration, for the per-step share of the test. */
  durationMs: number | null;
  /** Whether this execution failed — a passing one hides the axis and offsets. */
  hasError?: boolean;
  /** The execution's error text — tells the step that failed the test from an error it caught. */
  error?: string | null;
  /** Execution status — a did-not-run row shows a neutral step marker, and only a failed one marks a filmstrip step failed. */
  status?: string | null;
  /** The test's project-relative file — step locations read relative to the project it shows. */
  testFilePath?: string | null;
  /** The run's working directory (the Playwright config's folder) — the root step locations read relative to. */
  workingDir?: string | null;
  /** Piwi project id/name — passed to the open-in-IDE links for call sites. */
  projectKey?: string | number | null;
  projectName?: string | null;
  /** The execution's attachments — a failure screenshot binds to the failing step for pre-1.63 traces. */
  attachments?: AttachmentInfo[] | null;
  /** The execution's recovered failure-time ARIA tree — shown on the failing step when the trace has no per-action aria. */
  ariaSnapshot?: string | null;
  /** Drop the card frame and padding — render a plain heading row over the body. */
  embedded?: boolean;
  /** The test, named in the details of an enlarged screenshot. */
  subject?: LightboxSubject | null;
  /** What the Most likely line cites: the rows it names are marked. */
  cited?: TimelineCitation[] | null;
  /** The execution's stops at Piwi's pause bar, in epoch ms: the steps that ran across one say how long. */
  pauses?: Array<{ startedAt: number; duration: number }> | null;
}>();

// The axis only exists for a failure; a passing execution reads its steps off the
// prop and never needs the timeline build. The timeline is the one the evidence
// card shares with its Network tab; the cluster page swaps the execution in
// place, so a new one refetches the axis.
const { data: fetchedTimeline } = await useExecutionTimeline(
  () => props.testRunsCaseId,
  () => props.hasError !== false,
);
const data = computed<FailureTimeline | undefined>(() =>
  props.hasError !== false ? (fetchedTimeline.value ?? undefined) : undefined,
);

const locator = useClusterSectionLocator();

// The page section a timeline item's ref maps to. Backend log lines live under
// the network card, so they reveal it too; steps switch to the Steps tab. What
// only the trace recorded opens the trace view instead (`revealItem`).
const SECTION_ACTION: Record<Exclude<TimelineItem['ref']['section'], 'trace'>, string> = {
  steps: 'steps',
  console: 'console',
  networkRequests: 'networkRequests',
  backendLogs: 'networkRequests',
  dialogs: 'console',
};

// ── Placed items and lanes ───────────────────────────────────────────────────
const allItems = computed<TimelineItem[]>(() => {
  const tl = data.value;
  if (!tl) return [];
  return TIMELINE_TYPES.flatMap((lane) => tl.lanes[lane]);
});

const placedCount = computed(() => allItems.value.length);

// The rows the Most likely line cites say so.
const citedIds = computed(() => citedItemIds(allItems.value, props.cited ?? []));
function isCited(item: TimelineItem | null): boolean {
  return item != null && citedIds.value.has(item.id);
}

// The axis (and the offset column) exist only when there is a failure moment to
// anchor them and at least two items to place; a passing execution shows the
// bare steps table.
const hasFailure = computed(() => Boolean(props.hasError) && Boolean(data.value?.failedStep));
const showAxis = computed(() => hasFailure.value && placedCount.value >= 2);

// ── Window mode ──────────────────────────────────────────────────────────────
type WindowMode = 'around' | 'whole';
const mode = ref<WindowMode>('around');
const WINDOW_MODES: readonly { value: WindowMode; label: string }[] = [
  { value: 'around', label: 'Around the failure' },
  { value: 'whole', label: 'Whole test' },
];
// A range dragged across the axis replaces the window until a window is picked again or the axis double-clicked.
const zoom = ref<{ start: number; end: number } | null>(null);
watch(
  () => props.testRunsCaseId,
  () => (zoom.value = null),
);
function pickMode(value: WindowMode): void {
  mode.value = value;
  zoom.value = null;
}
const span = computed(() => (data.value ? Math.max(1, data.value.end - data.value.origin) : 1));
const domain = computed<{ start: number; end: number }>(() => {
  const tl = data.value;
  if (!tl) return { start: 0, end: 1 };
  if (zoom.value) return zoom.value;
  if (mode.value === 'whole') return { start: 0, end: span.value };
  // A degenerate window (no failed step, or zero-width) falls back to the whole run.
  const w = tl.window;
  return w.end > w.start ? { start: w.start, end: w.end } : { start: 0, end: span.value };
});

/** Whether an item overlaps the window — only those are drawn, listed and counted. */
function inWindow(item: TimelineItem): boolean {
  const { start, end } = domain.value;
  return item.at + (item.duration ?? 0) >= start && item.at <= end;
}

/** Every item in the window, in time order, whatever the type filter hides. */
const windowItems = computed<TimelineItem[]>(() =>
  allItems.value.filter(inWindow).sort((a, b) => a.at - b.at || (a.failed ? -1 : 0)),
);

// ── Type filter ──────────────────────────────────────────────────────────────
// One chip per type with items in the window, once there are two to choose
// between. The stored choice applies only while the chips are on screen, and
// only to the types they show.
const {
  hidden: storedHiddenTypes,
  toggle: toggleType,
  only: onlyType,
  showAll: showAllTypes,
} = useTimelineTypeFilter();
const windowTypes = computed<TimelineLane[]>(() =>
  TIMELINE_TYPES.filter((lane) => windowItems.value.some((item) => item.lane === lane)),
);
const showTypeFilter = computed(() => showAxis.value && windowTypes.value.length >= 2);
const hiddenTypes = computed<TimelineLane[]>(() =>
  showTypeFilter.value ? effectiveHiddenTypes(storedHiddenTypes.value, windowTypes.value) : [],
);
const hiddenTypeSet = computed(() => new Set(hiddenTypes.value));

function isShown(item: TimelineItem): boolean {
  return isTimelineItemShown(item, hiddenTypeSet.value);
}

/** The window's items that pass the type filter — the table's rows. */
const shownWindowItems = computed<TimelineItem[]>(() => windowItems.value.filter(isShown));

/** Each lane's items in the window that pass the type filter — what the axis draws. */
const shownLanes = computed<TimelineLanes>(() => {
  const lanes = data.value?.lanes;
  const keep = (items: TimelineItem[] | undefined) => (items ?? []).filter((item) => inWindow(item) && isShown(item));
  return Object.fromEntries(TIMELINE_TYPES.map((lane) => [lane, keep(lanes?.[lane])])) as unknown as TimelineLanes;
});
const visibleLanes = computed<TimelineLane[]>(() => TIMELINE_TYPES.filter((lane) => shownLanes.value[lane].length > 0));

// ── Screen lanes ─────────────────────────────────────────────────────────────
// The trace's screencast on top of the axis, one lane per page, and the page
// each row of the list can show. On while the trace has frames, until the
// viewer turns it off (kept per browser).
const { data: framesData, frameUrl } = useTraceFrames(
  () => props.testRunsCaseId,
  () => showAxis.value,
);
const framePages = computed<PlacedFramePage[]>(() => {
  const tl = data.value;
  if (!tl) return [];
  return placeTraceFrames(framesData.value, tl).slice(0, MAX_SCREEN_LANES);
});
const showScreen = useLocalStorage('piwi-failure-timeline-screen', true, { initOnMounted: true });
const screenOn = computed(() => showAxis.value && showScreen.value && framePages.value.length > 0);
/** The frames the axis and the list show, while the Screen lanes are on. */
const screenFrames = computed<ScreenFrames | null>(() =>
  screenOn.value ? { pages: framePages.value, url: frameUrl, sampled: framesData.value?.capped === true } : null,
);

/** A moment from the failure, as the axis and the list word it. */
function formatRel(at: number): string {
  return formatFromFailure(at, data.value?.failureAt ?? 0);
}

/** The frame a page showed at the failure. */
function failureFrame(page: PlacedFramePage): number {
  return data.value ? frameIndexAt(page.frames, data.value.failureAt) : -1;
}

// The frames of one page full screen, from the one a click or a key picked.
const lightbox = ref<{ page: number; index: number } | null>(null);
const lightboxImages = computed<LightboxImage[]>(() => {
  const page = lightbox.value ? framePages.value[lightbox.value.page] : null;
  if (!page) return [];
  const atFailure = failureFrame(page);
  return page.frames.map((frame, i) => ({
    src: frameUrl(frame.name),
    name: `Page at ${formatRel(frame.at)}`,
    failed: i === atFailure,
    step: stepLabelAt(data.value?.lanes.steps ?? [], frame.at),
    error: i === atFailure ? props.error || null : null,
  }));
});
const lightboxIndex = computed<number | null>({
  get: () => lightbox.value?.index ?? null,
  set: (index) => (lightbox.value = index == null || !lightbox.value ? null : { ...lightbox.value, index }),
});
function openFrame(page: number, index: number): void {
  lightbox.value = { page, index };
}

// ── Zoom and the window's shade ──────────────────────────────────────────────
/** A moment of the zoomed range, as the axis's ticks word it. */
function formatTick(at: number): string {
  return formatAxisTick(at, data.value?.failureAt ?? 0, domain.value);
}
/** The default window, shaded in the whole-test view. */
const windowShade = computed<TimelineDomain | null>(() => {
  const tl = data.value;
  if (!tl || zoom.value || mode.value !== 'whole' || tl.window.end <= tl.window.start) return null;
  return { start: tl.window.start, end: tl.window.end };
});

// ── Resources rows ───────────────────────────────────────────────────────────
// Off until the viewer turns them on: what the test's worker and its browsers
// used while it ran, and the pages open in that worker, under the lanes.
const {
  show: showResources,
  rows: resourceRows,
  on: resourcesOn,
  shownRows: shownResourceRows,
  factsText: resourceFactsText,
} = useTimelineResources(() => data.value?.resources);

// ── The key ──────────────────────────────────────────────────────────────────
const WARNING_COLOR = 'var(--ui-warning)';

const PAUSED_COLOR = 'rgb(107, 114, 128)';

// The axis draws the Calls band when a shown step has a call site, and the Paused band when a stop is in the window.
const hasCallBand = computed(() => callSpans(shownLanes.value.steps).length > 0);
const hasPauseBand = computed(() => pausesInWindow(data.value?.pauses ?? [], domain.value).length > 0);

const legendItems = computed(() => {
  const items: { color: string; label: string }[] = [];
  if (hasCallBand.value) items.push({ color: 'rgb(129, 140, 248)', label: 'Calls' });
  if (hasPauseBand.value) items.push({ color: PAUSED_COLOR, label: 'Paused' });
  if (visibleLanes.value.includes('steps')) {
    items.push({ color: STATUS_PALETTE.failed.color, label: 'Failed step' });
    items.push({ color: 'rgb(156, 163, 175)', label: 'Step' });
  }
  if (visibleLanes.value.includes('pages')) items.push({ color: 'rgb(99, 102, 241)', label: 'Page' });
  if (visibleLanes.value.includes('network')) items.push({ color: 'rgb(56, 189, 248)', label: 'Request' });
  if (visibleLanes.value.includes('console')) items.push({ color: 'rgb(245, 158, 11)', label: 'Console' });
  if (visibleLanes.value.includes('output')) items.push({ color: 'rgb(156, 163, 175)', label: 'Output' });
  if (visibleLanes.value.includes('dialogs')) items.push({ color: 'rgb(20, 184, 166)', label: 'Dialog' });
  if (visibleLanes.value.includes('backend')) items.push({ color: 'rgb(139, 92, 246)', label: 'Backend' });
  return items;
});

// Beside the type chips, which key the lanes, the key keeps what they do not
// say: the color of a failure or error, the tone of a warning. The Calls band
// carries its own label on the axis, so the key fits on the chips' row.
const markKeyItems = computed(() => {
  const items: { color: string; label: string }[] = [];
  items.push({ color: STATUS_PALETTE.failed.color, label: 'Failed or error' });
  if (shownWindowItems.value.some((item) => timelineItemSeverity(item) === 'warning')) {
    items.push({ color: WARNING_COLOR, label: 'Warning' });
  }
  return items;
});

// ── Hover across the axis and the list ───────────────────────────────────────
// Hovering a row marks its bar on the axis, and hovering a bar marks its row.
const hotItemId = ref<string | null>(null);
const markedItemId = ref<string | null>(null);
watch(
  () => props.testRunsCaseId,
  () => {
    hotItemId.value = null;
    markedItemId.value = null;
  },
);

// ── The merged steps table ───────────────────────────────────────────────────
// One row per step, with network / console / backend items interleaved in time
// order. A failing execution reads the rows off the axis window and the type
// filter (so both toggles drive the table too) and shows each row's offset from
// the failure; a passing one lists every step off the prop, without offsets.
// The rows then fold into sections: the setup and teardown hooks around the
// test body.
const tree = computed(() => buildStepTreeView(props.steps, props.error));

/** How long the test stood paused while a step ran: from its timeline item, else from the execution's stops. */
function stepPausedMs(row: StepRow): number {
  if (row.item) return row.item.paused ?? 0;
  return pausedOverlap(row.step.startTime, row.step.duration, props.pauses ?? []);
}

/** A row before the list places it: what the step tree and the window say of it. */
type StepRow = Omit<TimelineStepEntry, 'key' | 'nested' | 'cited' | 'bar' | 'group' | 'pausedMs'>;
type EventRow = Pick<TimelineEventEntry, 'kind' | 'item'>;
type MergedRow = StepRow | EventRow;

function stepRow(step: PerformanceStep, index: number, item: TimelineItem | null): StepRow {
  return {
    kind: 'step',
    item,
    step,
    index,
    role: tree.value.roles[index] ?? null,
    failing: index === tree.value.failingIndex,
    recovered: tree.value.roles[index] === 'recovered',
    level: tree.value.level[index] ?? 0,
  };
}

const mergedRows = computed<MergedRow[]>(() => {
  const hidden = tree.value.hidden;
  if (showAxis.value) {
    return shownWindowItems.value.flatMap<MergedRow>((item) => {
      if (item.kind !== 'step') return [{ kind: 'event', item }];
      const index = item.ref.index;
      const step = props.steps[index];
      return step && !hidden.has(index) ? [stepRow(step, index, item)] : [];
    });
  }
  return props.steps.flatMap<MergedRow>((step, index) => (hidden.has(index) ? [] : [stepRow(step, index, null)]));
});

// ── Setup and teardown sections ──────────────────────────────────────────────
// The hooks and fixtures before and after the test body fold into one header
// row each; a section opens by itself when the failure happened in it.
const failingPhase = computed<StepPhase | null>(() => {
  const failing = tree.value.failingIndex;
  return failing === null ? null : (tree.value.phases[failing] ?? null);
});
const openSections = ref<Set<StepPhase>>(new Set());
function resetOpenSections() {
  const phase = failingPhase.value;
  openSections.value = new Set(phase && phase !== 'body' ? [phase] : []);
}
watch(() => props.testRunsCaseId, resetOpenSections, { immediate: true });
function toggleSection(section: TimelineSection) {
  if (section === 'passed') {
    passedFolded.value = !passedFolded.value;
    return;
  }
  const next = new Set(openSections.value);
  if (next.has(section)) next.delete(section);
  else next.add(section);
  openSections.value = next;
}

const SECTION_LABEL: Record<StepPhase, string> = { setup: 'Setup', body: 'Test', teardown: 'Teardown' };

// ── The rows that passed before the failure ──────────────────────────────────
// They fold under one Passed row of the test body, which opens them in place;
// the choice is kept per browser.
const passedFolded = useTimelinePassedFold();

/** Whether a row's duration stands out, by the rule its duration column reads (`durationStandout`). */
function rowStandsOut(row: MergedRow): boolean {
  if (row.kind === 'step') {
    if (tree.value.groups.has(row.index)) return false;
    const own = Math.max(0, (row.step.duration ?? 0) - stepPausedMs(row));
    return durationStandout({ ms: own, testMs: props.durationMs, usualMs: row.item?.usual ?? null }) !== null;
  }
  const ms = row.item.duration;
  return (
    ms != null && durationStandout({ ms, testMs: requestTestMs(row.item), usualMs: row.item.usual ?? null }) !== null
  );
}

/**
 * The rows of the test body that fold under the Passed row, for an execution
 * that failed: never a row of the Setup or Teardown sections, a problem, a
 * duration that stands out or what Most likely cites (`passedRowsToFold`).
 */
const passedRows = computed<Set<MergedRow>>(() => {
  if (!props.hasError) return new Set();
  const rows = mergedRows.value;
  const body = new Set(rowBlocks.value.filter((block) => block.section === 'body').flatMap((block) => block.rows));
  const folded = passedRowsToFold(
    rows.map((row) => ({
      step: row.kind === 'step' ? { level: row.level, passed: row.role === null, failing: row.failing } : null,
      keep:
        !body.has(row) ||
        isCited(row.item) ||
        rowStandsOut(row) ||
        (row.kind === 'event' && timelineItemSeverity(row.item) !== null),
    })),
  );
  return new Set(folded.map((i) => rows[i]!));
});

/** Where a row sits on the clock, in ms: on the axis's clock, else from the step's own start. */
function rowSpan(row: MergedRow): [number, number] | null {
  if (row.item) return [row.item.at, row.item.at + (row.item.duration ?? 0)];
  if (row.kind !== 'step' || row.step.startTime == null) return null;
  const start = new Date(row.step.startTime).getTime();
  return Number.isFinite(start) ? [start, start + (row.step.duration ?? 0)] : null;
}

/** What the Passed row says it folds, one count per type, and how long from the first to the end of the last. */
function passedFoldEntry(rows: MergedRow[], open: boolean, key: string): TimelineSectionEntry {
  const counts = new Map<string, number>();
  let start = Infinity;
  let end = -Infinity;
  for (const row of rows) {
    const lane = row.kind === 'step' ? 'steps' : row.item.lane;
    counts.set(lane, (counts.get(lane) ?? 0) + 1);
    const span = rowSpan(row);
    if (span) {
      start = Math.min(start, span[0]);
      end = Math.max(end, span[1]);
    }
  }
  const first = rows[0]!;
  return {
    kind: 'section',
    key,
    section: 'passed',
    label: 'Passed',
    summary: passedFoldSummary(
      TIMELINE_TYPES.map((lane) => ({
        count: counts.get(lane) ?? 0,
        one: TIMELINE_TYPE_META[lane].one,
        many: TIMELINE_TYPE_META[lane].many,
      })),
    ),
    durationMs: end > start ? end - start : 0,
    failed: false,
    holdsFailure: false,
    open,
    at: first.kind === 'step' ? (first.item?.at ?? null) : first.item.at,
  };
}

/** A row as the list shows it: its key, whether a section holds it, what Most likely cites, its duration's bar. */
function entryOf(row: MergedRow, nested: boolean): TimelineStepEntry | TimelineEventEntry {
  const cited = isCited(row.item);
  if (row.kind === 'step') {
    return {
      ...row,
      key: `s-${row.index}`,
      nested,
      cited,
      bar: stepBar(row),
      group: tree.value.groups.has(row.index),
      pausedMs: stepPausedMs(row),
    };
  }
  return { ...row, key: row.item.id, nested, cited, bar: itemBar(row.item), testMs: requestTestMs(row.item) };
}

/** The rows in consecutive sections: the setup and teardown hooks around the test body. */
const rowBlocks = computed(() =>
  groupRowsBySection(mergedRows.value, (row) =>
    row.kind === 'step' ? (tree.value.phases[row.index] ?? 'body') : null,
  ),
);

const renderList = computed<TimelineEntry[]>(() => {
  const out: TimelineEntry[] = [];
  rowBlocks.value.forEach((block, b) => {
    if (block.section === 'body') {
      const folded = block.rows.filter((row) => passedRows.value.has(row));
      for (const row of block.rows) {
        if (row === folded[0]) out.push(passedFoldEntry(folded, !passedFolded.value, `section-passed-${b}`));
        if (!passedRows.value.has(row) || !passedFolded.value) out.push(entryOf(row, false));
      }
      return;
    }
    const summary = tree.value.sections[block.section];
    const open = openSections.value.has(block.section);
    const first = block.rows[0]!;
    out.push({
      kind: 'section',
      key: `section-${block.section}-${b}`,
      section: block.section,
      label: SECTION_LABEL[block.section],
      summary: summary ? sectionSummaryText(summary) : '',
      durationMs: summary?.durationMs ?? 0,
      failed: Boolean(summary?.failed),
      holdsFailure: failingPhase.value === block.section,
      open,
      at: first.kind === 'step' ? (first.item?.at ?? null) : first.item.at,
    });
    if (open) for (const row of block.rows) out.push(entryOf(row, true));
  });
  return out;
});

// ── How the list shows the page ──────────────────────────────────────────────
// With frames, each row of the list can show the page, three ways the reader
// switches between (kept in a cookie): the side panel, a hover card or
// thumbnails (`TimelineStepList`).
const pageView = useTimelinePageView();
const PAGE_VIEW_CHOICES: readonly { value: PageView; label: string; title: string }[] = [
  {
    value: 'panel',
    label: 'Side panel',
    title: 'The page of the hovered or picked row beside the list, under the row on a narrower screen',
  },
  { value: 'hover', label: 'Hover card', title: 'The page before and after the row under the pointer' },
  { value: 'thumbs', label: 'Thumbnails', title: 'The page after each row, in a column of the list' },
];
// The table shows from `md`, the stacked cards below.
const tableShown = useMediaQuery('(min-width: 48rem)');
// The stacked cards have no hover: their switch offers the side panel (a tap opens the page under the card) and the thumbnails.
const PAGE_VIEW_OPTIONS = computed(() =>
  tableShown.value ? PAGE_VIEW_CHOICES : PAGE_VIEW_CHOICES.filter((option) => option.value !== 'hover'),
);
const shownPageView = computed<PageView>(() =>
  !tableShown.value && pageView.value === 'hover' ? 'panel' : pageView.value,
);

// Step locations read relative to the project: the run's working directory,
// else the root found from the test's own file.
const locationRoot = computed(() =>
  resolveLocationRoot(stepLocations(props.steps), props.testFilePath ?? null, props.workingDir),
);
function displayLocation(location: string): string {
  return stripLocationRoot(location, locationRoot.value);
}

// The steps of the test body that did the work: listed, and holding no other
// step (a test.step's time is its children's).
const bodyLeafIndices = computed(() =>
  props.steps
    .map((_, i) => i)
    .filter((i) => tree.value.phases[i] === 'body' && !tree.value.hidden.has(i) && !tree.value.groups.has(i)),
);

// A setup failure stops the test before its body; a body with no steps of its
// own (a test that makes no Playwright calls) still ran.
const bodyNeverRan = computed(() => bodyLeafIndices.value.length === 0 && Boolean(tree.value.sections.setup?.failed));

// Per-category rollup for the summary line above the table, over the test
// body's steps, each without the time the test stood paused while it ran;
// setup and teardown follow as one figure each, then the time paused.
const stepSummary = computed(() => {
  const pauses = props.pauses ?? [];
  const byCat = new Map<string, { count: number; duration: number }>();
  for (const i of bodyLeafIndices.value) {
    const s = props.steps[i]!;
    const entry = byCat.get(s.category) ?? { count: 0, duration: 0 };
    entry.count += 1;
    entry.duration += (s.duration || 0) - pausedOverlap(s.startTime, s.duration, pauses);
    byCat.set(s.category, entry);
  }
  return Array.from(byCat, ([category, v]) => ({ category, ...v })).sort((a, b) => b.duration - a.duration);
});
const pausedTotal = computed(() => {
  const pauses = props.pauses ?? [];
  if (pauses.length === 0) return 0;
  const start = Math.min(...pauses.map((p) => p.startedAt));
  const end = Math.max(...pauses.map((p) => p.startedAt + p.duration));
  return pausedOverlap(start, end - start, pauses);
});
const sectionTimes = computed(() =>
  (['setup', 'teardown'] as const).flatMap((section) => {
    const summary = tree.value.sections[section];
    return summary && summary.durationMs > 0
      ? [{ label: SECTION_LABEL[section].toLowerCase(), ms: summary.durationMs }]
      : [];
  }),
);

const maxStepDuration = computed(() =>
  mergedRows.value.reduce((m, row) => (row.kind === 'step' ? Math.max(m, row.step.duration || 0) : m), 0),
);

// With an axis, every row is a timeline item, and its bar reads on the test's
// clock: from the test's start, as long as the test (else up to the timeline's
// end). A step's bar and a request's bar line up, a request that outlasts the
// test runs to the end of its track, and evidence stamped before the test
// started never pushes the bars right.
const track = computed<BarTrack>(() =>
  data.value ? testTrack(data.value, props.durationMs) : { start: 0, length: 1 },
);
function itemBar(item: TimelineItem): BarPlace {
  return barPlace(item.at, item.duration, track.value);
}
function stepBar(row: StepRow): BarPlace {
  return row.item ? itemBar(row.item) : stepBarStyle(row.step);
}

const timelinePauses = computed(() => timelinePauseSpans(data.value));

/**
 * The test time a request's share reads: the test's duration, or for a request that ran while the test stood paused
 * at Piwi's pause bar, the test's span on the clock, which holds the stops as the request's own time does.
 */
function requestTestMs(item: TimelineItem): number | null {
  const pauses = timelinePauses.value;
  if (pauses.length > 0 && pausedOverlap(item.at, item.duration, pauses) > 0) return track.value.length;
  return props.durationMs;
}

// Without an axis, a true waterfall needs a startTime on every step (only a
// recent reporter records them); otherwise the bars fall back to left-aligned
// magnitude.
const ownTrack = computed(() => stepsTrack(props.steps, props.durationMs, props.pauses ?? []));

/** Bar place for a step: a real waterfall when timings exist, else magnitude. */
function stepBarStyle(step: PerformanceStep): BarPlace {
  if (ownTrack.value) return barPlace(step.startTime as number, step.duration, ownTrack.value);
  const width = maxStepDuration.value > 0 ? Math.max(2, ((step.duration || 0) / maxStepDuration.value) * 100) : 0;
  return { left: 0, width };
}

// A request (or one of its backend logs) and a console entry are marked in their
// own tab; a step or a dialog only opens it. What only the trace recorded (a
// page's event, the test's output) opens the trace view at the action running
// then, on its Console tab for the output.
function revealItem(item: TimelineItem) {
  if (item.ref.section === 'trace') {
    const steps = (data.value?.lanes.steps ?? []).filter((step) => step.actionId);
    const action = stepAt(steps, item.at)?.actionId ?? steps.findLast((step) => step.at <= item.at)?.actionId;
    void navigateTo(
      traceViewPath(props.testRunsCaseId, {
        ...(action ? { action } : {}),
        ...(item.kind === 'output' ? { tab: 'console' as const } : {}),
      }),
    );
    return;
  }
  const sectionId = SECTION_ACTION[item.ref.section];
  const marksRow = item.ref.section !== 'steps' && item.ref.section !== 'dialogs';
  if (locator.canLocate(sectionId)) locator.open(sectionId, marksRow ? item.ref.index : undefined);
}
</script>

<template>
  <SectionCard
    v-if="steps.length > 0 || (data && placedCount >= 2)"
    :embedded="embedded"
    :icon="embedded ? undefined : showAxis ? 'i-lucide-activity' : 'i-lucide-list-checks'"
    :title="embedded ? '' : showAxis ? 'Failure timeline' : 'Steps'"
    :count="embedded ? null : showAxis ? null : steps.length || null"
    :help="embedded ? undefined : 'case.timeline'"
  >
    <div class="space-y-3">
      <!-- One row: the window, the type filter and the key. The window and the
           chips both drive the axis and the table below; the chips key the
           lanes and the key the other marks. A window with a single type has
           nothing to filter and keeps the full legend. -->
      <div v-if="showAxis" class="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div
          role="group"
          aria-label="Timeline window"
          class="inline-flex shrink-0 gap-0.5 rounded-md bg-elevated/60 p-0.5"
        >
          <button
            v-for="option in WINDOW_MODES"
            :key="option.value"
            type="button"
            :aria-pressed="!zoom && mode === option.value ? 'true' : 'false'"
            class="rounded px-2 py-0.5 text-xs whitespace-nowrap outline-none transition-colors focus-visible:outline-2 focus-visible:outline-primary"
            :class="!zoom && mode === option.value ? SEGMENTED_SELECTED_CLASS : 'text-muted hover:text-default'"
            @click="pickMode(option.value)"
          >
            {{ option.label }}
          </button>
        </div>
        <span v-if="zoom" class="inline-flex items-center gap-1.5 text-xs text-muted tabular-nums">
          {{ formatTick(zoom.start) }} to {{ formatTick(zoom.end) }}
          <UButton
            size="xs"
            color="neutral"
            variant="outline"
            data-testid="timeline-zoom-reset"
            title="Show the window again (a double-click on the axis, off the Screen lane, does it too)"
            @click="zoom = null"
          >
            Reset zoom
          </UButton>
        </span>
        <TimelineTypeFilter
          v-if="showTypeFilter"
          :types="windowTypes"
          :items="windowItems"
          :hidden="hiddenTypes"
          @toggle="toggleType($event, windowTypes)"
          @only="onlyType"
          @show-all="showAllTypes"
        />
        <TimelineToggle
          v-if="framePages.length > 0"
          v-model="showScreen"
          data-testid="timeline-screen-toggle"
          icon="i-lucide-film"
          label="Screen"
          title-on="Hide the page as the trace recorded it"
          title-off="Show the page as the trace recorded it"
        />
        <TimelineToggle
          v-if="resourceRows.length > 0"
          v-model="showResources"
          data-testid="timeline-resources-toggle"
          icon="i-lucide-cpu"
          label="Resources"
          title-on="Hide the CPU, memory and open pages of the worker that ran the test"
          title-off="Show the CPU, memory and open pages of the worker that ran the test"
        />
        <ChartLegend :items="showTypeFilter ? markKeyItems : legendItems" class="ml-auto" />
      </div>

      <TimelineAxis
        v-if="showAxis && data"
        :timeline="data"
        :lanes="shownLanes"
        :domain="domain"
        :shade="windowShade"
        :frames="screenFrames"
        :resources="shownResourceRows"
        :hot-item-id="hotItemId"
        :display-location="displayLocation"
        @zoom="zoom = $event"
        @reveal="revealItem"
        @open-frame="openFrame"
        @hover="markedItemId = $event"
      />

      <!-- What the test measured itself. -->
      <p
        v-if="showAxis && resourcesOn && resourceFactsText"
        data-testid="timeline-resources-facts"
        class="text-xs text-muted tabular-nums"
      >
        {{ resourceFactsText }}
      </p>

      <ScreenshotLightbox v-model="lightboxIndex" :images="lightboxImages" :subject="subject" />

      <!-- Filmstrip: the page before each step, from this run's trace screen snapshots, where no lane shows the page. -->
      <TraceFilmstrip
        v-if="!screenOn"
        :test-runs-case-id="testRunsCaseId"
        :error="error"
        :failed="executionFailed(status)"
        :subject="subject"
      />

      <!-- Estimated-positions note -->
      <p v-if="showAxis && data?.estimated" class="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-1">
        <UIcon name="i-lucide-info" class="size-3.5 shrink-0" />
        Step positions are derived from durations — this run’s reporter did not record step start times.
      </p>

      <!-- The failure happened outside any recorded step. -->
      <UAlert
        v-if="isFailedStatus(status ?? '') && mergedRows.length > 0 && tree.failingIndex === null"
        color="warning"
        variant="subtle"
        icon="i-lucide-info"
        title="The failure was not captured at step level"
        description="The test failed, but none of the recorded steps is marked failed — the error happened outside the step list."
      />

      <template v-if="steps.length > 0">
        <!-- Per-category summary line: the test body's steps, then setup and teardown -->
        <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p class="text-xs text-muted tabular-nums" data-testid="timeline-step-summary">
            <template v-if="bodyLeafIndices.length"
              >{{ bodyLeafIndices.length }} step{{ bodyLeafIndices.length === 1 ? '' : 's' }}</template
            >
            <template v-else-if="bodyNeverRan">The test body never ran</template>
            <template v-else>No steps in the test body</template>
            <template v-for="c in stepSummary" :key="c.category"
              ><span aria-hidden="true"> · </span>{{ c.category }} ×{{ c.count }} <DurationValue :ms="c.duration"
            /></template>
            <template v-for="t in sectionTimes" :key="t.label"
              ><span aria-hidden="true"> · </span>{{ t.label }} <DurationValue :ms="t.ms"
            /></template>
            <template v-if="pausedTotal > 0"
              ><span aria-hidden="true"> · </span>paused <DurationValue :ms="pausedTotal"
            /></template>
          </p>
          <div v-if="screenOn" class="ml-auto flex items-center gap-2">
            <span class="text-xs text-muted">Show the page</span>
            <div
              role="group"
              aria-label="How the list shows the page"
              class="inline-flex shrink-0 gap-0.5 rounded-md bg-elevated/60 p-0.5"
              data-testid="timeline-page-view"
            >
              <button
                v-for="option in PAGE_VIEW_OPTIONS"
                :key="option.value"
                type="button"
                :title="option.title"
                :aria-pressed="shownPageView === option.value ? 'true' : 'false'"
                class="rounded px-2 py-0.5 text-xs whitespace-nowrap outline-none transition-colors focus-visible:outline-2 focus-visible:outline-primary"
                :class="shownPageView === option.value ? SEGMENTED_SELECTED_CLASS : 'text-muted hover:text-default'"
                @click="pageView = option.value"
              >
                {{ option.label }}
              </button>
            </div>
          </div>
        </div>

        <TimelineStepList
          :entries="renderList"
          :test-runs-case-id="testRunsCaseId"
          :status="status"
          :timeline="data ?? null"
          :times="showAxis"
          :duration-ms="durationMs"
          :frames="screenFrames"
          :page-view="pageView"
          :marked-item-id="markedItemId"
          :display-location="displayLocation"
          :project-key="projectKey"
          :project-name="projectName"
          @toggle-section="toggleSection"
          @reveal="revealItem"
          @open-frame="openFrame"
          @hover="hotItemId = $event"
        >
          <!-- The page at the failing step: screenshot, DOM and ARIA, in the step's own block. -->
          <template #failing="{ entry, layout }">
            <FailingStepSnapshot
              :data-shot="layout === 'card' ? 'failing-step-evidence' : undefined"
              :test-runs-case-id="testRunsCaseId"
              :attachments="attachments"
              :aria-snapshot="ariaSnapshot"
              :step="stepLabel(entry.step)"
              :error="error || entry.step.error?.message"
              :subject="subject"
              class="mt-2.5"
            />
          </template>
        </TimelineStepList>
      </template>
      <EmptyState v-else icon="i-lucide-list-checks" text="No steps recorded for this execution" />
    </div>
  </SectionCard>
</template>
