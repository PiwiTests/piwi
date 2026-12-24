<script setup lang="ts">
import { computed } from 'vue';
import { RUN_PHASE_LABELS } from '#shared/run-phases';
import { isGapKind, isHookKind, type TimelineItem } from '~/composables/useTimelineModel';
import {
  TIMELINE_GHOST_STYLE,
  TIMELINE_LAYOUT,
  TIMELINE_PAUSE_COLORS,
  TIMELINE_WAIT_COLORS,
  timelineRunningFill,
  timelineStatusFill,
  timelineRetriedAttemptStyle,
  timelineHookColors,
  timelinePhaseStyle,
  timelineRunStepColor,
  timelineStepColor,
  formatTimelineTime,
} from '~/utils/timeline';

const props = defineProps<{
  item: TimelineItem;
  x: number;
  y: number;
  width: number;
  /** Colors of the locks this bar's execution held, in the run's lock order. */
  lockColors?: string[];
  /** Whether this test row can be expanded into its step waterfall (test bars only). */
  expandable?: boolean;
  /** The test's hook sections and stops at the pause bar, drawn over its bar as plain shapes — test bars only. */
  hooks?: TimelineItem[];
  /** Where a hook section sits, on the same scale as `x` and `width`. */
  hookGeometry?: (item: TimelineItem) => { x: number; width: number };
  /** The width of the test's usual duration, on the same scale — running test bars with one only. */
  ghostWidth?: number;
}>();

const emit = defineEmits<{
  select: [id: number];
  toggleExpand: [id: number];
  /** A hook section was clicked: open its test's steps on the hook. */
  inspectHook: [item: TimelineItem];
  /** A phase of the run was clicked: zoom in on it. */
  frame: [item: TimelineItem];
  hover: [item: TimelineItem, event: MouseEvent];
  move: [event: MouseEvent];
  leave: [];
}>();

const { barHeight, runPhaseHeight, hookMinWidth, failedHookMinWidth } = TIMELINE_LAYOUT;

/** Setup steps render like hooks; they just aren't tied to a test case. A stop is a section of its test's bar too. */
const isHookLike = computed(() => isHookKind(props.item.kind) || props.item.kind === 'pause');
/** An empty stretch of the lane, drawn faintly. */
const isGap = computed(() => isGapKind(props.item.kind));

/** Approximate width of one character of a bar's or a gap's 10px label. */
const LABEL_CHAR_PX = 5.5;

/**
 * A gap's duration, centered on its dashed line when it fits (`↻ 1.1s` for a
 * new worker process, `idle 2.0s`); the line breaks around it.
 */
const gapLabel = computed<{ text: string; from: number; to: number } | null>(() => {
  if (!isGap.value) return null;
  const time = formatTimelineTime(props.item.duration);
  const text = props.item.kind === 'restart' ? `↻ ${time}` : `idle ${time}`;
  const half = (text.length * LABEL_CHAR_PX) / 2 + 4;
  if (props.width < half * 2 + 12) return null;
  const center = props.x + props.width / 2;
  return { text, from: center - half, to: center + half };
});
/** A section drawn over a test's bar: where, its fill and edge, and the label it has room for. */
interface SectionRect {
  item: TimelineItem;
  x: number;
  width: number;
  /** A stop at the pause bar, not a hook section. */
  paused: boolean;
  fill: string;
  stroke: string;
  label: string | null;
}

/**
 * The sections this bar draws: itself when it is one (a suite setup step, or
 * the hovered section's copy), else the test's own hook sections and stops. A
 * failed hook keeps a minimum width so a millisecond teardown failure stays
 * visible; a passed one narrower than a pixel is left out until zooming in
 * makes it visible. A stop is a pale band under upright stripes, labeled with
 * how long it held when it has room.
 */
const hookRects = computed<SectionRect[]>(() => {
  let rects: Array<{ item: TimelineItem; x: number; width: number }> = [];
  if (isHookLike.value) rects = [{ item: props.item, x: props.x, width: props.width }];
  else if (props.item.kind === 'test' && props.hooks?.length && props.hookGeometry) {
    const geometry = props.hookGeometry;
    rects = props.hooks.map((hook) => ({ item: hook, ...geometry(hook) }));
  }
  return rects.flatMap((rect): SectionRect[] => {
    if (rect.item.kind === 'pause') {
      if (rect.width < hookMinWidth) return [];
      const label = `paused ${formatTimelineTime(rect.item.duration)}`;
      return [
        {
          ...rect,
          paused: true,
          fill: 'url(#timeline-paused)',
          stroke: TIMELINE_PAUSE_COLORS.stroke,
          label: rect.width > label.length * LABEL_CHAR_PX + 8 ? label : null,
        },
      ];
    }
    const failed = rect.item.status === 'failed';
    if (!failed && rect.width < hookMinWidth) return [];
    const width = failed ? Math.max(rect.width, failedHookMinWidth) : rect.width;
    const fill = failed ? 'url(#timeline-hook-failed)' : 'url(#timeline-hook-passed)';
    return [{ ...rect, width, paused: false, fill, stroke: timelineHookColors(rect.item.status).stroke, label: null }];
  });
});

/**
 * A test bar's fill: solid in its outcome color, or for an attempt Playwright
 * retried, a pale wash under an outline drawn inside the bar's edge.
 */
const testRect = computed(() => {
  const { x, y, width, item } = props;
  if (!item.retried) return { x, y, width, height: barHeight, style: timelineStatusFill(item.status, item.flaky) };
  const inset = Math.min(0.75, width / 4);
  return {
    x: x + inset,
    y: y + 0.75,
    width: width - inset * 2,
    height: barHeight - 1.5,
    style: timelineRetriedAttemptStyle(item.status, item.flaky),
  };
});

/** Where a test bar's label starts: past the expand chevron when the bar has one. */
const testLabelX = computed(() => (props.expandable ? props.x + 16 : props.x + 4));

/**
 * A test bar's label: its duration, led by the attempt number when the test
 * ran more than once and the bar has room for both. None where a stop's band
 * would cover it: the band carries its own label there.
 */
const testLabel = computed<string | null>(() => {
  const time = formatTimelineTime(props.item.duration);
  let text: string | null = props.width > 40 ? time : null;
  if (props.item.attemptKeys) {
    const room = props.width - (props.expandable ? 16 : 4) - 4;
    const attempt = `Attempt ${(props.item.retries ?? 0) + 1} · ${time}`;
    if (attempt.length * LABEL_CHAR_PX <= room) text = attempt;
  }
  if (!text) return null;
  const from = testLabelX.value;
  const to = from + text.length * LABEL_CHAR_PX;
  const covered = hookRects.value.some((rect) => rect.paused && rect.x < to && rect.x + rect.width > from);
  return covered ? null : text;
});

/**
 * Label text on a solid bar is white; on a retried attempt's pale wash it is the page's text color, and on a stuck
 * attempt's amber the palette's dark label.
 */
const testLabelClass = computed(() => {
  if (props.item.retried) return 'fill-gray-800 dark:fill-gray-100';
  if (props.item.stuck) return STATUS_PALETTE.running.stuck!.labelFill;
  return 'fill-white';
});

/** Where a running attempt's usual end falls inside its bar, once it ran past it; null before. */
const usualEndX = computed(() => {
  const ghost = props.ghostWidth;
  return ghost != null && ghost < props.width - 2 ? props.x + ghost : null;
});

/** Every bar with an owning test case clicks through to it (suite setup has none). */
const clickable = computed(() => props.item.testCaseId != null);
const cursorClass = computed(() => (clickable.value ? 'cursor-pointer' : 'cursor-default'));

/** A test's step bar is shorter than the test's and centered in its lane; a run's is as high as its line. */
const stepBox = computed(() => {
  if (props.item.kind === 'run-step') return { y: props.y, height: TIMELINE_LAYOUT.runStepHeight };
  const height = TIMELINE_LAYOUT.stepBarHeight;
  return { y: props.y + (barHeight - height) / 2, height };
});
const stepFill = computed(() => {
  const failed = props.item.status === 'failed';
  if (props.item.kind === 'run-step') return timelineRunStepColor(props.item.phase, failed);
  return timelineStepColor(props.item.category ?? 'other', failed);
});

/** Approximate width of one character of a step's 9px label. */
const STEP_LABEL_CHAR_PX = 5;

/** A step's title, shortened to the room its bar has; none in a short bar. */
const stepLabel = computed<string | null>(() => {
  const room = Math.floor((props.width - 8) / STEP_LABEL_CHAR_PX);
  if (room < 5) return null;
  const { title } = props.item;
  return title.length <= room ? title : `${title.slice(0, room - 1).trimEnd()}…`;
});

const phaseStyle = computed(() => timelinePhaseStyle(props.item.phase, props.item.status === 'failed'));

/** A phase's label: the longest its bar has room for, from its name and its duration to its short name; else none. */
const phaseLabel = computed<string | null>(() => {
  const { title, duration, phase } = props.item;
  const fits = (text: string) => text.length * LABEL_CHAR_PX + 8 <= props.width;
  return [`${title} · ${formatTimelineTime(duration)}`, title, RUN_PHASE_LABELS[phase!]].find(fits) ?? null;
});

function onClick(): void {
  if (props.item.testCaseId != null) emit('select', props.item.testCaseId);
}

function onHookClick(hook: TimelineItem): void {
  if (hook.testCaseId != null) emit('inspectHook', hook);
}

// A test's hook section is its own hover target inside the test's group:
// entering it shows the section, leaving it back onto the bar shows the test.
function onHookEnter(hook: TimelineItem, event: MouseEvent): void {
  emit('hover', hook, event);
}

function onHookLeave(event: MouseEvent): void {
  if (!isHookLike.value) emit('hover', props.item, event);
}

// Clicking a test bar expands or collapses its step waterfall; when the row
// can't be expanded (a live run, no execution id) it falls back to selecting.
function onTestClick(): void {
  if (props.item.testCaseId == null) return;
  if (props.expandable) emit('toggleExpand', props.item.testCaseId);
  else emit('select', props.item.testCaseId);
}
</script>

<template>
  <g @mouseenter="emit('hover', item, $event)" @mousemove="emit('move', $event)" @mouseleave="emit('leave')">
    <template v-if="isGap">
      <!-- A hover target over the whole stretch, a dashed midline broken around
           its duration, and for a new worker process a tick where it took over. -->
      <rect
        :x="x"
        :y="y"
        :width="Math.max(width, 6)"
        :height="barHeight"
        fill="transparent"
        data-timeline-gap
        :data-kind="item.kind"
      />
      <line
        v-for="(segment, i) in gapLabel
          ? [
              [x, gapLabel.from],
              [gapLabel.to, x + width],
            ]
          : [[x, x + width]]"
        :key="i"
        :x1="segment[0]"
        :y1="y + barHeight / 2"
        :x2="segment[1]"
        :y2="y + barHeight / 2"
        stroke="currentColor"
        stroke-dasharray="2,4"
        class="text-gray-300 dark:text-gray-600 pointer-events-none"
      />
      <text
        v-if="gapLabel"
        :x="x + width / 2"
        :y="y + barHeight / 2 + 3.5"
        text-anchor="middle"
        class="fill-gray-400 dark:fill-gray-500 text-[10px] tabular-nums pointer-events-none select-none"
      >
        {{ gapLabel.text }}
      </text>
      <template v-if="item.kind === 'restart'">
        <line
          :x1="x + width"
          :y1="y + 2"
          :x2="x + width"
          :y2="y + barHeight - 2"
          stroke="currentColor"
          stroke-width="1.5"
          class="text-gray-400 dark:text-gray-500 pointer-events-none"
        />
        <text
          v-if="!gapLabel && width > 18"
          :x="x + width / 2"
          :y="y + barHeight / 2 + 4"
          text-anchor="middle"
          class="fill-gray-400 dark:fill-gray-500 text-[11px] pointer-events-none select-none"
        >
          ↻
        </text>
      </template>
    </template>
    <template v-else-if="item.kind === 'phase'">
      <rect
        :x="x"
        :y="y"
        :width="width"
        :height="runPhaseHeight"
        :rx="3"
        :ry="3"
        :style="{ fill: phaseStyle.fill, fillOpacity: phaseStyle.fillOpacity }"
        class="cursor-zoom-in"
        data-timeline-phase
        :data-phase="item.phase"
        :data-status="item.status"
        @click="emit('frame', item)"
      />
      <text
        v-if="phaseLabel"
        :x="x + 4"
        :y="y + runPhaseHeight / 2 + 3.5"
        class="text-[10px] font-medium pointer-events-none"
        :class="phaseStyle.label"
      >
        {{ phaseLabel }}
      </text>
    </template>
    <template v-else-if="item.kind === 'step' || item.kind === 'run-step'">
      <rect
        :x="x"
        :y="stepBox.y"
        :width="width"
        :height="stepBox.height"
        :rx="2"
        :ry="2"
        :style="{ fill: stepFill }"
        class="opacity-90"
        :class="cursorClass"
        :data-timeline-run-step="item.kind === 'run-step' ? '' : undefined"
        @click="onClick"
      />
      <text
        v-if="stepLabel"
        :x="x + 4"
        :y="stepBox.y + stepBox.height / 2 + 3"
        class="fill-white text-[9px] font-medium pointer-events-none"
      >
        {{ stepLabel }}
      </text>
    </template>
    <!-- A hook section draws below, with the test's own sections. -->
    <template v-else-if="isHookLike" />
    <template v-else-if="item.kind === 'wait'">
      <!-- slightly taller bar, offset into the row gap above/below -->
      <rect
        :x="x"
        :y="y - 3"
        :width="width"
        :height="barHeight + 6"
        :rx="2"
        :ry="2"
        :fill="TIMELINE_WAIT_COLORS.fill"
        fill-opacity="0.28"
        :stroke="TIMELINE_WAIT_COLORS.stroke"
        stroke-width="1.5"
        class="opacity-90"
        :class="cursorClass"
        @click="onClick"
      />
      <line
        v-if="width > 4"
        :x1="x + 1"
        :y1="y - 3"
        :x2="x + width - 1"
        :y2="y + barHeight + 3"
        :stroke="TIMELINE_WAIT_COLORS.stroke"
        stroke-width="1"
        stroke-opacity="0.25"
        class="pointer-events-none"
      />
      <line
        v-if="width > 4"
        :x1="x + width - 1"
        :y1="y - 3"
        :x2="x + 1"
        :y2="y + barHeight + 3"
        :stroke="TIMELINE_WAIT_COLORS.stroke"
        stroke-width="1"
        stroke-opacity="0.25"
        class="pointer-events-none"
      />
      <text
        v-if="width > 50"
        :x="x + 4"
        :y="y + barHeight / 2 + 4"
        class="fill-yellow-800 dark:fill-yellow-200 text-[9px] font-bold pointer-events-none"
      >
        wasted {{ formatTimelineTime(item.duration) }}
      </text>
    </template>
    <template v-else-if="item.status === 'running'">
      <!-- The ghost: how long the test usually takes, behind the attempt's bar. -->
      <rect
        v-if="ghostWidth"
        :x="x"
        :y="y + 0.5"
        :width="ghostWidth"
        :height="barHeight - 1"
        :rx="3"
        :ry="3"
        :style="TIMELINE_GHOST_STYLE"
        class="pointer-events-none"
        data-timeline-ghost
      />
      <!-- The attempt so far, amber once the Stuck? rule marks it. -->
      <rect
        :x="x"
        :y="y"
        :width="width"
        :height="barHeight"
        :rx="3"
        :ry="3"
        :style="timelineRunningFill(item.stuck)"
        class="cursor-pointer opacity-90"
        data-timeline-test
        data-timeline-running
        :data-stuck="item.stuck ? '' : undefined"
        :data-title="item.attemptKeys ? item.title : undefined"
        :data-attempt="item.attemptKeys ? (item.retries ?? 0) + 1 : undefined"
        @click="onClick"
      />
      <!-- Where the test usually ends, over a bar that ran past it: a notch at each edge, clear of the label. -->
      <path
        v-if="usualEndX !== null"
        :d="`M ${usualEndX} ${y} v 6 M ${usualEndX} ${y + barHeight} v -6`"
        stroke="white"
        stroke-width="1.5"
        stroke-opacity="0.9"
        class="pointer-events-none"
        data-timeline-usual-end
      />
      <text
        v-if="testLabel"
        :x="testLabelX"
        :y="y + barHeight / 2 + 4"
        class="text-[10px] font-medium pointer-events-none"
        :class="testLabelClass"
      >
        {{ testLabel }}
      </text>
      <!-- The leading edge, glowing while the attempt runs. -->
      <circle
        :cx="x + width"
        :cy="y + barHeight / 2"
        r="3"
        :style="timelineRunningFill(item.stuck)"
        filter="url(#glow)"
        class="pointer-events-none"
      />
    </template>
    <template v-else>
      <rect
        :x="testRect.x"
        :y="testRect.y"
        :width="testRect.width"
        :height="testRect.height"
        :rx="3"
        :ry="3"
        :style="testRect.style"
        class="cursor-pointer opacity-90"
        data-timeline-test
        :data-title="item.attemptKeys ? item.title : undefined"
        :data-attempt="item.attemptKeys ? (item.retries ?? 0) + 1 : undefined"
        :data-retried="item.retried ? '' : undefined"
        @click="onTestClick"
      />
      <!-- Lock brackets: a thin colored strip along the top edge per held lock. -->
      <rect
        v-for="(color, i) in lockColors ?? []"
        :key="`lock${i}`"
        :x="x"
        :y="y + i * 3"
        :width="width"
        :height="2.5"
        :fill="color"
        class="pointer-events-none"
      />
      <!-- Expand affordance: a chevron that turns down when the step waterfall is open. -->
      <text
        v-if="expandable && width > 22"
        :x="x + 4"
        :y="y + barHeight / 2 + 3.5"
        class="text-[10px] pointer-events-none select-none"
        :class="testLabelClass"
      >
        {{ item.expanded ? '▾' : '▸' }}
      </text>
      <text
        v-if="testLabel"
        :x="testLabelX"
        :y="y + barHeight / 2 + 4"
        class="text-[10px] font-medium pointer-events-none"
        :class="testLabelClass"
      >
        {{ testLabel }}
      </text>
    </template>
    <!-- Hook time over the test's bar: a wash hatched so it reads as not the test body; a stop at the pause bar: a
         pale band under upright stripes with a dashed edge, the time the test stood still. -->
    <template v-for="rect in hookRects" :key="rect.item.key">
      <rect
        :x="rect.x"
        :y="y"
        :width="rect.width"
        :height="barHeight"
        :rx="3"
        :ry="3"
        :fill="rect.fill"
        :stroke="rect.stroke"
        stroke-width="1"
        :stroke-dasharray="rect.paused ? '3 2' : undefined"
        :class="rect.item.testCaseId != null ? 'cursor-pointer' : 'cursor-default'"
        :data-timeline-hook="rect.paused ? undefined : ''"
        :data-timeline-paused="rect.paused ? '' : undefined"
        :data-status="rect.item.status"
        @mouseenter="onHookEnter(rect.item, $event)"
        @mouseleave="onHookLeave"
        @click="onHookClick(rect.item)"
      />
      <text
        v-if="rect.label"
        :x="rect.x + 4"
        :y="y + barHeight / 2 + 3.5"
        class="fill-gray-800 text-[9px] font-medium pointer-events-none select-none"
      >
        {{ rect.label }}
      </text>
    </template>
  </g>
</template>
