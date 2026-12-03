<script setup lang="ts">
/**
 * The Timeline's time axis: one SVG that places a test's steps, its pages' navigations and events, requests, console
 * entries, what the test wrote, dialogs and backend log entries on one clock, a lane per type, with the moment of
 * failure marked by a dashed line and every time read from it (`t+0`); for an execution that passed (`fromStart`),
 * every time reads from the test's start and nothing is marked. A step whose call retried carries a tick at each retry.
 *
 * - **Screen lanes** on top, one per page, while the host passes the trace's frames: each tile shows the page as it
 *   was at the tile's middle, dimmed when no new frame was painted since the tile before. Hovering a lane shows the
 *   page at that moment; a click opens the frames full screen there, Enter or Space at the zero (`open-frame`).
 * - **Calls band** above the lanes, when a step has a call site: which method or `test.step` each run of actions came
 *   from. **Paused band** under it, for each stop at Piwi's pause bar in the window, with a hatched shade across the
 *   lanes.
 * - **Marks**: a bar the window cuts ends in an arrow at the cut edge. Hovering a mark names it and marks its row in
 *   the list (`hover`); a click shows it in its own tab (`reveal`). The mark of the row the list has under its pointer
 *   is outlined (`hotItemId`).
 * - **Resources rows** under the lanes, when the host passes them: the worker's CPU and memory and the pages open in
 *   it. While they show, a line follows the pointer across the whole chart with each row's value beside it.
 * - **Zoom**: a mouse drag across the plot zooms to the range it covers, a double-click goes back (`zoom`); the click
 *   that ends a drag opens nothing.
 *
 * The host decides what is drawn: the items of each lane, the window, the shade, the frames and the rows.
 */
import type {
  FailureTimeline,
  TimelineItem,
  TimelineLane,
  TimelineLanes,
  TimelinePause,
} from '#shared/failure-timeline';
import { TIMELINE_TYPES, TIMELINE_TYPE_META, timelineItemSeverity } from '~/utils/timeline-type-filter';
import ChartTooltip from '../shared/ChartTooltip.vue';
import { windowCutText, windowCuts, type WindowCuts } from '~/utils/timeline-rows';
import {
  clampFrameAspect,
  frameAspect,
  frameIndexAt,
  frameTiles,
  type PlacedFramePage,
  type ScreenFrames,
} from '~/utils/timeline-frames';
import { formatTimelineTime, pauseReasonText } from '~/utils/timeline';
import { RESOURCE_TRACK_COLOR, seriesPaths } from '~/utils/resource-tracks';
import type { TimelineResourceRow } from '~/utils/timeline-resource-rows';
import {
  axisTickLabels,
  axisTicks,
  callSpans as buildCallSpans,
  formatAxisTick,
  formatFromFailure,
  pausesInWindow,
  placeFloating,
  stepLabelAt,
  type TimelineDomain,
} from '~/utils/timeline-axis';

const props = defineProps<{
  timeline: FailureTimeline;
  /** The items drawn, per lane: the host's window and type filter applied. */
  lanes: TimelineLanes;
  /** The span of the clock the plot shows. */
  domain: TimelineDomain;
  /** A span shaded behind the marks: the default window, while the whole test shows. */
  shade?: TimelineDomain | null;
  /** The trace's frames, for the Screen lanes; null hides the lanes. */
  frames?: ScreenFrames | null;
  /** The Resources rows under the lanes; empty hides them. */
  resources?: TimelineResourceRow[];
  /** The item whose mark is outlined: its row in the list is under the pointer. */
  hotItemId?: string | null;
  /** A source location as the host shows it (relative to the project). */
  displayLocation: (location: string) => string;
  /** What a Screen lane does when chosen, after its name: opening the page full screen by default. */
  screenLaneAction?: string;
  /** Read every time from the test's start, with no failure marked: the execution passed. */
  fromStart?: boolean;
}>();

const emit = defineEmits<{
  /** A range dragged across the plot, or null on a double-click: the window to show. */
  zoom: [range: TimelineDomain | null];
  /** A mark was clicked: show its item in its own tab. */
  reveal: [item: TimelineItem];
  /** A Screen lane was clicked: open its page's frames full screen at one of them. */
  'open-frame': [page: number, frame: number];
  /** The item whose mark is under the pointer, or null. */
  hover: [id: string | null];
}>();

/** The moment every time reads from: the failure, else the test's start. */
const zero = computed(() => (props.fromStart ? props.timeline.testStart : props.timeline.failureAt));

function formatTime(at: number): string {
  return formatFromFailure(at, zero.value);
}

const visibleLanes = computed<TimelineLane[]>(() => TIMELINE_TYPES.filter((lane) => props.lanes[lane].length > 0));

// ── SVG geometry ─────────────────────────────────────────────────────────────
const LABEL_W = 62;
const PAD_R = 12;
const TOP = 8;
const LANE_H = 22;
const AXIS_H = 18;

const CALL_BAND_H = 16;
const PAUSE_BAND_H = 16;

const wrapper = ref<HTMLElement | null>(null);
const { width } = useElementSize(wrapper);
const svgWidth = computed(() => Math.max(0, width.value));
const plotLeft = LABEL_W;
const plotRight = computed(() => Math.max(plotLeft + 1, svgWidth.value - PAD_R));
const plotWidth = computed(() => plotRight.value - plotLeft);
// The "Calls" band sits above the lanes when at least one shown step has a call site, and the "Paused" band under it
// when a stop is in the window.
const callSpans = computed(() => buildCallSpans(props.lanes.steps));
const hasCallBand = computed(() => callSpans.value.length > 0);
const shownPauses = computed<TimelinePause[]>(() => pausesInWindow(props.timeline.pauses ?? [], props.domain));
const hasPauseBand = computed(() => shownPauses.value.length > 0);
const pauseBandTop = computed(() => bandsTop.value + (hasCallBand.value ? CALL_BAND_H : 0));
const bandH = computed(() => (hasCallBand.value ? CALL_BAND_H : 0) + (hasPauseBand.value ? PAUSE_BAND_H : 0));
const lanesTop = computed(() => bandsTop.value + bandH.value);

// ── Screen lanes ─────────────────────────────────────────────────────────────
const framePages = computed(() => props.frames?.pages ?? []);
const screenOn = computed(() => framePages.value.length > 0);
const SCREEN_TILE_H = 44;
const SCREEN_LANE_H = SCREEN_TILE_H + 6;
const screenAspect = computed(() => frameAspect(framePages.value));
const bandsTop = computed(() => TOP + (screenOn.value ? framePages.value.length * SCREEN_LANE_H : 0));
function screenLaneTop(page: number): number {
  return TOP + page * SCREEN_LANE_H;
}
function screenLaneLabel(page: number): string {
  return framePages.value.length > 1 ? `Page ${page + 1}` : 'Screen';
}
const screenTiles = computed(() => {
  const frames = props.frames;
  if (!frames) return [];
  const count = Math.max(1, Math.floor(plotWidth.value / (SCREEN_TILE_H * screenAspect.value)));
  const w = plotWidth.value / count;
  return frames.pages.map((page) => {
    const shown = frameTiles(page.frames, props.domain, count);
    return shown.map((frame, i) => ({
      x: plotLeft + i * w,
      w,
      src: frame >= 0 ? frames.url(page.frames[frame]!.name) : null,
      repeat: !frames.sampled && i > 0 && frame === shown[i - 1],
    }));
  });
});

/** The frame a page showed at the zero: the failure, else the test's start. */
function failureFrame(page: PlacedFramePage): number {
  return frameIndexAt(page.frames, zero.value);
}

interface FrameHover {
  src: string;
  /** The moment under the pointer. */
  at: number;
  /** When the frame shown then was painted. */
  paintedAt: number;
  step: string | null;
  atFailure: boolean;
  aspect: number;
}
const hoveredFrame = ref<FrameHover | null>(null);
// Mutated in place: only the floating element reads its coordinates, so a pointer move redraws it alone.
const framePos = reactive({ x: 0, y: 0 });
const FRAME_PREVIEW_W = 260;
/** The preview's height: its 240 px image at the frame's aspect, and three lines. */
function framePreviewHeight(aspect: number): number {
  return 240 / aspect + 90;
}
function hideFrame(): void {
  hoveredFrame.value = null;
}

/** The plot x of a pointer event, held to the plot. */
function plotXOf(event: MouseEvent): number {
  const svg = (event.currentTarget as Element).closest('svg');
  const box = svg?.getBoundingClientRect();
  const x = box ? event.clientX - box.left : plotLeft;
  return Math.max(plotLeft, Math.min(plotRight.value, x));
}
function atOfX(x: number): number {
  const { start, end } = props.domain;
  return start + ((x - plotLeft) / plotWidth.value) * (end - start);
}

function onScreenMove(event: MouseEvent, pageIndex: number): void {
  if (drag.active) return;
  const page = framePages.value[pageIndex];
  const x = plotXOf(event);
  const at = atOfX(x);
  const index = page ? frameIndexAt(page.frames, at) : -1;
  if (!page || !props.frames || index < 0) {
    hideFrame();
    return;
  }
  const frame = page.frames[index]!;
  const src = props.frames.url(frame.name);
  const aspect = clampFrameAspect(
    frame.width > 0 && frame.height > 0 ? frame.width / frame.height : screenAspect.value,
  );
  placeFloating(framePos, event, FRAME_PREVIEW_W, framePreviewHeight(aspect));
  const step = stepLabelAt(props.timeline.lanes.steps, at);
  if (hoveredFrame.value?.paintedAt === frame.at && hoveredFrame.value.src === src) {
    hoveredFrame.value.at = at;
    hoveredFrame.value.step = step;
    return;
  }
  hoveredFrame.value = {
    src,
    at,
    paintedAt: frame.at,
    step,
    atFailure: !props.fromStart && index === failureFrame(page),
    aspect,
  };
}

function openScreenAt(event: MouseEvent, pageIndex: number): void {
  const page = framePages.value[pageIndex];
  if (!page) return;
  hideFrame();
  emit('open-frame', pageIndex, Math.max(0, frameIndexAt(page.frames, atOfX(plotXOf(event)))));
}
/** From the keyboard, a lane opens on the page at the zero: the failure, else the test's start. */
function openScreenAtFailure(pageIndex: number): void {
  const page = framePages.value[pageIndex];
  if (page) emit('open-frame', pageIndex, Math.max(0, failureFrame(page)));
}

// ── Drag to zoom ─────────────────────────────────────────────────────────────
const drag = reactive({ from: null as number | null, to: 0, active: false });
let dragEnded = false;
function onPlotDown(event: PointerEvent): void {
  if (event.button !== 0 || event.pointerType !== 'mouse') return;
  const box = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  if (x < plotLeft || x > plotRight.value || y < TOP || y > marksBottom.value) return;
  Object.assign(drag, { from: x, to: x, active: false });
}
function onPlotPointerMove(event: PointerEvent): void {
  onPlotMove(event);
  if (drag.from == null) return;
  if ((event.buttons & 1) === 0) {
    // The button came up outside the axis: the drag is over without a zoom.
    Object.assign(drag, { from: null, active: false });
    return;
  }
  drag.to = plotXOf(event);
  if (!drag.active && Math.abs(drag.to - drag.from) > 4) {
    drag.active = true;
    (event.currentTarget as SVGSVGElement).setPointerCapture(event.pointerId);
    hide();
    hideFrame();
  }
}
function onPlotUp(): void {
  if (drag.from != null && drag.active) {
    const a = Math.min(drag.from, drag.to);
    const b = Math.max(drag.from, drag.to);
    if (b - a >= 8) emit('zoom', { start: atOfX(a), end: atOfX(b) });
    dragEnded = true;
    setTimeout(() => (dragEnded = false), 0);
  }
  Object.assign(drag, { from: null, active: false });
}
function onPlotClickCapture(event: MouseEvent): void {
  if (!dragEnded) return;
  dragEnded = false;
  event.stopPropagation();
}
const brush = computed(() =>
  drag.active && drag.from != null ? { x: Math.min(drag.from, drag.to), w: Math.abs(drag.to - drag.from) } : null,
);
const lanesHeight = computed(() => visibleLanes.value.length * LANE_H);

// ── Resources rows ───────────────────────────────────────────────────────────
const RESOURCE_ROW_H = 20;
const resourceRows = computed(() => props.resources ?? []);
const resourcesOn = computed(() => resourceRows.value.length > 0);
const resourcesTop = computed(() => lanesTop.value + lanesHeight.value);
const resourcesHeight = computed(() => resourceRows.value.length * RESOURCE_ROW_H);
const resourceFillHeight = RESOURCE_ROW_H - 4;
const resourcePaths = computed(() =>
  resourceRows.value.map((row) => seriesPaths(row.points, row.yMax, row.step, resourceFillHeight)),
);
const resourcesClipId = `failure-timeline-resources-${useId()}`;
/** The rows' paths are built in ms; this places them on the window at the current width. */
function resourceTransform(index: number): string {
  const { start, end } = props.domain;
  const k = end > start ? plotWidth.value / (end - start) : 0;
  return `translate(${plotLeft - start * k}, ${resourcesTop.value + index * RESOURCE_ROW_H + 2}) scale(${k}, 1)`;
}
// The moment under the pointer while the rows show, anywhere over the plot, the lanes included. Only the cursor
// reads it, so a pointer move redraws the cursor and not the axis.
const cursorState = reactive({ on: false, x: 0, clientX: 0, at: 0 });
function onPlotMove(event: MouseEvent): void {
  const svg = event.currentTarget as SVGSVGElement;
  const box = svg.getBoundingClientRect();
  const x = event.clientX - box.left;
  const y = event.clientY - box.top;
  if (!resourcesOn.value || x < plotLeft || x > plotRight.value || y < TOP || y > marksBottom.value) {
    cursorState.on = false;
    return;
  }
  Object.assign(cursorState, { on: true, x, clientX: event.clientX, at: atOfX(x) });
}

const marksBottom = computed(() => resourcesTop.value + resourcesHeight.value);
const svgHeight = computed(() => marksBottom.value + AXIS_H);

function xOf(at: number): number {
  const { start, end } = props.domain;
  const t = end > start ? (at - start) / (end - start) : 0;
  return plotLeft + Math.max(0, Math.min(1, t)) * plotWidth.value;
}

/** Clamped {x, w} for a bar spanning [at, at+dur], never spilling past the plot. */
function barRect(at: number, dur: number): { x: number; w: number } {
  const x = xOf(at);
  const end = xOf(at + Math.max(0, dur));
  return { x, w: Math.max(2, end - x) };
}

function laneY(lane: TimelineLane): number {
  return lanesTop.value + visibleLanes.value.indexOf(lane) * LANE_H;
}

/** Which edges of the window cut an item's bar: it started before the window, or runs on past it. */
function barCuts(item: TimelineItem): WindowCuts {
  return windowCuts(item, props.domain);
}

// A cut bar ends in a small arrow just outside the plot, on the side it continues.
const CUT_SIDES = ['start', 'end'] as const;
const CUT_ARROW_W = 5;
function cutArrowPath(side: 'start' | 'end', laneTop: number): string {
  const top = laneTop + 4;
  const mid = laneTop + LANE_H / 2;
  const bottom = laneTop + LANE_H - 4;
  if (side === 'end') {
    const x = plotRight.value + 2;
    return `M ${x} ${top} L ${x + CUT_ARROW_W} ${mid} L ${x} ${bottom} Z`;
  }
  const x = plotLeft - 2;
  return `M ${x} ${top} L ${x - CUT_ARROW_W} ${mid} L ${x} ${bottom} Z`;
}

const failureX = computed(() => xOf(props.timeline.failureAt));
const failureInView = computed(
  () =>
    !props.fromStart && props.timeline.failureAt >= props.domain.start && props.timeline.failureAt <= props.domain.end,
);
const shadeRect = computed(() => {
  const shade = props.shade;
  if (!shade) return null;
  const x = xOf(shade.start);
  return { x, w: Math.max(1, xOf(shade.end) - x) };
});

// ── Axis ticks (relative to the zero) ────────────────────────────────────────
const ticks = computed(() => axisTicks(props.domain));
const tickLabels = computed(() => axisTickLabels(ticks.value, (at) => formatAxisTick(at, zero.value, props.domain)));

// ── Marks and colors ─────────────────────────────────────────────────────────
// A failure or an error takes the failed outcome color, a warning the warning
// tone; every other mark keeps its lane's hue.
function pointClass(item: TimelineItem): string {
  const severity = timelineItemSeverity(item);
  if (severity === 'error') return 'fill-status-failed';
  if (severity === 'warning') return 'fill-warning';
  return item.kind === 'backend' ? 'fill-violet-500' : 'fill-gray-400 dark:fill-gray-500';
}
function stepClass(item: TimelineItem): string {
  return item.failed ? 'fill-status-failed' : 'fill-gray-300 dark:fill-gray-600';
}
function networkClass(item: TimelineItem): string {
  return item.failed ? 'fill-status-failed' : 'fill-sky-400/80 dark:fill-sky-500/70';
}
function pageMarkClass(item: TimelineItem): string {
  return item.failed ? 'fill-status-failed' : 'fill-indigo-500 dark:fill-indigo-400';
}
/** A retry's tick, in a color that stands out from its bar's. */
function retryClass(item: TimelineItem): string {
  return item.failed ? 'stroke-white/90 dark:stroke-gray-950/80' : 'stroke-gray-600 dark:stroke-gray-200';
}
/** The retries of a step drawn inside its bar: those in the window. */
function shownRetries(item: TimelineItem): number[] {
  return (item.retries ?? []).filter((at) => at >= props.domain.start && at <= props.domain.end);
}
/** Each lane of point marks, with its marks' color. */
const POINT_LANES = [
  { lane: 'pages', mark: pageMarkClass },
  { lane: 'console', mark: pointClass },
  { lane: 'output', mark: () => 'fill-gray-400 dark:fill-gray-500' },
  { lane: 'dialogs', mark: () => 'fill-teal-500' },
  { lane: 'backend', mark: pointClass },
] as const satisfies ReadonlyArray<{ lane: TimelineLane; mark: (item: TimelineItem) => string }>;
function hotBarClass(item: TimelineItem): string {
  return item.id === props.hotItemId ? 'stroke-gray-900 dark:stroke-white' : '';
}

// ── Tooltip ──────────────────────────────────────────────────────────────────
const { data: hovered, pos, show, move, hide } = useChartTooltip<TimelineItem>();

// A mark the host stops drawing fires no mouseleave, so its tooltip goes with it.
watch(
  () => props.lanes,
  () => hide(),
);
watch(
  () => hovered.value?.id ?? null,
  (id) => emit('hover', id),
);

/** What the hovered bar's tooltip says about the window cutting it, if it does. */
const hoveredCutText = computed(() => (hovered.value ? windowCutText(barCuts(hovered.value)) : null));

// ── Calls band and stops ─────────────────────────────────────────────────────
function bandTitle(span: { label: string; origin: TimelineItem['origin'] }): string {
  const where = span.origin ? ` · ${props.displayLocation(`${span.origin.file}:${span.origin.line}`)}` : '';
  return `${span.label}${where}`;
}

const pausedPatternId = `failure-timeline-paused-${useId()}`;

/** A stop's band, named on hover: why it stopped, the call it held, where, and how long. */
function pauseTitle(pause: TimelinePause): string {
  const where = pause.location ? ` · ${props.displayLocation(pause.location.replace(/:\d+$/, ''))}` : '';
  return `${pauseReasonText(pause.reason)} · ${pause.label}${where} · ${formatDuration(pause.duration)}`;
}
</script>

<template>
  <div ref="wrapper" class="w-full">
    <svg
      v-if="plotWidth > 0"
      :width="svgWidth"
      :height="svgHeight"
      class="block select-none"
      :class="brush ? 'cursor-ew-resize' : ''"
      @pointerdown="onPlotDown"
      @pointermove="onPlotPointerMove"
      @pointerup="onPlotUp"
      @pointercancel="onPlotUp"
      @click.capture="onPlotClickCapture"
      @dblclick="emit('zoom', null)"
      @mouseleave="cursorState.on = false"
    >
      <!-- The host's shade: the default window, in the whole-test view -->
      <rect
        v-if="shadeRect"
        :x="shadeRect.x"
        :y="TOP"
        :width="shadeRect.w"
        :height="marksBottom - TOP"
        class="fill-gray-400/10 dark:fill-gray-300/5"
      />

      <!-- Screen lanes: the page as the trace's screencast recorded it, one lane per page -->
      <g v-if="screenOn" data-timeline-screen>
        <g v-for="(tiles, p) in screenTiles" :key="framePages[p]!.pageId" :data-timeline-screen-page="p">
          <text
            :x="0"
            :y="screenLaneTop(p) + SCREEN_TILE_H / 2"
            dominant-baseline="middle"
            class="fill-gray-500 dark:fill-gray-400 text-[10px]"
          >
            {{ screenLaneLabel(p) }}
          </text>
          <rect
            :x="plotLeft"
            :y="screenLaneTop(p)"
            :width="plotWidth"
            :height="SCREEN_TILE_H"
            rx="3"
            class="fill-gray-100 dark:fill-gray-800"
          />
          <template v-for="(tile, i) in tiles" :key="i">
            <image
              v-if="tile.src"
              :href="tile.src"
              :x="tile.x + 0.5"
              :y="screenLaneTop(p)"
              :width="Math.max(1, tile.w - 1)"
              :height="SCREEN_TILE_H"
              preserveAspectRatio="xMidYMin slice"
              :opacity="tile.repeat ? 0.45 : 1"
              class="pointer-events-none"
            />
          </template>
          <rect
            :x="plotLeft"
            :y="screenLaneTop(p)"
            :width="plotWidth"
            :height="SCREEN_TILE_H"
            fill="transparent"
            class="outline-none focus-visible:stroke-primary focus-visible:stroke-2"
            :class="screenLaneAction ? 'cursor-pointer' : 'cursor-zoom-in'"
            role="button"
            tabindex="0"
            :aria-label="`${screenLaneLabel(p)}: ${screenLaneAction ?? 'open the page as the trace recorded it, at the failure'}`"
            data-testid="timeline-screen-lane"
            @mousemove="onScreenMove($event, p)"
            @mouseleave="hideFrame"
            @click="openScreenAt($event, p)"
            @keydown.enter.prevent="openScreenAtFailure(p)"
            @keydown.space.prevent="openScreenAtFailure(p)"
          />
        </g>
      </g>

      <!-- Calls band: which method / test.step each run of actions came from -->
      <g v-if="hasCallBand">
        <text
          :x="0"
          :y="bandsTop + CALL_BAND_H / 2"
          dominant-baseline="middle"
          class="fill-gray-500 dark:fill-gray-400 text-[10px]"
        >
          Calls
        </text>
        <g v-for="span in callSpans" :key="span.id">
          <rect
            :x="barRect(span.start, span.end - span.start).x"
            :y="bandsTop + 2"
            :width="barRect(span.start, span.end - span.start).w"
            :height="CALL_BAND_H - 4"
            rx="2"
            class="fill-indigo-600 dark:fill-indigo-500/60"
          >
            <title>{{ bandTitle(span) }}</title>
          </rect>
          <text
            v-if="barRect(span.start, span.end - span.start).w > 44"
            :x="barRect(span.start, span.end - span.start).x + 4"
            :y="bandsTop + CALL_BAND_H / 2"
            dominant-baseline="middle"
            class="fill-white text-[9px] pointer-events-none"
            :style="{ clipPath: `inset(0 0 0 0)` }"
          >
            {{
              span.label.length > Math.floor((barRect(span.start, span.end - span.start).w - 8) / 5.5)
                ? span.label.slice(
                    0,
                    Math.max(1, Math.floor((barRect(span.start, span.end - span.start).w - 8) / 5.5) - 1),
                  ) + '…'
                : span.label
            }}
          </text>
        </g>
      </g>

      <!-- Stops at the pause bar: a row of their own, and a hatched shade across the lanes -->
      <g v-if="hasPauseBand" data-timeline-paused>
        <defs>
          <pattern
            :id="pausedPatternId"
            patternUnits="userSpaceOnUse"
            width="6"
            height="6"
            patternTransform="rotate(45)"
          >
            <rect width="2" height="6" class="fill-gray-400/40 dark:fill-gray-500/40" />
          </pattern>
        </defs>
        <text
          :x="0"
          :y="pauseBandTop + PAUSE_BAND_H / 2"
          dominant-baseline="middle"
          class="fill-gray-500 dark:fill-gray-400 text-[10px]"
        >
          Paused
        </text>
        <g v-for="pause in shownPauses" :key="pause.id">
          <rect
            :x="barRect(pause.at, pause.duration).x"
            :y="lanesTop"
            :width="barRect(pause.at, pause.duration).w"
            :height="lanesHeight"
            :fill="`url(#${pausedPatternId})`"
            class="pointer-events-none"
          />
          <rect
            :x="barRect(pause.at, pause.duration).x"
            :y="pauseBandTop + 2"
            :width="barRect(pause.at, pause.duration).w"
            :height="PAUSE_BAND_H - 4"
            rx="2"
            class="fill-gray-600 dark:fill-gray-400/60"
          >
            <title>{{ pauseTitle(pause) }}</title>
          </rect>
          <text
            v-if="barRect(pause.at, pause.duration).w > 44"
            :x="barRect(pause.at, pause.duration).x + 4"
            :y="pauseBandTop + PAUSE_BAND_H / 2"
            dominant-baseline="middle"
            class="fill-white text-[9px] pointer-events-none"
          >
            {{ formatTimelineTime(pause.duration) }}
          </text>
        </g>
      </g>

      <!-- Lane rows -->
      <g v-for="lane in visibleLanes" :key="lane">
        <text
          :x="0"
          :y="laneY(lane) + LANE_H / 2"
          dominant-baseline="middle"
          class="fill-gray-500 dark:fill-gray-400 text-[10px]"
        >
          {{ TIMELINE_TYPE_META[lane].label }}
        </text>
        <line
          :x1="plotLeft"
          :x2="plotRight"
          :y1="laneY(lane) + LANE_H"
          :y2="laneY(lane) + LANE_H"
          class="stroke-gray-100 dark:stroke-gray-800"
        />
      </g>

      <!-- Step bars, each ending in an arrow where the window cuts it -->
      <template v-for="item in lanes.steps" :key="item.id">
        <rect
          :x="barRect(item.at, item.duration ?? 0).x"
          :y="laneY('steps') + 4"
          :width="barRect(item.at, item.duration ?? 0).w"
          :height="LANE_H - 8"
          rx="2"
          class="cursor-pointer"
          :class="[stepClass(item), hotBarClass(item)]"
          :stroke-width="item.id === hotItemId ? 1.5 : 0"
          @click="emit('reveal', item)"
          @mouseenter="show($event, item)"
          @mousemove="move($event)"
          @mouseleave="hide()"
        />
        <template v-for="side in CUT_SIDES" :key="side">
          <path
            v-if="barCuts(item)[side]"
            :d="cutArrowPath(side, laneY('steps'))"
            data-testid="timeline-cut-arrow"
            class="pointer-events-none"
            :class="stepClass(item)"
          />
        </template>
        <line
          v-for="(at, i) in shownRetries(item)"
          :key="`retry-${i}`"
          :x1="xOf(at)"
          :x2="xOf(at)"
          :y1="laneY('steps') + 5"
          :y2="laneY('steps') + LANE_H - 5"
          stroke-width="1.5"
          class="pointer-events-none"
          :class="retryClass(item)"
          data-timeline-retry
        />
      </template>

      <!-- Network bars, each ending in an arrow where the window cuts it -->
      <template v-for="item in lanes.network" :key="item.id">
        <rect
          :x="barRect(item.at, item.duration ?? 0).x"
          :y="laneY('network') + 4"
          :width="barRect(item.at, item.duration ?? 0).w"
          :height="LANE_H - 8"
          rx="2"
          class="cursor-pointer"
          :class="[networkClass(item), hotBarClass(item)]"
          :stroke-width="item.id === hotItemId ? 1.5 : 0"
          @click="emit('reveal', item)"
          @mouseenter="show($event, item)"
          @mousemove="move($event)"
          @mouseleave="hide()"
        />
        <template v-for="side in CUT_SIDES" :key="side">
          <path
            v-if="barCuts(item)[side]"
            :d="cutArrowPath(side, laneY('network'))"
            data-testid="timeline-cut-arrow"
            class="pointer-events-none"
            :class="networkClass(item)"
          />
        </template>
      </template>

      <!-- Point marks: a page's events, console entries, what the test wrote, dialogs, backend log entries -->
      <template v-for="{ lane, mark } in POINT_LANES" :key="lane">
        <circle
          v-for="item in lanes[lane]"
          :key="item.id"
          :cx="xOf(item.at)"
          :cy="laneY(lane) + LANE_H / 2"
          r="4"
          class="cursor-pointer"
          :class="[mark(item), hotBarClass(item)]"
          :stroke-width="item.id === hotItemId ? 1.5 : 0"
          :data-timeline-mark="lane"
          @click="emit('reveal', item)"
          @mouseenter="show($event, item)"
          @mousemove="move($event)"
          @mouseleave="hide()"
        />
      </template>

      <!-- Resources: the worker's CPU and memory, the pages open in it -->
      <g v-if="resourcesOn" data-timeline-resources>
        <defs>
          <clipPath :id="resourcesClipId">
            <rect :x="plotLeft" :y="resourcesTop" :width="plotWidth" :height="resourcesHeight" />
          </clipPath>
          <ResourceFillGradient
            v-for="row in resourceRows"
            :id="`${resourcesClipId}-${row.kind}-fill`"
            :key="row.kind"
            :height="resourceFillHeight"
            :color-class="RESOURCE_TRACK_COLOR[row.kind]"
          />
        </defs>
        <g v-for="(row, i) in resourceRows" :key="row.kind" :data-timeline-resource="row.kind">
          <text
            :x="0"
            :y="resourcesTop + i * RESOURCE_ROW_H + RESOURCE_ROW_H / 2"
            dominant-baseline="middle"
            class="fill-gray-500 dark:fill-gray-400 text-[10px]"
          >
            {{ row.label }}
            <title>{{ row.scaleLabel }}</title>
          </text>
          <line
            :x1="plotLeft"
            :x2="plotRight"
            :y1="resourcesTop + (i + 1) * RESOURCE_ROW_H"
            :y2="resourcesTop + (i + 1) * RESOURCE_ROW_H"
            class="stroke-gray-100 dark:stroke-gray-800"
          />
          <g :clip-path="`url(#${resourcesClipId})`">
            <g :transform="resourceTransform(i)" :class="RESOURCE_TRACK_COLOR[row.kind]">
              <path :d="resourcePaths[i]?.area" :fill="`url(#${resourcesClipId}-${row.kind}-fill)`" />
              <path
                :d="resourcePaths[i]?.line"
                fill="none"
                stroke-width="1.5"
                stroke-linejoin="round"
                vector-effect="non-scaling-stroke"
                stroke="currentColor"
              />
            </g>
          </g>
        </g>
      </g>

      <!-- Failure marker line -->
      <line
        v-if="failureInView"
        data-testid="timeline-failure-line"
        :x1="failureX"
        :x2="failureX"
        :y1="TOP"
        :y2="marksBottom"
        class="pointer-events-none stroke-status-failed"
        stroke-width="1.5"
        stroke-dasharray="4 3"
      />

      <!-- The range a drag zooms to -->
      <rect
        v-if="brush"
        :x="brush.x"
        :y="TOP"
        :width="brush.w"
        :height="marksBottom - TOP"
        class="fill-gray-500/10 stroke-gray-500 dark:fill-gray-400/10 dark:stroke-gray-400 pointer-events-none"
        data-testid="timeline-zoom-brush"
      />

      <!-- Axis ticks -->
      <g data-testid="timeline-ticks">
        <text
          v-for="(tick, i) in ticks"
          :key="i"
          :x="Math.max(plotLeft, Math.min(plotRight, xOf(tick)))"
          :y="marksBottom + 12"
          :text-anchor="i === 0 ? 'start' : i === ticks.length - 1 ? 'end' : 'middle'"
          class="fill-gray-400 dark:fill-gray-500 text-[10px] tabular-nums"
        >
          {{ tickLabels[i] }}
        </text>
      </g>

      <!-- The moment under the pointer: a line across the whole chart, its time on the axis, each row's value beside it -->
      <FailureTimelineCursor
        v-if="resourcesOn"
        :state="cursorState"
        :rows="resourceRows"
        :rows-top="resourcesTop"
        :row-height="RESOURCE_ROW_H"
        :top="TOP"
        :bottom="marksBottom"
        :time-y="marksBottom + 12"
        :plot-left="plotLeft"
        :plot-right="plotRight"
        :format-time="formatTime"
        :tooltip-x="hovered ? pos.x : null"
      />
    </svg>

    <Teleport to="body">
      <ChartTooltip v-if="hovered" :pos="pos">
        <p class="tabular-nums text-gray-500 dark:text-gray-400">{{ formatTime(hovered.at) }}</p>
        <p class="font-mono break-words">{{ hovered.label }}</p>
        <p v-if="hovered.kind === 'network'" class="text-gray-500">
          → {{ hovered.status
          }}<template v-if="hovered.duration != null"> · <DurationValue :ms="hovered.duration" no-title /></template>
        </p>
        <p v-else-if="hovered.kind === 'step' && hovered.duration != null" class="text-gray-500">
          <DurationValue :ms="hovered.duration" no-title /><template v-if="hovered.paused">
            · paused <DurationValue :ms="hovered.paused" no-title /></template
          ><template v-if="hovered.retries?.length">
            · {{ hovered.retries.length === 1 ? '1 retry' : `${hovered.retries.length} retries` }}</template
          ><span v-if="hovered.failed" :class="STATUS_PALETTE.failed.text"> · failed</span>
        </p>
        <p v-else-if="hovered.status" class="text-gray-500">{{ hovered.status }}</p>
        <p v-if="hoveredCutText" class="text-gray-500">{{ hoveredCutText }}</p>
      </ChartTooltip>
      <ChartTooltip v-if="hoveredFrame" :pos="framePos" data-testid="timeline-screen-preview">
        <img
          :src="hoveredFrame.src"
          alt=""
          class="block w-60 rounded border border-default bg-elevated object-cover object-top"
          :style="{ aspectRatio: String(hoveredFrame.aspect) }"
        />
        <p class="mt-1.5 tabular-nums text-gray-500 dark:text-gray-400">{{ formatTime(hoveredFrame.at) }}</p>
        <p v-if="hoveredFrame.step" class="font-mono break-words">{{ hoveredFrame.step }}</p>
        <p class="text-gray-500 tabular-nums">
          Recorded at {{ formatTime(hoveredFrame.paintedAt)
          }}<template v-if="hoveredFrame.atFailure"> · on screen at the failure</template>
        </p>
      </ChartTooltip>
    </Teleport>
  </div>
</template>
