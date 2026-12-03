<script setup lang="ts">
/**
 * The Timeline's list: the rows the host gives it, in order. A step's row carries its outcome mark, its title (the
 * failed step in the failed outcome color, a caught error muted), its parameters opening from its title, its error,
 * its call site and its duration; a request's, a console entry's, a dialog's or a backend log entry's row sits between
 * them, a click showing it in its own tab (`reveal`). A section's row folds its rows (`toggle-section`). With `times`,
 * each row shows its time from the failure. Below `md` the rows are stacked cards, from `md` a table.
 *
 * With the trace's frames, each row can show the page, as `pageView` says: the side panel, where from `xl` a panel
 * beside the table shows the hovered row's page, else the picked one (the failing step before it ran until a row's
 * time, a row or a moment is picked); a hover card, the page before and after the row under the pointer; or
 * thumbnails, a column of the page after each row. Where no side panel shows, a row's time opens the page under that
 * row. Hovering a row marks its bar on the axis (`hover`), and the row of the bar the axis has under its pointer is
 * marked (`markedItemId`). The failing step's own block comes from the `failing` slot.
 */
import type { FailureTimeline, TimelineItem } from '#shared/failure-timeline';
import type { PerformanceStep } from '~~/types/api';
import { isPageErrorType } from '#shared/console-entries';
import { TIMELINE_TYPE_META, timelineItemSeverity } from '~/utils/timeline-type-filter';
import OpenInIdeLink from '../shared/OpenInIdeLink.vue';
import ChartTooltip from '../shared/ChartTooltip.vue';
import StepLabel from './StepLabel.vue';
import StepStatusMark from './StepStatusMark.vue';
import StepParams from './StepParams.vue';
import TimelineDuration from './TimelineDuration.vue';
import TimelinePagePanel from './TimelinePagePanel.vue';
import TimelineRowThumbnail from './TimelineRowThumbnail.vue';
import type { TimelineEntry, TimelineSection, TimelineStepEntry } from '~/utils/timeline-rows';
import {
  clampFrameAspect,
  frameAspect,
  pageInFront,
  stepFrames,
  subjectMoment,
  type PageSubject,
  type PageView,
  type ScreenFrames,
} from '~/utils/timeline-frames';
import { formatFromFailure, placeFloating, stepLabelAt } from '~/utils/timeline-axis';
import { traceViewPath } from '~/utils/trace-view-url';
import { orderedStepParams, stepLabel } from '@piwitests/core/step-analysis';

const props = defineProps<{
  /** The rows, section rows included, in the order they show. */
  entries: TimelineEntry[];
  testRunsCaseId: number;
  /** Execution status — a did-not-run row shows a neutral step marker. */
  status?: string | null;
  /** The timeline the rows are placed on; null when the rows read the steps alone. */
  timeline?: FailureTimeline | null;
  /** Each row shows its time from the failure. */
  times?: boolean;
  /** The test's duration, in ms: a step's share of the test reads against it. */
  durationMs: number | null;
  /** The trace's frames; null when the rows show no page. */
  frames?: ScreenFrames | null;
  /** How the rows show the page. */
  pageView: PageView;
  /** The item whose mark the axis has under its pointer: its row is marked. */
  markedItemId?: string | null;
  /** A source location as the host shows it (relative to the project). */
  displayLocation: (location: string) => string;
  /** Piwi project id/name — passed to the open-in-IDE links for call sites. */
  projectKey?: string | number | null;
  projectName?: string | null;
}>();

const emit = defineEmits<{
  /** A section's row was clicked: fold or open its rows. */
  'toggle-section': [section: TimelineSection];
  /** An event's row was clicked: show its item in its own tab. */
  reveal: [item: TimelineItem];
  /** A page panel or a thumbnail was clicked: open a page's frames full screen at one of them. */
  'open-frame': [page: number, frame: number];
  /** The item of the row under a mouse pointer, or null. */
  hover: [id: string | null];
}>();

defineSlots<{
  /** The failing step's own block, under its row: in a card (`card`, below `md`) or in the table (`row`). */
  failing(props: { entry: TimelineStepEntry; layout: 'card' | 'row' }): unknown;
}>();

const failureAt = computed(() => props.timeline?.failureAt ?? 0);
function formatTime(at: number): string {
  return formatFromFailure(at, failureAt.value);
}

// ── Step parameters ──────────────────────────────────────────────────────────
// A step that carries parameters has a title that opens them; every step
// starts closed, the failing one too.
const openSteps = ref<Set<number>>(new Set());
function hasParams(step: PerformanceStep): boolean {
  return orderedStepParams(step.params).length > 0;
}
function toggleStep(index: number) {
  const next = new Set(openSteps.value);
  if (next.has(index)) next.delete(index);
  else next.add(index);
  openSteps.value = next;
}
/** The id of a step's parameter list, per layout: the phone cards and the table each render one. */
function paramsId(layout: 'card' | 'row', index: number): string {
  return `step-params-${layout}-${props.testRunsCaseId}-${index}`;
}

/** A step title's color: the failing step in the failed outcome color, a caught error muted. */
function stepTitleClass(entry: TimelineStepEntry): string {
  if (entry.failing) return `${STATUS_PALETTE.failed.text} font-medium`;
  return entry.recovered ? 'text-muted' : '';
}

/** The left inset of a step's title: its depth in the tree, plus one inside a section. */
function stepIndent(entry: TimelineStepEntry): Record<string, string> {
  const level = entry.level + (entry.nested ? 1 : 0);
  return level > 0 ? { paddingInlineStart: `${level * 1.25}rem` } : {};
}

// ── Event rows ───────────────────────────────────────────────────────────────
// An interleaved event row: its type's icon (named on hover), the kind of a
// console, backend, dialog, output or page entry as a prefix, and a request's
// duration.
function kindTag(item: TimelineItem): string {
  if (item.kind === 'console' && isPageErrorType(item.status)) return 'page error';
  if (item.kind === 'console') return `console ${item.status ?? ''}`.trim();
  if (item.kind === 'backend') return `backend ${item.status ?? ''}`.trim();
  if (item.kind === 'dialogs') return `dialog ${item.status ?? ''}`.trim();
  if (item.kind === 'output') return item.status ?? 'output';
  if (item.kind === 'pages') return item.status === 'navigation' || item.status === 'download' ? item.status : 'page';
  return '';
}
function eventIcon(item: TimelineItem): string {
  return TIMELINE_TYPE_META[item.lane]?.icon ?? 'i-lucide-dot';
}
function eventIconClass(item: TimelineItem): string {
  const severity = timelineItemSeverity(item);
  if (severity === 'error') return 'text-status-failed';
  if (severity === 'warning') return 'text-warning';
  if (item.kind === 'console') return 'text-gray-400 dark:text-gray-500';
  return TIMELINE_TYPE_META[item.lane]?.iconClass ?? '';
}
function eventTitle(item: TimelineItem): string {
  const text = kindTag(item) || TIMELINE_TYPE_META[item.lane]?.one || item.kind;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ── The page in the list ─────────────────────────────────────────────────────
const wide = useMediaQuery('(min-width: 80rem)');
// The table shows from `md`, the stacked cards below: the page opens under a row of the one on screen.
const tableShown = useMediaQuery('(min-width: 48rem)');
const framePages = computed(() => props.frames?.pages ?? []);
const pageOn = computed(() => props.frames != null);
const sidePanelOn = computed(() => pageOn.value && wide.value && props.pageView === 'panel');
const hoverCardOn = computed(() => pageOn.value && props.pageView === 'hover');
const thumbsOn = computed(() => pageOn.value && props.pageView === 'thumbs');
/** The table's column count, for a row that spans it. */
const tableCols = computed(() => (props.times ? 4 : 3) + (thumbsOn.value ? 1 : 0));
type StepPhaseView = 'before' | 'after';
const pagePick = ref<{ key: string; phase: StepPhaseView } | { at: number } | null>(null);
const inlinePick = ref<{ key: string; phase: StepPhaseView } | null>(null);
const hoverKey = ref<string | null>(null);
watch(
  () => props.testRunsCaseId,
  () => {
    openSteps.value = new Set();
    pagePick.value = null;
    inlinePick.value = null;
    hoverKey.value = null;
  },
);
// Without frames the rows show no page: one opened under a row closes, and the side panel forgets its pick.
watch(
  () => props.frames == null,
  (off) => {
    if (!off) return;
    pagePick.value = null;
    inlinePick.value = null;
  },
);

const entriesByKey = computed(() => new Map(props.entries.map((entry) => [entry.key, entry])));
const failingEntry = computed(
  () => props.entries.find((entry) => entry.kind === 'step' && entry.failing && entry.item) ?? null,
);

/** A row of the list as what the panel shows the page for; null for a section or a row off the axis. */
function rowSubject(entry: TimelineEntry | undefined | null, phase: StepPhaseView): PageSubject | null {
  if (!entry || entry.kind === 'section' || !entry.item) return null;
  const item = entry.item;
  if (entry.kind === 'step') {
    const end = item.at + (item.duration ?? 0);
    return {
      kind: 'step',
      key: entry.key,
      label: stepLabel(entry.step),
      at: item.at,
      end,
      failed: entry.failing,
      phase,
    };
  }
  if (item.kind === 'step') return null;
  return { kind: 'event', key: entry.key, label: item.label, at: item.at, event: item.kind };
}

function momentLabel(at: number): string | null {
  return stepLabelAt(props.timeline?.lanes.steps ?? [], at);
}

const panelSubject = computed<PageSubject | null>(() => {
  const tl = props.timeline;
  if (!sidePanelOn.value || !tl) return null;
  const hovered = hoverKey.value ? entriesByKey.value.get(hoverKey.value) : undefined;
  const hovering = hovered ? rowSubject(hovered, rowPhase(hovered)) : null;
  if (hovering) return hovering;
  const pick = pagePick.value;
  if (pick && 'at' in pick) return { kind: 'moment', at: pick.at, label: momentLabel(pick.at) };
  const picked = pick ? rowSubject(entriesByKey.value.get(pick.key), pick.phase) : null;
  return (
    picked ??
    rowSubject(failingEntry.value, 'before') ?? { kind: 'moment', at: tl.failureAt, label: momentLabel(tl.failureAt) }
  );
});
/** The row the side panel shows when no row is hovered. */
const pickedKey = computed(() => {
  const pick = pagePick.value;
  if (pick && 'at' in pick) return null;
  return pick && entriesByKey.value.has(pick.key) ? pick.key : (failingEntry.value?.key ?? null);
});
const inlineSubject = computed<PageSubject | null>(() =>
  inlinePick.value && !sidePanelOn.value
    ? rowSubject(entriesByKey.value.get(inlinePick.value.key), inlinePick.value.phase)
    : null,
);

/** The phase a row opens on: the picked one for the picked row, else after a step, before the failing one. */
function rowPhase(entry: TimelineEntry): StepPhaseView {
  const pick = pagePick.value;
  if (pick && 'key' in pick && pick.key === entry.key) return pick.phase;
  return entry.kind === 'step' && !entry.failing ? 'after' : 'before';
}
/** Show a row's page: in the side panel when it shows, else under the row (a second tap closes it). */
function pickRow(entry: TimelineEntry): void {
  if (entry.kind === 'section') return;
  const phase = rowPhase(entry);
  if (sidePanelOn.value) pagePick.value = { key: entry.key, phase };
  else inlinePick.value = inlinePick.value?.key === entry.key ? null : { key: entry.key, phase };
}
/** A click on a step row picks it, unless it lands on something of its own (a button, a link, a view). */
function onStepRowClick(event: MouseEvent, entry: TimelineEntry): void {
  if (!pageOn.value || window.getSelection()?.toString()) return;
  if ((event.target as Element).closest('button, a, input, iframe, [role="tab"], [role="tablist"]')) return;
  pickRow(entry);
}
/** The pointer reached the side panel: the row it shows becomes the pick, so the panel's controls act on it. */
function keepHoveredRow(): void {
  const entry = hoverKey.value ? entriesByKey.value.get(hoverKey.value) : undefined;
  if (entry && entry.kind !== 'section') pagePick.value = { key: entry.key, phase: rowPhase(entry) };
  hoverKey.value = null;
}
function onPanelPhase(phase: StepPhaseView): void {
  const subject = panelSubject.value;
  if (subject?.kind === 'step') pagePick.value = { key: subject.key, phase };
}
function onInlinePhase(phase: StepPhaseView): void {
  if (inlinePick.value) inlinePick.value = { ...inlinePick.value, phase };
}
function openFrame(page: number, frame: number): void {
  emit('open-frame', page, frame);
}

/** A row under a mouse pointer is hovered; a tap picks a row through its click instead. */
function onRowEnter(event: PointerEvent, entry: TimelineEntry): void {
  if (event.pointerType === 'mouse') hoverKey.value = entry.key;
}
/** Over a block of its own (a page panel, the failing step's views), a row is no longer hovered. */
function onRowBlockEnter(): void {
  if (!sidePanelOn.value) hoverKey.value = null;
}
/** Back from the block onto the rest of its row. */
function onRowBlockLeave(entry: TimelineEntry): void {
  if (!sidePanelOn.value) hoverKey.value = entry.key;
}

// The hover card follows the pointer over a row, kept inside the window.
const HOVER_CARD_W = 368;
const screenAspect = computed(() => frameAspect(framePages.value));
/** The card's height: one image across it, or two side by side, at the pages' aspect, and two lines. */
const hoverCardHeight = computed(() => {
  const across = (hoverCard.value?.shots.length ?? 2) > 1 ? HOVER_CARD_W / 2 : HOVER_CARD_W;
  return across / clampFrameAspect(screenAspect.value) + 60;
});
const hoverCardPos = reactive({ x: 0, y: 0 });
function onRowMove(event: MouseEvent): void {
  if (hoverCardOn.value) placeFloating(hoverCardPos, event, HOVER_CARD_W, hoverCardHeight.value);
}
/** The image of the page a placement names, with its caption. */
function placedShot(place: { page: number; frame: number } | null, caption: string, at: number) {
  const frame = place ? framePages.value[place.page]?.frames[place.frame] : null;
  return frame && props.frames
    ? { src: props.frames.url(frame.name), caption: `${caption} · ${formatTime(at)}` }
    : null;
}
/** The hovered row's page: before and after a step, when it happened for an event. */
const hoverCard = computed(() => {
  const tl = props.timeline;
  if (!hoverCardOn.value || !hoverKey.value || !tl) return null;
  const subject = rowSubject(entriesByKey.value.get(hoverKey.value), 'before');
  if (!subject || subject.kind === 'moment') return null;
  if (subject.kind === 'event') {
    const shot = placedShot(pageInFront(framePages.value, subject.at), 'When it happened', subject.at);
    return shot ? { shots: [shot], unchanged: false, failedLast: false } : null;
  }
  const frames = stepFrames(framePages.value, subject, tl.failureAt, props.frames?.sampled ?? false);
  const afterAt = subjectMoment({ ...subject, phase: 'after' }, tl.failureAt);
  const shots = [
    placedShot(frames.before, 'Before', subject.at),
    placedShot(frames.after, subject.failed ? 'At the failure' : 'After', afterAt),
  ].filter((shot) => shot != null);
  return shots.length ? { shots, unchanged: frames.unchanged, failedLast: subject.failed } : null;
});

/**
 * A row's thumbnail: the page after a step, before the failing one ran (its
 * block shows the page at the failure), when an event happened.
 */
function rowFrame(entry: TimelineEntry): { page: number; frame: number; src: string; time: string } | null {
  const tl = props.timeline;
  const failing = entry.kind === 'step' && entry.failing;
  const subject = thumbsOn.value && tl ? rowSubject(entry, failing ? 'before' : 'after') : null;
  if (!subject || !tl || !props.frames) return null;
  const at = subjectMoment(subject, tl.failureAt);
  const place = pageInFront(framePages.value, at);
  const frame = place ? framePages.value[place.page]!.frames[place.frame]! : null;
  return place && frame ? { ...place, src: props.frames.url(frame.name), time: formatTime(at) } : null;
}
function openRowFrame(entry: TimelineEntry): void {
  const frame = rowFrame(entry);
  if (frame) openFrame(frame.page, frame.frame);
}

/** The item of the hovered row, whose bar the axis marks. */
const hotItemId = computed(() => {
  const entry = hoverKey.value ? entriesByKey.value.get(hoverKey.value) : undefined;
  return entry && entry.kind !== 'section' ? (entry.item?.id ?? null) : null;
});
watch(hotItemId, (id) => emit('hover', id));
/** A row whose bar is hovered, or that is hovered itself. */
function isHotRow(entry: TimelineEntry): boolean {
  return (
    entry.kind !== 'section' &&
    entry.item != null &&
    (hoverKey.value === entry.key || props.markedItemId === entry.item.id)
  );
}
/** The row background: the picked row's selection, else the hover mark. */
function rowStateClass(entry: TimelineEntry): string {
  if (sidePanelOn.value && pickedKey.value === entry.key && !hoverKey.value) return SELECTED_ROW_CLASS;
  if (!isHotRow(entry)) return '';
  const failed = entry.kind === 'step' ? entry.failing : entry.kind === 'event' && entry.item.failed;
  return failed ? 'ring-1 ring-inset ring-accented' : 'bg-elevated/50';
}
/** A row's time as a button: it shows the page at that moment, beside the list or under the row. */
function timeButtonAttrs(entry: TimelineEntry) {
  const at = entry.kind !== 'section' && entry.item ? formatTime(entry.item.at) : '';
  return {
    type: 'button' as const,
    class:
      'rounded underline decoration-dotted underline-offset-2 hover:decoration-solid hover:text-default outline-none focus-visible:outline-2 focus-visible:outline-primary',
    title: 'Show the page at this moment',
    'aria-label': `Show the page at ${at}`,
    'aria-pressed': sidePanelOn.value ? pickedKey.value === entry.key : undefined,
    'aria-expanded': sidePanelOn.value ? undefined : inlinePick.value?.key === entry.key,
  };
}
/** What every page panel under a row is given. */
const inlinePanelProps = computed(() => ({
  pages: framePages.value,
  frameUrl: props.frames?.url ?? ((name: string) => name),
  formatTime,
  failureAt: failureAt.value,
  sampled: props.frames?.sampled ?? false,
  onOpen: openFrame,
  onPhase: onInlinePhase,
}));
</script>

<template>
  <!-- Phone layout (below `md`): one stacked card per row, so the Step and
       Duration columns are never cut and the page never scrolls sideways.
       The `md`-and-up table below carries the same rows unchanged. -->
  <div class="md:hidden space-y-2">
    <template v-for="entry in entries" :key="`m-${entry.key}`">
      <!-- A setup / teardown section: one row that folds its hooks and fixtures -->
      <button
        v-if="entry.kind === 'section'"
        type="button"
        class="flex w-full items-start gap-2 rounded-lg border border-default bg-elevated/40 p-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-primary"
        :aria-expanded="entry.open ? 'true' : 'false'"
        @click="emit('toggle-section', entry.section)"
      >
        <UIcon
          :name="entry.open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
          class="mt-0.5 size-4 shrink-0 text-muted"
        />
        <span class="min-w-0 flex-1">
          <span class="flex items-center gap-2 text-sm">
            <span class="font-medium" :class="entry.failed ? STATUS_PALETTE.failed.text : ''">{{ entry.label }}</span>
            <DurationValue :ms="entry.durationMs" class="ml-auto text-xs text-muted" />
          </span>
          <span v-if="entry.summary" class="mt-0.5 block break-words text-xs text-muted">{{ entry.summary }}</span>
        </span>
      </button>

      <!-- A step row -->
      <div
        v-else-if="entry.kind === 'step'"
        class="rounded-lg border border-default p-2.5"
        :class="entry.failing ? STATUS_PALETTE.failed.tint : ''"
        :style="{ marginInlineStart: `${Math.min(entry.level + (entry.nested ? 1 : 0), 4) * 0.75}rem` }"
        :data-cited="entry.cited ? '' : undefined"
      >
        <div class="flex items-center gap-2">
          <StepStatusMark :role="entry.role" :not-run="status === 'didnotrun'" />
          <span v-if="entry.cited" class="text-xs text-muted">Cited by Most likely</span>
          <button
            v-if="times && entry.item && pageOn"
            v-bind="timeButtonAttrs(entry)"
            class="ml-auto tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap"
            @click.stop="pickRow(entry)"
          >
            {{ formatTime(entry.item.at) }}
          </button>
          <span
            v-else-if="times && entry.item"
            class="ml-auto tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap"
          >
            {{ formatTime(entry.item.at) }}
          </span>
        </div>
        <div class="mt-1.5 text-sm">
          <button
            v-if="hasParams(entry.step)"
            type="button"
            class="inline-flex max-w-full items-start gap-1 rounded text-left break-words outline-none focus-visible:outline-2 focus-visible:outline-primary"
            :class="stepTitleClass(entry)"
            :aria-expanded="openSteps.has(entry.index) ? 'true' : 'false'"
            :aria-controls="openSteps.has(entry.index) ? paramsId('card', entry.index) : undefined"
            data-testid="step-params-toggle"
            @click="toggleStep(entry.index)"
          >
            <StepLabel :step="entry.step" />
            <UIcon
              :name="openSteps.has(entry.index) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
              class="mt-0.5 size-4 shrink-0 text-muted"
            />
          </button>
          <p v-else class="break-words" :class="stepTitleClass(entry)">
            <StepLabel :step="entry.step" />
          </p>
        </div>
        <TimelineRowThumbnail
          v-if="rowFrame(entry)"
          :src="rowFrame(entry)!.src"
          :time="rowFrame(entry)!.time"
          class="mt-1.5 w-32"
          @open="openRowFrame(entry)"
        />
        <StepParams
          v-if="openSteps.has(entry.index)"
          :id="paramsId('card', entry.index)"
          :params="entry.step.params"
          class="mt-1"
        />
        <ErrorText
          v-if="entry.failing && entry.step.error?.message"
          mode="block"
          :text="entry.step.error.message"
          class="mt-1"
        />
        <div v-else-if="entry.recovered" class="mt-1">
          <p class="text-xs text-muted">Error caught, the test continued</p>
          <ErrorText v-if="entry.step.error?.message" :text="entry.step.error.message" />
        </div>
        <div
          v-if="entry.step.location || entry.item?.actionId"
          class="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-xs"
        >
          <OpenInIdeLink
            v-if="entry.step.location"
            :location="displayLocation(entry.step.location)"
            :project-key="projectKey ?? undefined"
            :project-name="projectName ?? undefined"
            class="text-gray-400 dark:text-gray-500"
          />
          <NuxtLink
            v-if="entry.item?.actionId"
            :to="traceViewPath(testRunsCaseId, { action: entry.item.actionId })"
            class="text-muted underline decoration-dotted underline-offset-2 hover:decoration-solid"
            data-testid="step-trace-view-link"
            >Open in the trace view</NuxtLink
          >
        </div>
        <TimelineDuration
          :ms="entry.step.duration"
          :test-ms="durationMs"
          :usual-ms="entry.item?.usual ?? null"
          :bar="entry.bar"
          :group="entry.group"
          :failed="entry.failing"
          :paused-ms="entry.pausedMs"
          class="mt-1.5"
        />
        <TimelinePagePanel
          v-if="!tableShown && inlineSubject && inlinePick?.key === entry.key && timeline"
          inline
          class="mt-2.5 border-t border-default pt-2.5"
          :subject="inlineSubject"
          v-bind="inlinePanelProps"
        />
        <slot v-if="entry.failing" name="failing" :entry="entry" layout="card" />
      </div>

      <!-- An interleaved network / console / backend row -->
      <div
        v-else
        class="rounded-lg border border-default p-2.5 cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/60"
        :class="entry.item.failed ? STATUS_PALETTE.failed.tint : ''"
        :style="entry.nested ? { marginInlineStart: '0.75rem' } : undefined"
        :data-cited="entry.cited ? '' : undefined"
        @click="emit('reveal', entry.item)"
      >
        <div class="flex items-start gap-2">
          <UIcon
            :name="eventIcon(entry.item)"
            class="mt-0.5 size-4 shrink-0"
            :class="eventIconClass(entry.item)"
            :title="eventTitle(entry.item)"
          />
          <span class="min-w-0 font-mono text-xs break-all text-gray-700 dark:text-gray-300">
            <span v-if="kindTag(entry.item)" class="mr-1.5 font-sans text-muted">{{ kindTag(entry.item) }}</span
            >{{ entry.item.label
            }}<span v-if="entry.item.kind === 'network'" class="text-gray-500"> → {{ entry.item.status }}</span>
          </span>
          <span v-if="entry.cited" class="ml-auto shrink-0 text-xs text-muted whitespace-nowrap"
            >Cited by Most likely</span
          >
          <button
            v-if="times && pageOn"
            v-bind="timeButtonAttrs(entry)"
            class="shrink-0 tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap"
            :class="entry.cited ? '' : 'ml-auto'"
            @click.stop="pickRow(entry)"
          >
            {{ formatTime(entry.item.at) }}
          </button>
          <span
            v-else-if="times"
            class="shrink-0 tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap"
            :class="entry.cited ? '' : 'ml-auto'"
          >
            {{ formatTime(entry.item.at) }}
          </span>
        </div>
        <TimelineRowThumbnail
          v-if="rowFrame(entry)"
          :src="rowFrame(entry)!.src"
          :time="rowFrame(entry)!.time"
          class="mt-1.5 w-32"
          @open="openRowFrame(entry)"
        />
        <TimelineDuration
          v-if="entry.item.duration != null"
          :ms="entry.item.duration"
          :test-ms="entry.testMs"
          :usual-ms="entry.item.usual ?? null"
          :bar="entry.bar"
          :failed="entry.item.failed"
          class="mt-1.5"
        />
        <TimelinePagePanel
          v-if="!tableShown && inlineSubject && inlinePick?.key === entry.key && timeline"
          inline
          class="mt-2.5 cursor-default border-t border-default pt-2.5"
          :subject="inlineSubject"
          @click.stop
          v-bind="inlinePanelProps"
        />
      </div>
    </template>
  </div>

  <!-- One table: steps, with network / console / backend items interleaved
       in time order. `min-width` keeps the columns readable while the
       wrapper (not the page) scrolls; on a phone the stacked cards above
       replace it, so the table shows from `md` up. -->
  <div
    :class="sidePanelOn ? 'hidden md:grid grid-cols-[minmax(0,1fr)_22rem] items-start gap-3' : 'hidden md:block'"
    @mouseleave="hoverKey = null"
  >
    <TableScroller min-width="34rem" :bleed="false">
      <table class="w-full min-w-[34rem] border-separate border-spacing-0 text-sm">
        <thead>
          <tr
            class="[&>th]:bg-elevated/50 [&>th]:border-y [&>th]:border-default [&>th]:px-3 [&>th]:py-2 [&>th]:text-left [&>th]:font-medium [&>th]:text-xs [&>th]:text-gray-500 dark:[&>th]:text-gray-400"
          >
            <th v-if="times" class="w-16 first:rounded-l-lg first:border-l">Time</th>
            <!-- `relative` keeps the hidden label inside the table's scroller -->
            <th class="relative w-8" :class="times ? '' : 'first:rounded-l-lg first:border-l'">
              <span class="sr-only">Kind</span>
            </th>
            <th v-if="thumbsOn" class="w-24">Page</th>
            <th>Step</th>
            <th class="w-40 last:rounded-r-lg last:border-r">Duration</th>
          </tr>
        </thead>
        <tbody @mouseleave="sidePanelOn || (hoverKey = null)">
          <template v-for="entry in entries" :key="entry.key">
            <!-- A setup / teardown section: one row that folds its hooks and fixtures -->
            <tr
              v-if="entry.kind === 'section'"
              class="bg-elevated/40 [&>td]:border-b [&>td]:border-default [&>td]:px-3 [&>td]:py-2 [&>td]:align-top"
            >
              <td v-if="times" class="tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap">
                {{ entry.at != null ? formatTime(entry.at) : '' }}
              </td>
              <td>
                <span
                  v-if="entry.failed"
                  class="inline-flex items-center justify-center size-5 rounded-full text-xs leading-none"
                  :class="STATUS_PALETTE.failed.chip"
                  :title="entry.holdsFailure ? 'The failure happened here' : 'A step failed here too'"
                  >✗</span
                >
              </td>
              <td v-if="thumbsOn" />
              <td>
                <button
                  type="button"
                  class="inline-flex max-w-full items-start gap-1.5 rounded text-left outline-none focus-visible:outline-2 focus-visible:outline-primary"
                  :aria-expanded="entry.open ? 'true' : 'false'"
                  @click="emit('toggle-section', entry.section)"
                >
                  <UIcon
                    :name="entry.open ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                    class="mt-0.5 size-4 shrink-0 text-muted"
                  />
                  <span class="font-medium" :class="entry.failed ? STATUS_PALETTE.failed.text : ''">{{
                    entry.label
                  }}</span>
                  <span v-if="entry.summary" class="min-w-0 break-words text-xs leading-5 text-muted">{{
                    entry.summary
                  }}</span>
                </button>
              </td>
              <td>
                <DurationValue :ms="entry.durationMs" class="text-sm text-muted" unit-class="opacity-60" />
              </td>
            </tr>

            <!-- A step row -->
            <template v-else-if="entry.kind === 'step'">
              <tr
                class="[&>td]:border-b [&>td]:border-default [&>td]:px-3 [&>td]:py-2 [&>td]:align-top"
                :class="[entry.failing ? STATUS_PALETTE.failed.tint : '', rowStateClass(entry)]"
                :data-cited="entry.cited ? '' : undefined"
                @pointerenter="onRowEnter($event, entry)"
                @mousemove="onRowMove"
                @click="onStepRowClick($event, entry)"
              >
                <td v-if="times" class="tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap">
                  <button
                    v-if="pageOn && entry.item"
                    v-bind="timeButtonAttrs(entry)"
                    data-testid="timeline-row-page"
                    @click.stop="pickRow(entry)"
                  >
                    {{ formatTime(entry.item.at) }}
                  </button>
                  <template v-else>{{ entry.item ? formatTime(entry.item.at) : '' }}</template>
                </td>
                <td>
                  <StepStatusMark :role="entry.role" :not-run="status === 'didnotrun'" />
                </td>
                <td v-if="thumbsOn">
                  <TimelineRowThumbnail
                    v-if="rowFrame(entry)"
                    :src="rowFrame(entry)!.src"
                    :time="rowFrame(entry)!.time"
                    class="w-20"
                    data-testid="timeline-row-thumbnail"
                    @open="openRowFrame(entry)"
                  />
                </td>
                <td class="min-w-0">
                  <div :style="stepIndent(entry)">
                    <!-- A step with parameters opens them from its title. -->
                    <div class="min-w-0">
                      <button
                        v-if="hasParams(entry.step)"
                        type="button"
                        class="inline-flex max-w-full items-start gap-1 rounded text-left break-words outline-none focus-visible:outline-2 focus-visible:outline-primary"
                        :class="stepTitleClass(entry)"
                        :aria-expanded="openSteps.has(entry.index) ? 'true' : 'false'"
                        :aria-controls="openSteps.has(entry.index) ? paramsId('row', entry.index) : undefined"
                        data-testid="step-params-toggle"
                        @click="toggleStep(entry.index)"
                      >
                        <StepLabel :step="entry.step" />
                        <UIcon
                          :name="openSteps.has(entry.index) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                          class="mt-0.5 size-4 shrink-0 text-muted"
                        />
                      </button>
                      <span v-else class="break-words" :class="stepTitleClass(entry)">
                        <StepLabel :step="entry.step" />
                      </span>
                      <span v-if="entry.cited" class="ml-1.5 text-xs text-muted whitespace-nowrap"
                        >Cited by Most likely</span
                      >
                    </div>
                    <StepParams
                      v-if="openSteps.has(entry.index)"
                      :id="paramsId('row', entry.index)"
                      :params="entry.step.params"
                      class="mt-1"
                    />
                    <ErrorText
                      v-if="entry.failing && entry.step.error?.message"
                      mode="block"
                      :text="entry.step.error.message"
                      class="mt-1"
                    />
                    <!-- Contained: the one-line error must not widen the column to its full length. -->
                    <div v-else-if="entry.recovered" class="mt-1 [contain:inline-size]">
                      <p class="text-xs text-muted">Error caught, the test continued</p>
                      <ErrorText v-if="entry.step.error?.message" :text="entry.step.error.message" />
                    </div>
                    <div
                      v-if="entry.step.location || entry.item?.actionId"
                      class="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-xs"
                    >
                      <OpenInIdeLink
                        v-if="entry.step.location"
                        :location="displayLocation(entry.step.location)"
                        :project-key="projectKey ?? undefined"
                        :project-name="projectName ?? undefined"
                        class="text-gray-400 dark:text-gray-500 break-all"
                      />
                      <NuxtLink
                        v-if="entry.item?.actionId"
                        :to="traceViewPath(testRunsCaseId, { action: entry.item.actionId })"
                        class="text-muted underline decoration-dotted underline-offset-2 hover:decoration-solid"
                        data-testid="step-trace-view-link"
                        >Open in the trace view</NuxtLink
                      >
                    </div>
                    <!-- The failing step's own block: over it, the row is no longer hovered. -->
                    <div v-if="entry.failing" @mouseenter="onRowBlockEnter" @mouseleave="onRowBlockLeave(entry)">
                      <slot name="failing" :entry="entry" layout="row" />
                    </div>
                  </div>
                </td>
                <td>
                  <TimelineDuration
                    :ms="entry.step.duration"
                    :test-ms="durationMs"
                    :usual-ms="entry.item?.usual ?? null"
                    :bar="entry.bar"
                    :group="entry.group"
                    :failed="entry.failing"
                    :paused-ms="entry.pausedMs"
                    class="min-w-[6rem]"
                  />
                </td>
              </tr>
              <tr
                v-if="tableShown && inlineSubject && inlinePick?.key === entry.key && timeline"
                @mouseenter="onRowBlockEnter"
              >
                <td :colspan="tableCols" class="border-b border-default bg-elevated/30 px-3 py-3">
                  <TimelinePagePanel inline class="max-w-md" :subject="inlineSubject" v-bind="inlinePanelProps" />
                </td>
              </tr>
            </template>

            <!-- An interleaved network / console / backend row -->
            <template v-else>
              <tr
                class="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800/60 [&>td]:border-b [&>td]:border-default [&>td]:px-3 [&>td]:py-2 [&>td]:align-top"
                :class="[entry.item.failed ? STATUS_PALETTE.failed.tint : '', rowStateClass(entry)]"
                :data-cited="entry.cited ? '' : undefined"
                @pointerenter="onRowEnter($event, entry)"
                @mousemove="onRowMove"
                @click="emit('reveal', entry.item)"
              >
                <td v-if="times" class="tabular-nums text-xs text-gray-400 dark:text-gray-500 whitespace-nowrap">
                  <button
                    v-if="pageOn"
                    v-bind="timeButtonAttrs(entry)"
                    data-testid="timeline-row-page"
                    @click.stop="pickRow(entry)"
                  >
                    {{ formatTime(entry.item.at) }}
                  </button>
                  <template v-else>{{ formatTime(entry.item.at) }}</template>
                </td>
                <td>
                  <UIcon
                    :name="eventIcon(entry.item)"
                    class="size-4"
                    :class="eventIconClass(entry.item)"
                    :title="eventTitle(entry.item)"
                  />
                </td>
                <td v-if="thumbsOn">
                  <TimelineRowThumbnail
                    v-if="rowFrame(entry)"
                    :src="rowFrame(entry)!.src"
                    :time="rowFrame(entry)!.time"
                    class="w-20"
                    data-testid="timeline-row-thumbnail"
                    @open="openRowFrame(entry)"
                  />
                </td>
                <td>
                  <div :style="entry.nested ? { paddingInlineStart: '1.25rem' } : undefined">
                    <span v-if="kindTag(entry.item)" class="mr-1.5 text-xs text-muted">{{ kindTag(entry.item) }}</span>
                    <span class="font-mono text-xs [overflow-wrap:anywhere] text-gray-700 dark:text-gray-300">{{
                      entry.item.label
                    }}</span>
                    <span v-if="entry.item.kind === 'network'" class="font-mono text-xs text-gray-500">
                      → {{ entry.item.status }}</span
                    >
                    <span v-if="entry.cited" class="ml-1.5 text-xs text-muted whitespace-nowrap"
                      >Cited by Most likely</span
                    >
                  </div>
                </td>
                <td>
                  <TimelineDuration
                    v-if="entry.item.duration != null"
                    :ms="entry.item.duration"
                    :test-ms="entry.testMs"
                    :usual-ms="entry.item.usual ?? null"
                    :bar="entry.bar"
                    :failed="entry.item.failed"
                    class="min-w-[6rem]"
                  />
                </td>
              </tr>
              <tr
                v-if="tableShown && inlineSubject && inlinePick?.key === entry.key && timeline"
                @mouseenter="onRowBlockEnter"
              >
                <td :colspan="tableCols" class="border-b border-default bg-elevated/30 px-3 py-3">
                  <TimelinePagePanel inline class="max-w-md" :subject="inlineSubject" v-bind="inlinePanelProps" />
                </td>
              </tr>
            </template>
          </template>
        </tbody>
      </table>
    </TableScroller>
    <!-- The page at the hovered or picked row, from the trace's screencast. -->
    <aside
      v-if="sidePanelOn && panelSubject && timeline && frames"
      class="sticky top-3"
      data-shot="timeline-page-panel"
      @mouseenter="keepHoveredRow"
    >
      <TimelinePagePanel
        :subject="panelSubject"
        :pages="frames.pages"
        :frame-url="frames.url"
        :format-time="formatTime"
        :failure-at="timeline.failureAt"
        :sampled="frames.sampled"
        @open="openFrame"
        @move="(at) => (pagePick = { at })"
        @phase="onPanelPhase"
      />
    </aside>
  </div>

  <Teleport to="body">
    <ChartTooltip v-if="hoverCard" :pos="hoverCardPos" :max-width="HOVER_CARD_W" data-testid="timeline-page-hover-card">
      <div :style="{ width: `${HOVER_CARD_W - 18}px` }">
        <div :class="hoverCard.shots.length > 1 ? 'grid grid-cols-2 gap-2' : ''">
          <figure v-for="(shot, i) in hoverCard.shots" :key="i" class="min-w-0">
            <img
              :src="shot.src"
              alt=""
              class="block w-full rounded border bg-elevated object-cover object-top"
              :class="
                hoverCard.failedLast && i === hoverCard.shots.length - 1 ? 'border-status-failed' : 'border-default'
              "
              :style="{ aspectRatio: String(clampFrameAspect(screenAspect)) }"
            />
            <figcaption class="mt-1 text-xs text-muted tabular-nums">{{ shot.caption }}</figcaption>
          </figure>
        </div>
        <p v-if="hoverCard.unchanged" class="mt-1.5 text-xs text-muted">
          No new frame was painted while this step ran.
        </p>
      </div>
    </ChartTooltip>
  </Teleport>
</template>
