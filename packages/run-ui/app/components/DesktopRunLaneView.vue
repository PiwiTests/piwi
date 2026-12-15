<script setup lang="ts">
/**
 * Desktop shell only: a worker's lane in the Local runs tray, where its reporter shows it while its test runs
 * (`watch`), in its card (`DesktopRunPageCard`) while it is watched or the hub said why it would not show it. **Watch**
 * (on the worker's row of controls while its test runs, in the card's head at a stop) shows the page of the lane's
 * running test as it paints, and of each stop it comes to, through its tests and the workers Playwright starts in it,
 * until it is turned off or the run ends (the run page's **Watch** and **Pause and watch** turn it on too, through
 * `useDesktopRunHub`). The frames come at the pace the view names (`pace`: a lane shown alone's by default), and are
 * drawn into one image (`DesktopRunLiveImage`), which keeps the last one, dimmed
 * and marked as running, until a frame of the page as it is now comes (`laneFrameNow`): across a Step, a Resume and
 * between two tests, as the tray opens again or the window shows again (a frame of an earlier view of the lane), and
 * while the lane says why it sends none. At a stop of a test, the stop takes the clicks, the keys (with **Interact**
 * on, `interact`, which Escape on the image turns off, but while a pick or a check runs in the page, which takes it) and **Pick on the image** on the image as it does on a stop
 * watched live: the window watches the stop through the lane. Turned off, the stop's Watch and Interact go off for the worker
 * too. Who watches the page shows in the card's head, and who drives the stop at its foot (`foot`). **Open the trace so
 * far**, in the card's head while the lane is watched and its worker runs a test whose reporter answers the ask
 * (`canOpenTrace`), asks the hub to open Playwright's trace viewer on that test's trace as it stands when the viewer
 * opens, on the machine the run runs on (`openTrace`): its sentence shows under the test as the worker's other answers
 * do (`said`). **Inspect**, beside it, for a host that has it (`RUN_VIEW_HOST`'s `inspect`: the dashboard's desktop
 * build, not Piwi Runner), shows the page of that test at each of its calls under the image (the host's `view`), which
 * the host's server reads while it shows (`setInspect`), following the lane's next tests, until it is turned off or the
 * lane is no longer watched; why the server refused to open it shows under the test, whoever asked
 * (`inspectRefusalOf`). While the test has more than one page open and its worker's reporter lists them
 * (`HubWorker.pages`), a row over the image names each, the one the test shows marked: a click on one shows it in
 * place of the page the test shows (`pinPage`), which takes no clicks, keys nor pick, until **Follow the test**, a click
 * on it again, or the page closes; beside each, for a host that opens page windows (`RUN_VIEW_HOST`'s `pageWindow`), a
 * button opens that page in a window of its own at its real size. **Assist**, while the watched lane runs a test whose
 * worker takes it (the `assist` intent) and the image shows its page as it is now, sends the clicks and keys on the image
 * to that page as the test goes on, one person at a time, until it is turned off, Escape on the image, the test ends or
 * the lane is no longer watched; a stop the test comes to takes its own input meanwhile. Who assists shows under the
 * image to every viewer (`HubWorker.assistant`).
 */
import type { HubSession, HubWorker } from '@piwitests/core/run-hub';
import { FOCUSED_LANE_PACE, type LanePace } from '@piwitests/core/run-view';
import { lanePageName, lanePageSize } from '@piwitests/run-model/pages';
import { driverOf, givesBack } from '@piwitests/run-model/presence';
import { canOpenTrace, laneFrameNow, stopIntents } from '@piwitests/run-model/stop';
import type { DesktopLaneFrame, DesktopRunAnswer } from '../composables/useDesktopRunHub';
import {
  desktopLaneKey,
  desktopRunStop,
  type DesktopLaneAt,
  type DesktopLiveImageHandle,
  type DesktopRunInputTarget,
} from '../utils/run-view';
import { PLAIN_RUN_VIEW_HOST, RUN_VIEW_HOST } from '../utils/run-view-host';
import { desktopPageWindowAsk } from '../utils/runs-window';

const props = defineProps<{
  session: HubSession;
  worker: HubWorker;
  /** A command for this worker is on its way: a pick waits for it. */
  busy: boolean;
  /** Gives back the stop `since` names, once Interact went off and its input went. */
  giveBack: (since: string) => Promise<void>;
  /** Who watches the page, in the card's head. */
  watchers?: string | null;
  /** The pace the image shows the page at (`LanePace`): `FOCUSED_LANE_PACE` when none is named. */
  pace?: LanePace;
}>();

const emit = defineEmits<{
  /** What a pick on the image, the input or Open the trace so far answered, to show under the test. */
  said: [answer: DesktopRunAnswer, options: { picked?: boolean }];
  /** A pick on the image is on its way, or came back. */
  picking: [on: boolean];
  /** The stop is being given back as Interact goes off, or was: the worker's buttons wait meanwhile. */
  releasing: [on: boolean];
}>();

/** What this page holds the worker's buttons for (a pick, a give-back), said to the worker, and let go as it goes. */
const held = { picking: false, releasing: false };
function holding(what: 'picking' | 'releasing', on: boolean): void {
  held[what] = on;
  if (what === 'picking') emit('picking', on);
  else emit('releasing', on);
}
onBeforeUnmount(() => {
  if (held.picking) emit('picking', false);
  if (held.releasing) emit('releasing', false);
});

const hub = useDesktopRunHub();
const words = useRunUiWords();
const { t } = words;
/** Interact, as the person left it for the worker's lane, kept by the window. */
const interact = defineModel<boolean>('interact', { default: false });

const runRef = computed(() => props.session.ref);
const lane = computed(() => props.worker.parallelIndex);
const watched = computed(() => hub.watchesLane(runRef.value, lane.value));
/** Why the hub would not show the lane, the last time the window asked. */
const refusedLane = computed(() => hub.state.laneRefusals[desktopLaneKey(runRef.value, lane.value)] ?? null);
// A refused lane takes no input: Interact goes off, to be turned on again on a lane that takes it.
watch(refusedLane, (refused) => {
  if (refused && interact.value) interact.value = false;
});
const stop = computed(() => desktopRunStop(props.worker));
const takes = computed(() => (stop.value ? stopIntents(props.worker, stop.value) : []));

// ── The pages ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The open pages of the lane's running test, while it is watched and its worker's reporter lists them. */
const pages = computed(() => (watched.value ? (props.worker.pages ?? []) : []));
/** The page the image shows in place of the one the test shows, of this worker alone; null while it follows the test. */
const pinned = computed(() => {
  const pin = hub.lanePin(runRef.value, lane.value);
  return pin && pin.worker === props.worker.worker ? pin.page : null;
});
/** A pin's ask waits for the hub's answer: the row waits with it. */
const pinning = ref(false);

/** Shows a page of the lane in place of the one the test shows, or follows the test again (null). */
async function pinTo(page: string | null): Promise<void> {
  if (pinning.value) return;
  pinning.value = true;
  try {
    // A pinned page takes no input: a stop the window drives is given back first.
    if (page && interact.value) await interactOff();
    const answer = await hub.pinPage(runRef.value, lane.value, page ? { worker: props.worker.worker, page } : null);
    if (!answer.ok) emit('said', answer, {});
  } finally {
    pinning.value = false;
  }
}

// A pin of a worker that left the lane, or of a page its test closed, follows the test again.
watch(
  () => [props.worker.worker, props.worker.pages?.map((page) => page.page).join() ?? null] as const,
  ([worker, listed]) => {
    const pin = hub.lanePin(runRef.value, lane.value);
    if (!pin) return;
    if (pin.worker !== worker || (listed !== null && !listed.split(',').includes(pin.page))) {
      void hub.pinPage(runRef.value, lane.value, null);
    }
  },
  { immediate: true },
);

/** A page window: offered in a window of the shell, where the host opens them. */
const pageWindow = inject(RUN_VIEW_HOST, PLAIN_RUN_VIEW_HOST).pageWindow;
const windowable = ref(false);
onMounted(() => (windowable.value = !!pageWindow && !!tauriCore() && tauriWindowLabel() !== null));
const toast = useToast();

/** One of the lane's pages in a window of its own, at its real size. */
async function openPageWindow(page: string): Promise<void> {
  const failed = await pageWindow?.(desktopPageWindowAsk(runRef.value, props.worker, page));
  if (failed) toast.add({ title: t('runui_pageWindowFailed'), description: failed, color: 'error' });
}

/** A page's button's tooltip: its address, and what a click on it does. */
function pageTitle(page: { page: string; url: string }): string {
  return t(pinned.value === page.page ? 'runui_laneUnpinTitle' : 'runui_lanePinTitle', { url: page.url });
}

// ── The frames ────────────────────────────────────────────────────────────────────────────────────────────────────

const liveImage = useTemplateRef<DesktopLiveImageHandle>('liveImage');
/** Where the image shown stands: the worker that sent it, its test, its stop, and the view of the lane it came in. */
const shown = ref<(DesktopLaneAt & { view: number }) | null>(null);
/** Why the lane sends no frame now, where it stood as it said so. */
const refused = ref<(DesktopLaneAt & { text: string }) | null>(null);
/** How many times the lane said why it sends no frame: a frame drawn before the last time clears none of it. */
let refusals = 0;
/** The image shows the page as it is now: the stop the worker stands at, else the test it runs, in this view. */
const current = computed(
  () =>
    !!shown.value &&
    shown.value.view === hub.laneView(runRef.value, lane.value) &&
    laneFrameNow(shown.value, props.worker),
);
/** Why the lane sends no frame of the page as it is now. */
const refusedNow = computed(() =>
  refused.value && laneFrameNow(refused.value, props.worker) ? refused.value.text : null,
);
/** The image is the page as it is now, and frames of it come. */
const live = computed(() => current.value && !refusedNow.value);
/** Pick on the image is on: the next click on it names the element under the pointer. */
const picking = ref(false);
let unlisten: (() => void) | null = null;

function heard(frame: DesktopLaneFrame, view: number): void {
  const at: DesktopLaneAt = { worker: frame.worker, test: frame.test, since: frame.since };
  if ('refused' in frame) {
    refusals++;
    refused.value = { ...at, text: frame.refused };
    // A frame waiting, or decoding, came before: the image stays as it is, dimmed.
    liveImage.value?.drop();
    return;
  }
  const seen = refusals;
  liveImage.value?.draw(frame, () => {
    shown.value = { ...at, view };
    if (refusals === seen) refused.value = null;
  });
}

/** Listens for the lane's frames while it is watched; its image goes once it is not. */
function listen(on: boolean): void {
  unlisten?.();
  unlisten = null;
  if (on) {
    unlisten = hub.onLaneFrame(runRef.value, lane.value, heard, props.pace ?? FOCUSED_LANE_PACE);
    return;
  }
  shown.value = null;
  refused.value = null;
  picking.value = false;
  liveImage.value?.clear();
}

onMounted(() => listen(watched.value));
// Once the card is drawn: the frame kept comes at once, into its image.
watch(watched, listen, { flush: 'post' });
watch(
  () => props.pace ?? FOCUSED_LANE_PACE,
  (pace) => {
    if (unlisten) hub.paceLane(runRef.value, lane.value, heard, pace);
  },
);
onBeforeUnmount(() => {
  unlisten?.();
  unlisten = null;
});

// ── At a stop ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The stop the image shows takes the clicks and keys on it: Interact sends them. */
const canInteract = computed(() => !!stop.value && current.value && !pinned.value && takes.value.includes('input'));
/** Where the clicks and keys on the image go: the stop it shows, while Interact is on, else the test it assists. */
const inputTarget = computed((): DesktopRunInputTarget | null => {
  const at = stop.value;
  if (at) {
    return canInteract.value && interact.value
      ? {
          ref: runRef.value,
          worker: props.worker.worker,
          since: at.since,
          clickCounts: takes.value.includes('input-clicks'),
          acting: !!at.acting,
        }
      : null;
  }
  const test = props.worker.test;
  return assisting.value && current.value && !pinned.value && test
    ? { ref: runRef.value, worker: props.worker.worker, since: null, test: test.id, clickCounts: true, acting: false }
    : null;
});
const pickable = computed(() => !!stop.value && current.value && !pinned.value && takes.value.includes('pick-at'));

async function pickAt(point: { x: number; y: number }): Promise<void> {
  const since = stop.value?.since;
  if (!since || !pickable.value || props.busy) return;
  picking.value = false;
  holding('picking', true);
  const answer = await hub.command({
    type: 'pick-at',
    ref: runRef.value,
    worker: props.worker.worker,
    since,
    ...point,
  });
  holding('picking', false);
  emit('said', answer, { picked: true });
}

watch(pickable, (can) => {
  if (!can) picking.value = false;
});

function onEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && picking.value) picking.value = false;
}

onMounted(() => document.addEventListener('keydown', onEscape));
onBeforeUnmount(() => document.removeEventListener('keydown', onEscape));

// ── Assist ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The watched lane's running test takes a person's input as it runs. */
const assistable = computed(
  () => watched.value && !stop.value && !pinned.value && props.worker.intents.includes('assist'),
);
/** This window assists the lane's running test. */
const assisting = computed(() => !!props.worker.assistant?.self);
/** Who assists the lane's running test, as every viewer reads it; null while nobody does. */
const assistantLine = computed(() => {
  const who = props.worker.assistant;
  if (!who || !watched.value) return null;
  if (who.self) return t('runui_assistYou');
  const name =
    who.kind === 'desktop'
      ? words.say('runs_presenceDesktop')
      : who.kind === 'picker'
        ? words.say('runs_presencePicker')
        : who.name;
  return t('runui_assistedBy', { who: name });
});
/** Its ask waits for the hub's answer: the button waits with it. */
const assistAsking = ref(false);

/** Assists the lane's running test, or stops: the input waiting on the image goes first. */
async function setAssist(on: boolean): Promise<void> {
  if (assistAsking.value) return;
  assistAsking.value = true;
  try {
    if (!on) await liveImage.value?.release();
    const answer = await hub.command({ type: 'assist', ref: runRef.value, lane: lane.value, on });
    if (!answer.ok) emit('said', answer, {});
  } finally {
    assistAsking.value = false;
  }
}

// ── A wait for a person ───────────────────────────────────────────────────────────────────────────────────────────

/** What the lane's running test waits for a person to do (`piwi.waitForPerson`); null while it waits for none. */
const personText = computed(() => props.worker.person?.text ?? null);
/** Done waits for the hub's answer: the button waits with it. */
const personAsking = ref(false);

/** Tells the waiting test the person did what it asks: it goes on. */
async function personDone(): Promise<void> {
  if (personAsking.value) return;
  personAsking.value = true;
  try {
    const answer = await hub.command({ type: 'person-done', ref: runRef.value, lane: lane.value });
    if (!answer.ok) emit('said', answer, {});
  } finally {
    personAsking.value = false;
  }
}

// ── Watch ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const interactButton = ref<{ $el: HTMLElement } | null>(null);
const assistButton = ref<{ $el: HTMLElement } | null>(null);

/** Watch is being turned off, the stop given back first. */
let leaving = false;

async function toggle(): Promise<void> {
  if (leaving || props.busy) return;
  const on = !watched.value;
  // Watch off watches the worker no more, at its stops either, and sends nothing to its page: the stop is given back
  // before the watch ends, which would give it back unsaid.
  if (!on) {
    hub.setWatchLive(runRef.value, props.worker.worker, false);
    if (interact.value || assisting.value) {
      leaving = true;
      if (interact.value) await interactOff();
      if (assisting.value) await setAssist(false);
      leaving = false;
    }
  }
  void hub.setLaneWatch(runRef.value, lane.value, on);
}

// A view that goes away while it assists gives the test back: no image of it takes input any more.
onBeforeUnmount(() => {
  if (assisting.value && !stop.value)
    void hub.command({ type: 'assist', ref: runRef.value, lane: lane.value, on: false });
});

/** The stop the image's input drove last (all but the pointer's moves). */
const playedAt = ref<string | null>(null);

/**
 * Interact goes off: the input waiting on the image goes first, then a stop the window drives, or reached with its
 * input while nobody else took it, is given back, unless Interact is on again by then.
 */
async function interactOff(): Promise<void> {
  const since = stop.value?.since ?? null;
  const drained = liveImage.value?.release() ?? Promise.resolve();
  interact.value = false;
  holding('releasing', true);
  try {
    await drained;
    const now = stop.value;
    if (!since || interact.value || now?.since !== since) return;
    if (!givesBack(driverOf(now, words.run), playedAt.value === since)) return;
    playedAt.value = null;
    await props.giveBack(since);
  } finally {
    holding('releasing', false);
  }
}

defineExpose({ interactOff, toggle });

// ── Open the trace so far ─────────────────────────────────────────────────────────────────────────────────────────

/** The watched lane's worker runs a test whose reporter says where its trace grows. */
const traceable = computed(() => watched.value && canOpenTrace(props.worker));
/** Its ask waits for the hub's answer: the button waits with it. */
const tracing = ref(false);

/**
 * The hub opens Playwright's trace viewer on the lane's running test, on the machine the run runs on; the window names
 * no file.
 */
async function openTrace(): Promise<void> {
  if (tracing.value || !traceable.value) return;
  tracing.value = true;
  const answer = await hub.command({ type: 'openTrace', ref: runRef.value, lane: lane.value });
  tracing.value = false;
  emit('said', answer, {});
}

// ── Inspect ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** The host's Inspect, null for a host that has none: the lane then offers none. */
const inspect = inject(RUN_VIEW_HOST, PLAIN_RUN_VIEW_HOST).inspect;

/** Inspect is open on the lane: the host's server reads its running test's pages. */
const inspecting = computed(() => hub.inspecting(runRef.value, lane.value));

/** Opens Inspect on the lane, or closes it. It closes with the lane's watch too (`useDesktopRunHub`). */
async function toggleInspect(): Promise<void> {
  const on = !inspecting.value;
  if (on && (!inspect || !traceable.value)) return;
  await hub.setInspect(runRef.value, lane.value, on ? inspect : null);
}

// Why the server refused to open Inspect, asked by a click, a view that showed or a stream that opened again: it shows
// under the test as the worker's other answers do.
watch(
  () => hub.inspectRefusalOf(runRef.value, lane.value),
  (refusal) => {
    if (refusal) emit('said', { ok: false, message: refusal.message }, {});
  },
);

/** Escape on the image: Interact, or Assist, goes off, and the keyboard to its toggle. */
async function leave(): Promise<void> {
  if (!stop.value && assisting.value) {
    void setAssist(false);
    await nextTick();
    assistButton.value?.$el?.focus();
    return;
  }
  void interactOff();
  await nextTick();
  interactButton.value?.$el?.focus();
}

/** What the image is: live while frames of the page as it is now come, and whether it takes the clicks and keys. */
const alt = computed(() => {
  if (!live.value) return words.say('runs_laneAltLast');
  return words.say(inputTarget.value ? 'runs_liveAltInput' : 'runs_liveAlt');
});

/** An image of the lane shows: a frame came in this watch. */
const framed = computed(() => !!liveImage.value?.viewport);

const note = computed((): { icon?: string; text: string } | null => {
  if (!watched.value) return refusedLane.value ? { icon: 'i-lucide-triangle-alert', text: refusedLane.value } : null;
  if (refusedNow.value) return { icon: 'i-lucide-triangle-alert', text: refusedNow.value };
  if (current.value) return null;
  if (stop.value) return { icon: 'i-lucide-clock', text: words.say('runs_imageLoading') };
  if (props.worker.state === 'between') return shown.value ? null : { text: t('runui_laneNextTest') };
  return shown.value ? null : { icon: 'i-lucide-clock', text: words.say('runs_liveStarting') };
});
</script>

<template>
  <DesktopRunPageCard
    v-if="watched || refusedLane"
    :watchers="watchers"
    :data-picking="picking || undefined"
    :data-watching="watched || undefined"
    data-shot="desktop-run-lane"
  >
    <template v-if="stop || traceable || inspecting || assistable || assisting" #tools>
      <UButton
        v-if="!stop && (assistable || assisting)"
        ref="assistButton"
        data-focus="page:assist"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-hand-helping"
        :aria-pressed="assisting"
        :aria-disabled="assistAsking || undefined"
        :class="assisting ? PRESSED_TOGGLE_CLASS : ''"
        :title="t('runui_laneAssistTitle')"
        @click="setAssist(!assisting)"
      >
        {{ t('runui_laneAssist') }}
      </UButton>
      <template v-if="stop">
        <UButton
          data-focus="page:watch"
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-eye"
          :aria-pressed="watched"
          :aria-disabled="busy || undefined"
          :class="watched ? PRESSED_TOGGLE_CLASS : ''"
          :title="words.say('runs_watchTitle')"
          @click="toggle"
        >
          {{ words.say('runs_watch') }}
        </UButton>
        <UButton
          v-if="canInteract"
          ref="interactButton"
          data-focus="page:interact"
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-hand"
          :aria-pressed="interact"
          :class="interact ? PRESSED_TOGGLE_CLASS : ''"
          :title="words.say('runs_interactTitle')"
          :aria-disabled="busy || undefined"
          @click="!busy && (interact ? interactOff() : (interact = true))"
        >
          {{ words.say('runs_interact') }}
        </UButton>
        <UButton
          v-if="pickable"
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-mouse-pointer-click"
          :aria-pressed="picking"
          :aria-disabled="busy || undefined"
          :class="picking ? PRESSED_TOGGLE_CLASS : ''"
          :title="t('runui_imagePickTitle')"
          @click="!busy && (picking = !picking)"
        >
          {{ words.say('runs_pickAt') }}
        </UButton>
      </template>
      <UButton
        v-if="traceable"
        data-focus="page:trace"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-file-archive"
        :aria-disabled="tracing || undefined"
        :title="words.say('runs_openTraceTitle')"
        @click="openTrace"
      >
        {{ words.say('runs_openTrace') }}
      </UButton>
      <UButton
        v-if="inspect && (traceable || inspecting)"
        data-focus="page:inspect"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-lucide-scan-search"
        :aria-pressed="inspecting"
        :class="inspecting ? PRESSED_TOGGLE_CLASS : ''"
        :title="inspect?.title"
        @click="toggleInspect"
      >
        {{ t('runui_laneInspect') }}
      </UButton>
    </template>
    <div
      v-if="pages.length > 1"
      role="group"
      :aria-label="t('runui_lanePages')"
      class="flex flex-wrap items-center gap-1 border-b border-default px-1.5 py-1"
      data-testid="desktop-lane-pages"
    >
      <UButton
        size="xs"
        color="neutral"
        variant="ghost"
        icon="i-lucide-locate"
        :aria-pressed="!pinned"
        :aria-disabled="pinning || undefined"
        :class="pinned ? '' : PRESSED_TOGGLE_CLASS"
        :title="t('runui_laneFollowTitle')"
        @click="pinTo(null)"
      >
        {{ t('runui_laneFollow') }}
      </UButton>
      <template v-for="page in pages" :key="page.page">
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          :icon="page.shown ? 'i-lucide-monitor-play' : 'i-lucide-app-window'"
          :aria-pressed="pinned === page.page"
          :aria-disabled="pinning || undefined"
          :class="pinned === page.page ? PRESSED_TOGGLE_CLASS : ''"
          :title="pageTitle(page)"
          :data-page="page.page"
          @click="pinTo(pinned === page.page ? null : page.page)"
        >
          <span class="max-w-48 truncate">{{ lanePageName(page) }}</span>
          <span v-if="lanePageSize(page)" class="text-dimmed tabular-nums">{{ lanePageSize(page) }}</span>
          <span v-if="page.shown" class="sr-only">{{ t('runui_laneShownPage') }}</span>
        </UButton>
        <UButton
          v-if="windowable"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-picture-in-picture-2"
          class="-ml-1"
          :title="t('runui_pageWindowOpenTitle')"
          :aria-label="t('runui_pageWindowOpenPage', { url: page.url })"
          :data-page-window="page.page"
          data-testid="desktop-lane-page-window"
          @click="openPageWindow(page.page)"
        />
      </template>
    </div>
    <DesktopRunLiveImage
      ref="liveImage"
      v-model:picking="picking"
      :alt="alt"
      :input="inputTarget"
      :dimmed="!live"
      :mark="live ? 'live' : stop ? null : 'running'"
      @pick="pickAt"
      @said="emit('said', $event, {})"
      @leave="leave"
      @played="playedAt = $event"
    />
    <div v-if="note && watched && !framed" class="grid aspect-[16/10] place-items-center bg-muted px-4 text-center">
      <p class="flex items-center gap-1.5 text-xs text-muted">
        <UIcon v-if="note.icon" :name="note.icon" class="size-3.5 shrink-0" aria-hidden="true" />
        {{ note.text }}
      </p>
    </div>
    <p
      v-else-if="note"
      class="flex items-center gap-1.5 px-2.5 py-1.5 text-xs text-muted"
      :class="framed ? 'border-t border-default' : ''"
    >
      <UIcon v-if="note.icon" :name="note.icon" class="size-3.5 shrink-0" aria-hidden="true" />
      {{ note.text }}
    </p>
    <div
      v-if="personText"
      class="flex items-center gap-2 border-t border-default px-2.5 py-1.5"
      role="status"
      data-testid="desktop-lane-person"
    >
      <UIcon name="i-lucide-user-round" class="size-4 shrink-0 text-highlighted" aria-hidden="true" />
      <p class="min-w-0 flex-1 text-sm text-highlighted">{{ t('runui_personWaits', { text: personText }) }}</p>
      <UButton
        size="xs"
        color="primary"
        :title="t('runui_personDoneTitle')"
        :aria-disabled="personAsking || undefined"
        data-testid="desktop-lane-person-done"
        @click="personDone"
      >
        {{ t('runui_personDone') }}
      </UButton>
    </div>
    <p
      v-if="assistantLine"
      class="flex items-center gap-1.5 border-t border-default px-2.5 py-1.5 text-xs text-muted"
      data-testid="desktop-lane-assistant"
    >
      <UIcon name="i-lucide-hand-helping" class="size-3.5 shrink-0" aria-hidden="true" />
      {{ assistantLine }}
    </p>
    <component :is="inspect.view" v-if="inspect && inspecting && watched" :session="session" :worker="worker" />
    <template v-if="$slots.foot" #foot>
      <slot name="foot" />
    </template>
  </DesktopRunPageCard>
</template>
