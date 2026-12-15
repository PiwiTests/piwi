<script setup lang="ts">
import type { Lane } from '#shared/live-lanes';
import {
  LIVE_VIEW_END_TEXT,
  LIVE_WATCH_QUIET_TEXT,
  liveWorkerKey,
  liveWorkerName,
  type LiveWorkerState,
} from '#shared/live-view';
import { stepLabel } from '@piwitests/core/step-analysis';
import type { LiveTile } from '~/composables/useLiveWatch';
import { CURRENT_ITEM_RING_CLASS } from '@piwitests/run-ui/ui-classes';
import { STATUS_PALETTE } from '@piwitests/run-ui/status-palette';
import type { AttentionSignal } from '~/utils/live-attention';
import { liveStepOf, type LiveStepsByWorker } from '~/utils/live-steps';
import type { LiveWatchState } from '~/utils/live-watch';
import type { TestCaseResult } from '~~/types/api';

/**
 * **Watch all**: a tile for each worker in the run's live view, its latest image one a second at most, the test its
 * lane runs (as the run's stream sends the lane ready), the step it is on and what its test needs attention for (a
 * stop, a **Stuck?** mark). A click shows the worker in the lane panel, from its running row when the page holds one. A
 * tile scrolled out of sight is named to the watch (`hidden`, `HIDDEN_TILES_MS` after the last change), which sends it
 * no image until it shows again. In the demo, which runs no browser, each running lane's tile names its step in place
 * of its image, and a click shows its call log in the lane panel.
 */
const props = defineProps<{
  /** The workers in the run's live view; in the demo, a stand-in of each running lane. */
  workers: LiveWorkerState[];
  tiles: Record<string, LiveTile>;
  steps: LiveStepsByWorker;
  /** The run's running rows, which a click shows a worker from. */
  running: TestCaseResult[];
  /** The run's lanes as they stand, for the test each worker's lane runs. */
  lanes: Lane[];
  signals: AttentionSignal[];
  /** The worker the lane panel shows. */
  focused: { shard: number | null; worker: number; slot?: number } | null;
  state: LiveWatchState;
  /** The watch's streams bring nothing, not even the instance's heartbeat. */
  quiet: boolean;
  demo: boolean;
}>();
const emit = defineEmits<{
  focus: [worker: LiveWorkerState, row: TestCaseResult | null];
  retry: [];
  /** The workers whose tiles are out of sight now, by `liveWorkerKey`. */
  hidden: [keys: string[]];
}>();

/** How long the tiles in sight stay put before the watch hears which are hidden: a scroll is told once it stops. */
const HIDDEN_TILES_MS = 300;

/** The workers in lane order, by shard. */
const ordered = computed(() =>
  [...props.workers].sort(
    (a, b) => (a.shard ?? 0) - (b.shard ?? 0) || (a.slot ?? a.worker) - (b.slot ?? b.worker) || a.worker - b.worker,
  ),
);

/** The running row of a worker: of its lane when it says it, else of its index. */
function rowOf(worker: LiveWorkerState): TestCaseResult | null {
  return (
    props.running.find(
      (row) =>
        (row.shardIndex ?? null) === worker.shard &&
        (worker.slot !== undefined ? row.parallelIndex === worker.slot : row.workerIndex === worker.worker),
    ) ?? null
  );
}

interface TileView {
  key: string;
  worker: LiveWorkerState;
  row: TestCaseResult | null;
  name: string;
  tile: LiveTile | null;
  test: string | null;
  step: string | null;
  mark: { text: string; class: string } | null;
  focused: boolean;
}

const MARK_CLASS = { stuck: STATUS_PALETTE.running.stuck!.text, stopped: 'text-highlighted' } as const;

/** What a lane's running test needs attention for: a stop, else a **Stuck?** mark. */
function markOf(worker: LiveWorkerState): TileView['mark'] {
  if (worker.slot === undefined) return null;
  const own = props.signals.filter((signal) => signal.lane.shard === worker.shard && signal.lane.slot === worker.slot);
  const stop = own.find((signal) => signal.reason === 'stopped');
  if (stop) return { text: stop.stop ?? 'Stopped', class: MARK_CLASS.stopped };
  if (own.some((signal) => signal.reason === 'stuck')) return { text: 'Stuck?', class: MARK_CLASS.stuck };
  return null;
}

const views = computed<TileView[]>(() =>
  ordered.value.map((worker) => {
    const key = liveWorkerKey(worker);
    const row = rowOf(worker);
    const tile = props.tiles[key] ?? null;
    const lane = props.lanes.find((one) => one.id.shard === worker.shard && one.id.lane === worker.slot);
    const test = lane?.test?.title ?? row?.title ?? tile?.test ?? null;
    const step = test
      ? liveStepOf(props.steps, { shard: worker.shard, worker: row?.workerIndex ?? worker.worker, test })
      : null;
    const focused =
      !!props.focused &&
      props.focused.shard === worker.shard &&
      (props.focused.slot !== undefined && worker.slot !== undefined
        ? props.focused.slot === worker.slot
        : props.focused.worker === worker.worker);
    return {
      key,
      worker,
      row,
      name: liveWorkerName(worker),
      tile,
      test,
      step: step ? stepLabel(step) : null,
      mark: markOf(worker),
      focused,
    };
  }),
);

/** What the watch says while it shows no image, in place of the grid's images. */
const stateText = computed(() => {
  const state = props.state;
  if (props.demo) {
    return 'The demo runs no browser: each tile names its worker’s step, and a click shows the call its test is in, with the checkout page from a recorded trace in Inspect.';
  }
  if (props.quiet && !(state.kind === 'closed' && state.reason)) return LIVE_WATCH_QUIET_TEXT;
  if (state.kind === 'connecting' && state.again) return 'Opening the watch again…';
  if (state.kind !== 'closed') return null;
  if (state.reason) return LIVE_VIEW_END_TEXT[state.reason];
  if (state.status === 429) return 'As many pages as the run allows watch it now. Try again once one closes.';
  return 'The watch did not open, or was lost.';
});
const canRetry = computed(() => !props.demo && props.state.kind === 'closed' && props.state.reason !== 'run-ended');

// ── The tiles out of sight ───────────────────────────────────────────────────────────────────────────────────────

const grid = useTemplateRef<HTMLElement>('grid');
const hiddenKeys = new Set<string>();
const observed = new Map<Element, string>();
let observer: IntersectionObserver | null = null;
let hiddenTimer: ReturnType<typeof setTimeout> | null = null;
/** How many tiles the watch last heard were hidden. */
let toldHidden = 0;

/** Tell the watch which tiles are out of sight, once they stayed so `HIDDEN_TILES_MS`. */
function tellHidden(): void {
  if (hiddenTimer) clearTimeout(hiddenTimer);
  hiddenTimer = setTimeout(() => {
    hiddenTimer = null;
    toldHidden = hiddenKeys.size;
    emit('hidden', [...hiddenKeys]);
  }, HIDDEN_TILES_MS);
}

/** Watch every tile the grid holds now, and forget the ones that left it. */
function observeTiles(): void {
  if (!observer || !grid.value) return;
  const now = new Map<Element, string>();
  for (const element of grid.value.querySelectorAll<HTMLElement>('[data-tile]')) {
    now.set(element, element.dataset.tile!);
    if (!observed.has(element)) observer.observe(element);
  }
  let changed = false;
  for (const [element, key] of observed) {
    if (now.has(element)) continue;
    observer.unobserve(element);
    changed = hiddenKeys.delete(key) || changed;
  }
  observed.clear();
  for (const [element, key] of now) observed.set(element, key);
  if (changed) tellHidden();
}

onMounted(() => {
  observer = new IntersectionObserver((entries) => {
    if (!observer) return;
    for (const entry of entries) {
      const key = observed.get(entry.target);
      if (key === undefined) continue;
      if (entry.isIntersecting) hiddenKeys.delete(key);
      else hiddenKeys.add(key);
    }
    tellHidden();
  });
  observeTiles();
});
watch(() => views.value.map((view) => view.key).join('|'), observeTiles, { flush: 'post' });
onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
  if (hiddenTimer) clearTimeout(hiddenTimer);
  hiddenTimer = null;
  // No tile shows any more: none is hidden from the watch either.
  if (toldHidden) emit('hidden', []);
});

function capitalized(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** A tile's name as a button: what a click does, then what the tile shows in words. */
function tileLabel(view: TileView): string {
  const shows = [view.test, view.mark?.text, view.step, view.tile?.refused].filter(Boolean);
  return `Show ${view.name} in full${shows.length ? `: ${shows.join(', ')}` : ''}`;
}
</script>

<template>
  <section
    class="space-y-2 max-sm:px-4"
    aria-label="Every worker of the run"
    data-testid="watch-all"
    data-shot="watch-all"
  >
    <p v-if="stateText" class="flex flex-wrap items-center gap-2 text-xs text-muted" role="status">
      {{ stateText }}
      <DocLink v-if="quiet && !demo" to="operate/deployment#reverse-proxy-https" no-icon
        >Reverse proxy settings</DocLink
      >
      <UButton
        v-if="canRetry"
        size="xs"
        color="neutral"
        variant="outline"
        label="Watch again"
        data-testid="watch-all-retry"
        @click="emit('retry')"
      />
    </p>
    <p v-if="!views.length" class="text-xs text-muted">No worker of the run is in its live view now.</p>
    <!-- Its padding leaves room for the shown worker's ring inside the scrolling block. -->
    <ul ref="grid" class="grid grid-cols-2 gap-2 p-1 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6">
      <li v-for="view in views" :key="view.key" class="min-w-0" :data-tile="view.key">
        <button
          type="button"
          class="group block w-full min-w-0 rounded-md border border-default bg-default p-1.5 text-left hover:bg-elevated focus-visible:outline-2 focus-visible:outline-primary"
          :class="view.focused ? CURRENT_ITEM_RING_CLASS : ''"
          :aria-pressed="view.focused"
          :aria-label="tileLabel(view)"
          :data-worker="view.key"
          data-testid="watch-all-tile"
          @click="emit('focus', view.worker, view.row)"
        >
          <div class="relative aspect-[16/10] w-full overflow-hidden rounded bg-elevated">
            <img
              v-if="view.tile?.url"
              :src="view.tile.url"
              :alt="`The page ${view.name} is on`"
              class="size-full object-contain"
              :class="view.tile.refused ? 'opacity-40' : ''"
              data-testid="watch-all-image"
            />
            <p
              v-if="!view.tile?.url || view.tile.refused"
              class="absolute inset-0 flex items-center justify-center p-2 text-center text-xs text-muted wrap-anywhere"
            >
              {{ view.tile?.refused ?? (demo ? (view.step ?? 'Between two steps') : 'Waiting for its first image…') }}
            </p>
          </div>
          <div class="mt-1.5 flex min-w-0 items-baseline gap-2">
            <span class="shrink-0 text-xs font-semibold text-highlighted">{{ capitalized(view.name) }}</span>
            <span v-if="view.mark" class="truncate text-xs" :class="view.mark.class" data-testid="watch-all-mark">{{
              view.mark.text
            }}</span>
          </div>
          <p class="truncate text-xs text-muted" :title="view.test ?? undefined">
            {{ view.test ?? 'Between two tests' }}
          </p>
          <p v-if="view.step && !demo" class="truncate font-mono text-xs text-muted" :title="view.step">
            {{ view.step }}
          </p>
        </button>
      </li>
    </ul>
  </section>
</template>
