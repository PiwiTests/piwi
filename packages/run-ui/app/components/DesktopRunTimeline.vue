<script setup lang="ts">
/**
 * A run's timeline in the Runs window (`DesktopRunsWindow`): a row a worker, each of its attempts a bar from when it
 * began to when it ended, or to now while it runs (`timelineOf`), colored by how it came out (`desktopAttemptMark`, the
 * status palette), its test, project, retry, outcome and time in its tooltip (`desktopAttemptTitle`); the axis marks
 * the time since the run began (`desktopTimelineTick`). A click on a row's name or on one of its bars shows that worker
 * large (`focus`); the row of the worker shown large is marked. The clock starts once the page is mounted, so a server
 * render shows no bar, and ticks each second while an attempt runs.
 */
import { timelineOf, type RunAttempts } from '@piwitests/run-model/timeline';
import { desktopAttemptMark, desktopAttemptTitle, desktopTimelineTick } from '../utils/runs-window';
import { STATUS_PALETTE } from '../utils/status-palette';
import { PRESSED_TOGGLE_CLASS } from '../utils/ui-classes';

const props = defineProps<{
  /** The run's attempts as the hub told them; null before the first one. */
  attempts: RunAttempts | null;
  /** The lane of the worker shown large; null while every worker shows as a tile. */
  focused: number | null;
}>();
const emit = defineEmits<{ focus: [lane: number] }>();

const words = useRunUiWords();
const { t } = words;

/** The clock, in ms since the epoch: null until the page is mounted. */
const now = ref<number | null>(null);
const running = computed(() => props.attempts?.attempts.some((attempt) => attempt.ended === null) ?? false);
const ticker = useIntervalFn(() => (now.value = Date.now()), 1000, { immediate: false });
onMounted(() => {
  now.value = Date.now();
  watch(
    running,
    (on) => {
      now.value = Date.now();
      if (on) ticker.resume();
      else ticker.pause();
    },
    { immediate: true },
  );
});

const timeline = computed(() =>
  props.attempts?.attempts.length && now.value !== null ? timelineOf(props.attempts, now.value) : null,
);
const rows = computed(() =>
  (timeline.value?.rows ?? []).map((row) => ({
    lane: row.lane,
    name: words.say('runs_worker', { number: String(row.lane + 1) }),
    bars: row.bars.map((bar) => ({
      key: bar.attempt.n,
      style: { left: `${bar.left * 100}%`, width: `max(2px, ${bar.width * 100}%)` },
      color: STATUS_PALETTE[desktopAttemptMark(bar.attempt).palette].bg,
      title: desktopAttemptTitle(bar.attempt, now.value ?? bar.attempt.began, words),
      running: bar.attempt.ended === null,
    })),
  })),
);
const ticks = computed(() =>
  (timeline.value?.ticks ?? []).map((tick) => ({
    label: desktopTimelineTick(tick.seconds),
    style: { left: `${tick.left * 100}%` },
  })),
);
</script>

<template>
  <section class="space-y-1.5" data-testid="runs-window-timeline">
    <h2 class="text-sm font-semibold text-highlighted">{{ t('runui_timelineLabel') }}</h2>
    <p v-if="!rows.length" class="text-xs text-muted">{{ t('runui_timelineEmpty') }}</p>
    <div v-else class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2 gap-y-1">
      <span />
      <div class="relative h-4 text-xs text-muted tabular-nums" aria-hidden="true">
        <span
          v-for="tick in ticks"
          :key="tick.label"
          class="absolute top-0 -translate-x-1/2 first:translate-x-0"
          :style="tick.style"
        >
          {{ tick.label }}
        </span>
      </div>
      <template v-for="row in rows" :key="row.lane">
        <button
          type="button"
          class="rounded px-1.5 py-0.5 text-left text-xs text-highlighted hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary"
          :class="focused === row.lane ? PRESSED_TOGGLE_CLASS : ''"
          :aria-current="focused === row.lane ? 'true' : undefined"
          @click="emit('focus', row.lane)"
        >
          {{ row.name }}
        </button>
        <div class="relative h-4 overflow-hidden rounded-sm bg-elevated" data-testid="runs-window-timeline-row">
          <span
            v-for="bar in row.bars"
            :key="bar.key"
            class="absolute inset-y-0 cursor-pointer rounded-sm"
            :class="[bar.color, bar.running ? 'animate-pulse' : '']"
            :style="bar.style"
            :title="bar.title"
            role="img"
            :aria-label="bar.title"
            data-testid="runs-window-timeline-bar"
            @click="emit('focus', row.lane)"
          />
        </div>
      </template>
    </div>
  </section>
</template>
