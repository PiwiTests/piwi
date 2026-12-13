<script setup lang="ts">
/**
 * One worker of a run as a tile of the Runs window (`DesktopRunsWindow`): in its bar, its number, where it stands
 * (`tabStatus`, its icon and tone), its test, whether that test waits for a person, and what the worker and its browsers
 * cost the machine while its run goes on (`useDesktopRunHub().costs`); under it, its page live (`DesktopRunLaneThumb`). The window watches the
 * lane, the tile only shows it. A click on the bar or the page shows the worker large (`focus`); the bar's last button,
 * for a host that opens page windows (`RUN_VIEW_HOST`'s `pageWindow`), opens the page the test shows in a window of its
 * own at its real size.
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { tabStatus } from '@piwitests/run-model/status';
import { testName } from '@piwitests/run-model/stop';
import { DESKTOP_RUN_ICONS, DESKTOP_TONE_COLORS } from '../utils/run-view';
import { PLAIN_RUN_VIEW_HOST, RUN_VIEW_HOST } from '../utils/run-view-host';
import { desktopLaneCost, desktopPageWindowAsk } from '../utils/runs-window';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
  /** The frames a second the tile shows its page at. */
  fps: number;
}>();
const emit = defineEmits<{ focus: [] }>();

const words = useRunUiWords();
const hub = useDesktopRunHub();
const { t } = words;

const lane = computed(() => props.worker.parallelIndex);
const number = computed(() => String(lane.value + 1));
const name = computed(() => words.say('runs_worker', { number: number.value }));
const status = computed(() => tabStatus(props.worker));
const statusWords = computed(() => words.say(status.value.message.key, status.value.message.args));
const test = computed(() => (props.worker.test ? testName(props.worker.test) : null));
const cost = computed(() => {
  const lanes = props.session.ended ? null : hub.state.costs[props.session.ref]?.lanes;
  const known = lanes?.[lane.value];
  return known ? desktopLaneCost(known, words) : null;
});
/** A page window: offered in a window of the shell, where the host opens them. */
const pageWindow = inject(RUN_VIEW_HOST, PLAIN_RUN_VIEW_HOST).pageWindow;
const windowable = ref(false);
onMounted(() => (windowable.value = !!pageWindow && !!tauriCore() && tauriWindowLabel() !== null));
const toast = useToast();
async function openPageWindow(): Promise<void> {
  const failed = await pageWindow?.(desktopPageWindowAsk(props.session.ref, props.worker, null));
  if (failed) toast.add({ title: t('runui_pageWindowFailed'), description: failed, color: 'error' });
}
</script>

<template>
  <article
    class="flex min-h-0 flex-col overflow-hidden rounded-md border border-default bg-default"
    :data-lane="lane"
    data-testid="runs-window-tile"
  >
    <div class="flex min-w-0 items-center border-b border-default">
      <button
        type="button"
        class="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left hover:bg-elevated/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
        :aria-label="t('runui_runsWindowShowLarge', { number })"
        :title="test ? `${statusWords} · ${test}` : statusWords"
        @click="emit('focus')"
      >
        <UIcon
          :name="DESKTOP_RUN_ICONS[status.icon]"
          class="size-4 shrink-0"
          :style="{ color: DESKTOP_TONE_COLORS[status.tone] }"
          aria-hidden="true"
        />
        <span class="shrink-0 text-sm font-semibold text-highlighted">{{ name }}</span>
        <span class="min-w-0 flex-1 truncate text-xs text-muted">{{ test ?? t('runui_tileIdle') }}</span>
        <span
          v-if="worker.person"
          class="flex shrink-0 items-center gap-1 text-xs font-semibold text-highlighted"
          :title="worker.person.text"
          data-testid="runs-window-tile-person"
        >
          <UIcon name="i-lucide-user-round" class="size-3.5" aria-hidden="true" />
          {{ t('runui_personTile') }}
        </span>
        <span
          v-if="cost"
          class="min-w-0 truncate text-xs text-muted tabular-nums"
          :title="t('runui_tileCostTitle', { cost })"
          data-testid="runs-window-tile-cost"
        >
          {{ cost }}
        </span>
      </button>
      <UButton
        v-if="windowable"
        size="xs"
        color="neutral"
        variant="ghost"
        icon="i-lucide-picture-in-picture-2"
        class="mr-1 shrink-0"
        :title="t('runui_pageWindowOpenTitle')"
        :aria-label="t('runui_pageWindowOpenWorker', { number })"
        data-testid="runs-window-tile-window"
        @click="openPageWindow"
      />
    </div>
    <DesktopRunLaneThumb
      class="flex-1 cursor-pointer"
      :session="session"
      :worker="worker"
      :fps="fps"
      :alt="test ?? name"
      @click="emit('focus')"
    />
  </article>
</template>
