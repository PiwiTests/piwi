<script setup lang="ts">
/**
 * Desktop shell only: the one image element a live view of a worker's page draws into, in the Local runs tray, for a
 * stop's view (`DesktopRunStopPage`) and a lane's (`DesktopRunLaneView`). Each frame is decoded aside and shown once
 * whole, the latest alone waiting meanwhile, from an address of its bytes let go once another frame shows or the image
 * goes, and is kept nowhere else (`draw`). While the stop it shows takes the
 * window's input (`input`, while Interact is on), or the running test it assists does (Assist), the pointer, the wheel and the keys on it go to the page: Tab leaves
 * the image unless a click took the keyboard, and Escape turns Interact off (`leave`), but goes to the page while a pick
 * or a check runs there (`input.acting`) and Pick on the image does not wait. A Shift+click, or a click while
 * `picking`, names the point under the pointer instead (`pick`). The input and the points come from the run model the
 * tray shares with Piwi Picker's Runs window (`@piwitests/run-model/view-input`, `pagePoint`). `dimmed` shows an image
 * that is no longer the page as it is now, and `mark` says over it what it shows. It fills the width of its page card
 * (`DesktopRunPageCard`), and while it takes the input, says how under it; with `fit`, a Runs window's tile, which
 * takes no input, it shows the whole page inside the box it is given. What the input's answer says the page shows that
 * its frames never carry (`ViewOverlay`) is drawn over the image: the cursor and the tooltip where the pointer stopped,
 * a `<select>`'s list, whose option `choose` picks on the page, and the browser's context menu, whose entries play
 * there (`showOverlay`). Its slot draws over the image, at the image's size: a lane view's marks (`RunLaneMarks`).
 */
import type { ViewButton, ViewInput, ViewMenuAction, ViewOverlay } from '@piwitests/core/run-view';
import { ViewInputBatcher, keyOnView, pastedText, type ViewModifier } from '@piwitests/run-model/view-input';
import type { DesktopRunAnswer } from '../composables/useDesktopRunHub';
import { desktopImagePoint, type DesktopRunInputTarget } from '../utils/run-view';

const props = defineProps<{
  alt: string;
  /**
   * The stop the clicks and keys on the image go to, or the running test a person assists, while it takes them; null
   * while they go nowhere.
   */
  input: DesktopRunInputTarget | null;
  /** The image is the page as it last showed, not as it is now. */
  dimmed?: boolean;
  /** What the mark over the image says: `Live`, with its dot, or `Running…` (`running`); none when null. */
  mark?: 'live' | 'running' | null;
  /** The whole page shows inside the box the image is given, its height included: a tile, which takes no input. */
  fit?: boolean;
}>();

const emit = defineEmits<{
  /** What the input answered when the page did not take it, to show under the test. */
  said: [answer: DesktopRunAnswer];
  /** A point of the page to name the element at, in CSS pixels of its viewport. */
  pick: [point: { x: number; y: number }];
  /** Escape on the image: Interact goes off, and its toggle takes the keyboard. */
  leave: [];
  /** Input that drives the stop (all but the pointer's moves) reached the stop `since` names. */
  played: [since: string];
}>();

/** Picking a point: the next click on the image names it. */
const picking = defineModel<boolean>('picking', { default: false });

const hub = useDesktopRunHub();
const words = useRunUiWords();

/** The buttons that go to the page: the middle one stays the window's, as it opens what it clicks in a new tab. */
const BUTTONS: Record<number, ViewButton> = { 0: 'left', 2: 'right' };
const MAC = import.meta.client && /Mac|iPhone|iPad/.test(navigator.platform);

// ── The frames ────────────────────────────────────────────────────────────────────────────────────────────────────

const img = ref<HTMLImageElement | null>(null);
const viewport = ref<{ width: number; height: number } | null>(null);
/** A frame waiting while the one before decodes: the latest alone. */
let next: { frame: { width: number; height: number; data: Blob }; shown?: () => void } | null = null;
let decoding = false;
/** Goes up as the frames waiting are dropped: one decoding before is not shown. */
let generation = 0;
/** The address of the bytes of the frame the image shows; null while it shows none. */
let shownSrc: string | null = null;

function draw(frame: { width: number; height: number; data: Blob }, shown?: () => void): void {
  next = { frame, shown };
  if (!decoding) void drawFrames();
}

async function drawFrames(): Promise<void> {
  decoding = true;
  const at = generation;
  while (next && at === generation) {
    const { frame, shown } = next;
    next = null;
    const src = URL.createObjectURL(frame.data);
    // Decoded aside first: the image shows the frame before until this one is whole.
    const decoded = new Image();
    decoded.src = src;
    try {
      await decoded.decode();
    } catch {
      URL.revokeObjectURL(src);
      continue;
    }
    if (at !== generation) {
      URL.revokeObjectURL(src);
      break;
    }
    viewport.value = { width: frame.width, height: frame.height };
    await nextTick();
    if (!img.value) {
      URL.revokeObjectURL(src);
      continue;
    }
    img.value.src = src;
    letGo();
    shownSrc = src;
    shown?.();
  }
  decoding = false;
  if (next) void drawFrames();
}

/** The address of the frame shown goes: the image shows another, or none. */
function letGo(): void {
  if (shownSrc) URL.revokeObjectURL(shownSrc);
  shownSrc = null;
}

/** The frame waiting, and one decoding, are not shown: the image keeps the one it shows. */
function drop(): void {
  generation++;
  next = null;
}

function clear(): void {
  drop();
  viewport.value = null;
  img.value?.removeAttribute('src');
  letGo();
}

defineExpose({
  draw,
  drop,
  clear,
  focus: () => img.value?.focus({ preventScroll: true }),
  release,
  viewport,
});

// ── What the page shows that its frames do not carry ──────────────────────────────────────────────────────────────

type ListOverlay = Extract<ViewOverlay, { kind: 'list' }>;
type MenuOverlay = Extract<ViewOverlay, { kind: 'menu' }>;
const MENU_ACTIONS = [
  { action: 'back', key: 'runui_menuBack' },
  { action: 'forward', key: 'runui_menuForward' },
  { action: 'reload', key: 'runui_menuReload' },
  { action: 'select-all', key: 'runui_menuSelectAll' },
] as const satisfies readonly { action: ViewMenuAction; key: string }[];

/** The CSS cursor and the tooltip the page shows where the pointer stopped. */
const pointer = ref<{ cursor: string; title: string } | null>(null);
/** The list a `<select>` of the page opened, drawn in place of the browser's; the option the keys stand on. */
const list = ref<ListOverlay | null>(null);
const listActive = ref(-1);
/** The browser's context menu, drawn where the page opened it. */
const menu = ref<MenuOverlay | null>(null);
/** How many image pixels a CSS pixel of the page takes, as the list opened. */
const overlayScale = ref(1);
const listEl = ref<HTMLElement | null>(null);
const listIdBase = useId();
const menuEl = ref<HTMLElement | null>(null);
/** A press closed a list or a menu: its release goes nowhere either. */
let dismissing = false;

function showOverlay(overlay: ViewOverlay): void {
  if (overlay.kind === 'pointer') {
    pointer.value = { cursor: overlay.cursor, title: overlay.title };
    return;
  }
  closeOverlays();
  overlayScale.value = img.value && viewport.value ? img.value.clientWidth / viewport.value.width : 1;
  if (overlay.kind === 'list') {
    list.value = overlay;
    listActive.value = overlay.selected;
    void nextTick(() => {
      listEl.value?.focus({ preventScroll: true });
      listEl.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    });
  } else {
    menu.value = overlay;
    void nextTick(() => menuEl.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus());
  }
}

function closeOverlays(refocus = false): void {
  list.value = null;
  menu.value = null;
  if (refocus) img.value?.focus({ preventScroll: true });
}

/** Where a list or a menu opened at a point of the page stands over the image, turned to stay inside it. */
function placedAt(x: number, y: number, below: number): Record<string, string> {
  const size = viewport.value ?? { width: 1, height: 1 };
  const place: Record<string, string> = {};
  if (x > size.width * 0.7) place.right = `${100 - (x / size.width) * 100}%`;
  else place.left = `${(x / size.width) * 100}%`;
  if (below > size.height * 0.6) place.bottom = `${100 - (y / size.height) * 100}%`;
  else place.top = `${(below / size.height) * 100}%`;
  return place;
}

const listStyle = computed(() => {
  const shown = list.value;
  if (!shown || !viewport.value) return {};
  return {
    ...placedAt(shown.x, shown.y, shown.y + shown.height),
    minWidth: `${(shown.width / viewport.value.width) * 100}%`,
    fontSize: `${Math.max(10, shown.fontSize * overlayScale.value)}px`,
  };
});
const menuStyle = computed(() => (menu.value ? placedAt(menu.value.x, menu.value.y, menu.value.y) : {}));

/** The options of the list with their group's label before the first of each group. */
const listRows = computed(() =>
  (list.value?.options ?? []).map((option, index, options) => ({
    ...option,
    index,
    heading: option.group && option.group !== options[index - 1]?.group ? option.group : null,
  })),
);

function choose(index: number): void {
  const option = list.value?.options[index];
  if (!option || option.disabled) return;
  batcher?.key({ type: 'choose', index });
  closeOverlays(true);
}

function playMenu(action: ViewMenuAction): void {
  batcher?.key({ type: 'menu', action });
  closeOverlays(true);
}

/** The next option the keys can stand on from `from`, going `step`; `from` itself when none. */
function nextOption(from: number, step: number): number {
  const options = list.value?.options ?? [];
  for (let i = from + step; i >= 0 && i < options.length; i += step) if (!options[i]!.disabled) return i;
  return from;
}

function onListKey(event: KeyboardEvent): void {
  const options = list.value?.options ?? [];
  const moves: Record<string, () => number> = {
    ArrowDown: () => nextOption(listActive.value, 1),
    ArrowUp: () => nextOption(listActive.value, -1),
    Home: () => nextOption(-1, 1),
    End: () => nextOption(options.length, -1),
  };
  event.stopPropagation();
  if (moves[event.key]) {
    event.preventDefault();
    listActive.value = moves[event.key]!();
    void nextTick(() => listEl.value?.querySelector('[data-active]')?.scrollIntoView({ block: 'nearest' }));
  } else if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    choose(listActive.value);
  } else if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault();
    closeOverlays(true);
  }
}

function onMenuKey(event: KeyboardEvent): void {
  event.stopPropagation();
  if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault();
    closeOverlays(true);
    return;
  }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const buttons = [...(menuEl.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
  buttons[(at + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
}

/** Focus that leaves a list or a menu for something else of the window closes it. */
function onOverlayFocusOut(event: FocusEvent): void {
  const into = event.relatedTarget as Node | null;
  if (into && (event.currentTarget as HTMLElement).contains(into)) return;
  if (into !== img.value) closeOverlays();
}

// ── The input on the image ────────────────────────────────────────────────────────────────────────────────────────

const inputOn = computed(() => !props.fit && !!props.input && !!viewport.value);
/** Names the stop the input goes to now: a batcher of its own for each. */
const inputKey = computed(() => {
  const target = props.input;
  return target && viewport.value
    ? `${target.ref}|${target.worker}|${target.since ?? `test:${target.test}`}|${target.clickCounts ? 'counts' : ''}`
    : null;
});
let batcher: ViewInputBatcher | null = null;
/** A click into the image took the keyboard, Tab included, until Escape gives it back. */
let captured = false;

function stopInput(): void {
  batcher?.dispose();
  batcher = null;
  captured = false;
  closeOverlays();
  pointer.value = null;
}

/**
 * The image takes no more input, and what it played ends well (`ViewInputBatcher.finish`): resolves once what waited
 * went out, the image unmounted meanwhile included.
 */
function release(): Promise<void> {
  const ending = batcher;
  batcher = null;
  captured = false;
  return ending ? ending.finish() : Promise.resolve();
}

watch(
  inputKey,
  (key) => {
    stopInput();
    const target = props.input;
    if (!key || !target) return;
    const mine = new ViewInputBatcher({
      clickCounts: target.clickCounts,
      send: async (events: ViewInput[]) => {
        const { ref, worker, since } = target;
        const answer = await hub.command(
          since === null
            ? { type: 'input', ref, worker, since, test: target.test ?? '', events }
            : { type: 'input', ref, worker, since, events },
        );
        const drove = events.some((e) => e.type !== 'mouse' || e.action !== 'move');
        if (answer.ok && since !== null && drove) emit('played', since);
        if (!answer.ok && batcher === mine) emit('said', answer);
        if (answer.overlay && batcher === mine) showOverlay(answer.overlay);
        return answer.ok;
      },
    });
    batcher = mine;
  },
  { immediate: true },
);

function modifiersOf(event: MouseEvent): ViewModifier[] {
  const held: ViewModifier[] = [];
  if (event.ctrlKey) held.push('Control');
  if (event.altKey) held.push('Alt');
  if (event.metaKey) held.push('Meta');
  return held;
}

let pointed: { x: number; y: number } | null = null;
const at = (event: MouseEvent) =>
  img.value && viewport.value ? desktopImagePoint(img.value, event, viewport.value) : null;

function onPointerDown(event: PointerEvent): void {
  if (list.value || menu.value) {
    // A press beside an open list or menu closes it, and reaches the page no more than it would in the browser.
    event.preventDefault();
    closeOverlays();
    dismissing = true;
    return;
  }
  if ((event.shiftKey && props.input?.since !== null) || picking.value) {
    event.preventDefault();
    const point = at(event);
    if (point) emit('pick', point);
    return;
  }
  pointed = at(event);
  if (!batcher || !BUTTONS[event.button] || !pointed) return;
  img.value?.focus({ preventScroll: true });
  captured = true;
  img.value?.setPointerCapture?.(event.pointerId);
}

function onMouseDown(event: MouseEvent): void {
  if (!batcher) return;
  event.preventDefault();
  if (dismissing) return;
  const button = BUTTONS[event.button];
  const point = pointed ?? at(event);
  if (button && point) batcher.down(button, point.x, point.y, { count: event.detail, modifiers: modifiersOf(event) });
}

function onPointerMove(event: PointerEvent): void {
  pointed = at(event);
  if (batcher && pointed) batcher.move(pointed.x, pointed.y);
}

function onPointerUp(event: PointerEvent): void {
  pointed = at(event);
}

function onBlur(): void {
  captured = false;
}

function onMouseUp(event: MouseEvent): void {
  if (dismissing) {
    dismissing = false;
    return;
  }
  const button = BUTTONS[event.button];
  const point = pointed ?? at(event);
  if (batcher && button && point) batcher.up(button, point.x, point.y, { count: event.detail });
}

function onPointerCancel(event: PointerEvent): void {
  const point = at(event);
  if (batcher && point) batcher.cancel(point.x, point.y);
}

function onWheel(event: WheelEvent): void {
  const point = at(event);
  // The wheel scrolls the page once the image has the focus; until then it scrolls the tray.
  if (!batcher || !point || document.activeElement !== img.value) return;
  event.preventDefault();
  const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (viewport.value?.height ?? 600) : 1;
  batcher.wheel(point.x, point.y, event.deltaX * scale, event.deltaY * scale);
}

function onKeyDown(event: KeyboardEvent): void {
  if (!batcher) return;
  const decided = keyOnView(
    {
      key: event.key,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      altGraph: event.getModifierState?.('AltGraph') ?? false,
      isComposing: event.isComposing,
    },
    // An action runs in the test's window at the stop (a pick, a check): its Escape is the page's, unless Pick on the
    // image waits, which Escape stops.
    { mac: MAC, captured, acting: !!props.input?.acting && !picking.value },
  );
  if (decided === 'leave') {
    // The keyboard back to the tray; Pick on the image, waiting, stops too.
    event.preventDefault();
    event.stopPropagation();
    captured = false;
    picking.value = false;
    emit('leave');
    return;
  }
  if (decided === 'window' || decided === 'none') return;
  // A key sent to the page is the page's alone: the dashboard behind the tray never sees it (its shortcuts, the inbox's
  // keys).
  event.preventDefault();
  event.stopPropagation();
  batcher.key(decided.send);
}

function onPaste(event: ClipboardEvent): void {
  const text = event.clipboardData?.getData('text/plain') ?? '';
  if (!batcher || !text) return;
  event.preventDefault();
  event.stopPropagation();
  for (const typed of pastedText(text)) batcher.key(typed);
}

onBeforeUnmount(() => {
  drop();
  stopInput();
  letGo();
});
</script>

<template>
  <div v-show="viewport" :class="fit ? 'h-full' : ''">
    <div class="relative" :class="fit ? 'h-full' : ''">
      <img
        ref="img"
        :alt="alt"
        :tabindex="inputOn ? 0 : undefined"
        :data-stale="dimmed || undefined"
        :data-acting="input?.acting ? '' : undefined"
        draggable="false"
        class="block w-full bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary select-none transition-opacity"
        :class="[
          fit ? 'h-full object-contain' : '',
          dimmed ? 'opacity-50' : '',
          picking ? 'cursor-crosshair' : inputOn ? 'cursor-default' : '',
        ]"
        :style="inputOn && !picking && pointer ? { cursor: pointer.cursor } : undefined"
        :title="inputOn && pointer?.title ? pointer.title : undefined"
        @pointerdown="onPointerDown"
        @mousedown="onMouseDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @mouseup="onMouseUp"
        @pointercancel="onPointerCancel"
        @contextmenu="inputOn && $event.preventDefault()"
        @wheel="onWheel"
        @keydown="onKeyDown"
        @paste="onPaste"
        @blur="onBlur"
      />
      <slot />
      <ul
        v-if="inputOn && list"
        ref="listEl"
        role="listbox"
        tabindex="-1"
        :aria-label="words.t('runui_pageList')"
        :aria-activedescendant="listActive >= 0 ? `${listIdBase}-${listActive}` : undefined"
        data-testid="desktop-view-list"
        class="absolute z-10 max-h-[50%] overflow-auto rounded border border-default bg-default py-1 shadow-lg focus:outline-none"
        :style="listStyle"
        @keydown="onListKey"
        @focusout="onOverlayFocusOut"
      >
        <template v-for="row in listRows" :key="row.index">
          <li v-if="row.heading" role="presentation" class="px-2 pt-1 font-semibold text-muted">{{ row.heading }}</li>
          <li
            :id="`${listIdBase}-${row.index}`"
            role="option"
            :aria-selected="row.index === list.selected"
            :aria-disabled="row.disabled || undefined"
            :data-active="row.index === listActive || undefined"
            data-testid="desktop-view-option"
            class="cursor-default whitespace-pre px-2"
            :class="[
              row.group ? 'pl-4' : '',
              row.disabled ? 'text-dimmed' : 'text-highlighted',
              row.index === listActive && !row.disabled ? 'bg-primary text-inverted' : '',
            ]"
            @mouseenter="!row.disabled && (listActive = row.index)"
            @mousedown.prevent
            @click="choose(row.index)"
          >
            {{ row.label || '\u00a0' }}
          </li>
        </template>
      </ul>
      <div
        v-if="inputOn && menu"
        ref="menuEl"
        role="menu"
        :aria-label="words.t('runui_pageMenu')"
        data-testid="desktop-view-menu"
        class="absolute z-10 min-w-36 rounded border border-default bg-default py-1 text-sm shadow-lg"
        :style="menuStyle"
        @keydown="onMenuKey"
        @focusout="onOverlayFocusOut"
        @contextmenu.prevent
      >
        <button
          v-for="entry in MENU_ACTIONS"
          :key="entry.action"
          type="button"
          role="menuitem"
          :data-action="entry.action"
          :disabled="(entry.action === 'back' && !menu.back) || (entry.action === 'forward' && !menu.forward)"
          class="block w-full px-3 py-1 text-left text-highlighted hover:bg-elevated focus-visible:bg-elevated focus:outline-none disabled:text-dimmed disabled:hover:bg-transparent"
          @click="playMenu(entry.action)"
        >
          {{ words.t(entry.key) }}
        </button>
      </div>
      <span
        v-if="mark"
        aria-hidden="true"
        class="pointer-events-none absolute top-2 left-2 inline-flex items-center gap-1 rounded bg-default/90 px-1.5 py-0.5 text-xs text-highlighted"
      >
        <span v-if="mark === 'live'" class="size-1.5 rounded-full bg-error" />
        {{ words.say(mark === 'live' ? 'runs_liveBadge' : 'runs_laneRunning') }}
      </span>
    </div>
    <p v-if="inputOn" class="px-2.5 py-1.5 border-t border-default text-xs text-muted">
      {{ props.input?.since ? words.say('runs_liveHint') : words.t('runui_assistHint') }}
    </p>
  </div>
</template>
