<script setup lang="ts">
import { computed } from 'vue';
import {
  isGapKind,
  isHookKind,
  isRunRowKind,
  runningTimeNotes,
  testTimeNotes,
  type TimelineItem,
} from '~/composables/useTimelineModel';
import {
  RUN_PHASE_NOTES,
  TIMELINE_TOOLTIP_MAX_WIDTH,
  TIMELINE_PAUSE_COLORS,
  TIMELINE_WAIT_COLORS,
  pauseReasonText,
  timelineStatusColor,
  timelineHookColors,
  timelineRunRowColor,
  timelineStepColor,
  formatTimelineTime,
  timelineTooltipSide,
} from '~/utils/timeline';
import { stepHookName } from '#shared/step-tree';
import { lockLabel } from '#shared/test-locks';

const props = defineProps<{
  /** The hover state the timeline shares with its focus overlay: the hovered item and the pointer. */
  state: { item: TimelineItem | null; pos: { x: number; y: number } };
  /** Lock name → color, so the tooltip swatches match the brackets. */
  lockColorMap?: Map<string, string>;
  /** Every attempt of a test that ran more than once, first attempt first; empty otherwise. */
  attempts?: (item: TimelineItem) => TimelineItem[];
}>();

const item = computed(() => props.state.item);

const swatchStyle = computed(() => {
  const hovered = item.value;
  if (!hovered) return {};
  if (hovered.kind === 'test' && hovered.stuck) return { backgroundColor: STATUS_PALETTE.running.stuck!.color };
  if (hovered.kind === 'test') return { backgroundColor: timelineStatusColor(hovered.status, hovered.flaky) };
  if (hovered.kind === 'step')
    return { backgroundColor: timelineStepColor(hovered.category ?? 'other', hovered.status === 'failed') };
  if (hovered.kind === 'phase' || hovered.kind === 'run-step')
    return { backgroundColor: timelineRunRowColor(hovered.kind, hovered.phase, hovered.status === 'failed') };
  if (hovered.kind === 'wait') {
    return { backgroundColor: TIMELINE_WAIT_COLORS.swatch + '66', borderColor: TIMELINE_WAIT_COLORS.swatch };
  }
  if (hovered.kind === 'pause')
    return { backgroundColor: TIMELINE_PAUSE_COLORS.fill, borderColor: TIMELINE_PAUSE_COLORS.stroke };
  if (isGapKind(hovered.kind)) return { borderColor: '#9ca3af' };
  const hook = timelineHookColors(hovered.status);
  return { backgroundColor: hook.fill, opacity: Math.max(hook.opacity, 0.5) };
});

/** The small uppercase label before the title: a hook section's side, else the bar's kind. */
const kindLabel = computed(() => {
  const hovered = item.value;
  if (!hovered) return '';
  if (hovered.kind === 'step') return hovered.category ?? 'step';
  if (hovered.kind === 'pause') return 'paused';
  if (hovered.kind === 'phase') return 'run';
  if (hovered.kind === 'run-step') return 'step';
  return hovered.section ?? hovered.kind;
});

/** A hook section's hooks and fixtures by short name (`beforeAll`, `fixture "db"`). */
const hookRows = computed(() =>
  (item.value?.hooks ?? []).map((hook) => ({
    name: stepHookName(hook) ?? hook.title,
    duration: hook.duration,
    failed: hook.failed === true,
  })),
);

const isGap = computed(() => (item.value ? isGapKind(item.value.kind) : false));

/** Every attempt of the hovered test, when Playwright ran it more than once. */
const attemptList = computed<TimelineItem[]>(() => {
  const hovered = item.value;
  if (!hovered || hovered.kind !== 'test' || !props.attempts) return [];
  const attempts = props.attempts(hovered);
  return attempts.length > 1 ? attempts : [];
});

/** One row per attempt: its own status, when it started on the run's axis, how long it took and where. */
const attemptRows = computed(() =>
  attemptList.value.map((attempt) => {
    const color = timelineStatusColor(attempt.status, attempt.flaky);
    return {
      key: attempt.key,
      label: `Attempt ${(attempt.retries ?? 0) + 1}`,
      status: formatStatusLabel(attempt.status),
      // A retried attempt's dot is an outline, like its bar.
      dot: attempt.retried ? { borderColor: color, borderWidth: '1.5px' } : { backgroundColor: color },
      facts: `at ${formatTimelineTime(attempt.start)} · ${formatTimelineTime(attempt.duration)} · Worker ${attempt.slot != null ? attempt.slot + 1 : attempt.workerIndex}`,
      current: attempt.key === item.value?.key,
    };
  }),
);

/** What the attempts came to: the last one decides the test's outcome. */
const attemptsOutcome = computed(() => {
  const last = attemptList.value[attemptList.value.length - 1];
  if (!last) return null;
  const number = (last.retries ?? 0) + 1;
  switch (statusPaletteKey(last.status, last.flaky)) {
    case 'flaky':
      return `Passed on attempt ${number}`;
    case 'failed':
      return `Failed all ${number} attempts`;
    default:
      return `Attempt ${number} ${formatStatusLabel(last.status)}`;
  }
});

/** Where the hovered item ran: its worker, or for a phase of the run or a step named in one, its shard, if any. */
const placeLabel = computed(() => {
  const hovered = item.value;
  if (!hovered) return null;
  if (isRunRowKind(hovered.kind)) return hovered.shardIndex == null ? null : `Shard ${hovered.shardIndex}`;
  return `Worker ${hovered.slot != null ? hovered.slot + 1 : hovered.workerIndex}`;
});

/** The worker process, named when it differs from the lane's worker number. */
const processLabel = computed(() => {
  const hovered = item.value;
  if (!hovered || hovered.slot == null || hovered.slot === hovered.workerIndex) return null;
  return `process ${hovered.workerIndex}`;
});

/** What an empty stretch of the lane was: idle time, or a new worker process starting. */
const gapText = computed<string[]>(() => {
  const hovered = item.value;
  if (!hovered?.gap) return [];
  const { after, before } = hovered.gap;
  if (hovered.kind === 'restart' && after && before) {
    const ended = isFailedStatus(after.status)
      ? `Process ${after.workerIndex} ended after “${after.title}” failed: Playwright replaces a worker process after a failure.`
      : `Process ${after.workerIndex} ended after “${after.title}”. Playwright starts a new worker process after a failure, and for tests that need another project or different worker options.`;
    return [ended, `This is the old process shutting down and process ${before.workerIndex} starting up.`];
  }
  if (after && before) return [`No test ran on this worker between “${after.title}” and “${before.title}”.`];
  if (before) return [`No test ran on this worker before “${before.title}”.`];
  if (after) return [`No test ran on this worker after “${after.title}”: it had none left while the others finished.`];
  return [];
});

/**
 * What a test bar says about its time: the duration Playwright reported, and how long the test stood paused; for a
 * running attempt, how long its test usually takes and whether it is stuck. For a phase of the run, what it covers.
 */
const timeNotes = computed(() => {
  const hovered = item.value;
  if (hovered?.kind === 'phase' && hovered.phase) return [RUN_PHASE_NOTES[hovered.phase]];
  if (hovered?.kind !== 'test') return [];
  return hovered.status === 'running' ? runningTimeNotes(hovered) : testTimeNotes(hovered);
});

/** What clicking the bar does, for the bars whose click is not obvious. */
const clickHint = computed(() => {
  const hovered = item.value;
  if (hovered?.kind === 'phase') return 'Click to zoom in on this phase';
  if (!hovered || hovered.testCaseId == null) return null;
  if (hovered.kind === 'pause') return 'Click to open the steps around this stop';
  if (!isHookKind(hovered.kind)) return null;
  return 'Click to open the steps on this hook';
});

// Anchor right/bottom of the cursor by default, flipping near the viewport
// edges so the tooltip never overflows off-screen.
const flipX = computed(() => timelineTooltipSide(props.state.pos.x, window.innerWidth) === 'left');
const maxWidth = computed(() => {
  const { x } = props.state.pos;
  return Math.min(TIMELINE_TOOLTIP_MAX_WIDTH, (flipX.value ? x : window.innerWidth - x) - 16);
});

/** The tooltip's height, measured before it is painted: its text wraps to the room beside the pointer. */
const root = useTemplateRef<HTMLElement>('root');
const height = ref(0);
watch(
  () => (item.value ? [item.value, maxWidth.value] : null),
  (shown) => {
    if (shown) height.value = root.value?.offsetHeight ?? 0;
  },
  { flush: 'post' },
);

const positionStyle = computed(() => {
  const { x, y } = props.state.pos;
  const flipY = y - 10 + height.value > window.innerHeight && y > window.innerHeight / 2;
  return {
    left: flipX.value ? undefined : `${x + 12}px`,
    right: flipX.value ? `${window.innerWidth - x + 12}px` : undefined,
    maxWidth: `${maxWidth.value}px`,
    top: flipY ? undefined : `${y - 10}px`,
    bottom: flipY ? `${window.innerHeight - y + 10}px` : undefined,
  };
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="item"
      ref="root"
      data-testid="timeline-tooltip"
      class="fixed z-[9999] pointer-events-none rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 px-3 py-2 text-xs shadow-lg"
      :style="positionStyle"
    >
      <div class="flex items-center gap-2 mb-1">
        <span
          class="inline-block size-2.5 rounded-full shrink-0"
          :class="{ 'border border-dashed': item.kind === 'wait' || isGap }"
          :style="swatchStyle"
        />
        <span class="min-w-0 font-medium text-gray-900 dark:text-white max-w-64 truncate">
          <span
            v-if="item.kind !== 'test' && !isGap"
            class="uppercase text-[10px] tracking-wider mr-1"
            :class="item.kind === 'wait' ? 'text-amber-500' : 'text-gray-500'"
          >
            {{ kindLabel }}
          </span>
          {{ item.title }}
        </span>
      </div>
      <div v-if="item.subtitle" class="mb-1 font-mono text-[11px] text-gray-400 truncate max-w-72">
        {{ item.subtitle }}
      </div>
      <div class="flex flex-wrap items-center gap-x-3 text-gray-500">
        <span v-if="item.kind === 'pause'">{{ pauseReasonText(item.status) }}</span>
        <span v-else-if="!isGap">{{ statusChipLabel(item.status, item.flaky, item.endedAtStop) }}</span>
        <span>{{ formatTimelineTime(item.duration) }}</span>
        <span v-if="placeLabel">
          {{ placeLabel }}<template v-if="processLabel"> · {{ processLabel }}</template>
        </span>
        <span v-if="item.parentTitle" class="italic truncate max-w-48">
          {{ item.kind === 'run-step' ? 'in' : 'for' }} {{ item.parentTitle }}
        </span>
      </div>
      <p v-for="(line, i) in gapText" :key="i" class="mt-1 text-gray-500 dark:text-gray-400 max-w-72">{{ line }}</p>
      <p
        v-for="(note, i) in timeNotes"
        :key="`time${i}`"
        class="mt-1 text-gray-400 max-w-72"
        data-testid="timeline-time-note"
      >
        {{ note }}
      </p>
      <ul v-if="hookRows.length" class="mt-1.5 space-y-0.5 max-w-72" data-testid="timeline-tooltip-hooks">
        <li
          v-for="(hook, i) in hookRows"
          :key="i"
          class="flex items-center gap-2"
          :class="hook.failed ? 'text-red-500 font-medium' : 'text-gray-600 dark:text-gray-300'"
        >
          <UIcon :name="hook.failed ? 'i-lucide-x' : 'i-lucide-dot'" class="size-3 shrink-0" />
          <span class="truncate">{{ hook.name }}</span>
          <span class="ml-auto pl-2 tabular-nums text-gray-400">{{ formatTimelineTime(hook.duration) }}</span>
        </li>
      </ul>
      <div v-if="attemptRows.length" class="mt-1.5 max-w-80" data-testid="timeline-tooltip-attempts">
        <p class="text-gray-600 dark:text-gray-300">{{ attemptsOutcome }}</p>
        <ul class="mt-0.5 space-y-0.5">
          <li
            v-for="row in attemptRows"
            :key="row.key"
            class="flex flex-wrap items-center gap-x-2"
            :class="row.current ? 'font-medium text-gray-900 dark:text-white' : 'text-gray-500'"
            :data-current="row.current ? '' : undefined"
          >
            <span class="inline-block size-2 rounded-full shrink-0 border-solid" :style="row.dot" />
            <span class="shrink-0">{{ row.label }}</span>
            <span class="shrink-0">{{ row.status }}</span>
            <span class="ml-auto pl-2 tabular-nums whitespace-nowrap">{{ row.facts }}</span>
          </li>
        </ul>
      </div>
      <div v-if="item.error" class="mt-1 text-red-500 line-clamp-2 break-words max-w-72">{{ item.error }}</div>
      <div v-if="clickHint" class="mt-1 text-[11px] text-gray-400">{{ clickHint }}</div>
      <div v-if="item.locks?.length" class="flex items-center gap-2 flex-wrap mt-1 text-gray-500">
        <UIcon name="i-lucide-lock" class="size-3 shrink-0" />
        <span v-for="lock in item.locks" :key="lock" class="inline-flex items-center gap-1">
          <span
            class="inline-block size-2 rounded-sm shrink-0"
            :style="{ backgroundColor: lockColorMap?.get(lock) ?? '#a1a1aa' }"
          />
          {{ lockLabel(lock) }}
        </span>
      </div>
    </div>
  </Teleport>
</template>
