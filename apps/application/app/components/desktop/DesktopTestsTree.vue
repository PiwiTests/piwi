<script setup lang="ts">
/**
 * Desktop shell only: the tree of the Runs window's Tests panel (`DesktopTestsPanel`), drawn from its rows
 * (`desktopTestRows`). A click on a row with rows under it folds or unfolds it, and a double-click on a test runs it;
 * its actions (open in the editor, Run on change, Run) show as the pointer or the keyboard is on the row, and in its
 * context menu. The keyboard moves as in a tree: the arrows, Home, End, Page Up and Page Down move, Right and Left
 * unfold and fold, Space folds or unfolds, Enter runs, the context menu key and Shift+F10 open the menu. Only the rows in sight are
 * drawn, each `ROW_PX` high, and the row the keyboard is on.
 */
import { MAX_RUN_CASES } from '#shared/desktop-tests';
import type { TestSearchHighlights } from '#shared/test-search';
import type { ContextMenuItem } from '@nuxt/ui';
import { statusPalette } from '@piwitests/run-ui/status-palette';
import { isWatchedNode, type DesktopTestNode, type DesktopTestRow } from '~/utils/desktop-tests-tree';

const props = defineProps<{
  rows: DesktopTestRow[];
  watchedKeys: ReadonlySet<string>;
  /** The key of the node whose run is starting: no other run starts meanwhile. */
  starting: string | null;
  highlights: TestSearchHighlights;
}>();

const emit = defineEmits<{
  toggle: [node: DesktopTestNode, open: boolean];
  run: [node: DesktopTestNode];
  watch: [node: DesktopTestNode];
  open: [node: DesktopTestNode];
  /** Every node under it unfolded, or folded. */
  unfoldUnder: [node: DesktopTestNode];
  foldUnder: [node: DesktopTestNode];
}>();

const ROW_PX = 28;
const OVERSCAN = 12;
/** How far a row's guide sits from the one above it, in px. */
const INDENT_PX = 14;

const RESULT_WORDS = { passed: 'Passed here', failed: 'Failed here', skipped: 'Skipped here' } as const;
const TEAM_WORDS = { failed: 'Failed last on the team instance', flaky: 'Flaky on the team instance' } as const;

const scroller = useTemplateRef<HTMLElement>('scroller');
const list = useTemplateRef<HTMLElement>('list');
const scrollTop = ref(0);
const { height } = useElementSize(scroller);

/** The node the keyboard is on, by its key, which outlives the rows; once its row goes, the row now in its place. */
const activeKey = ref<string | null>(null);
const lastActive = ref(0);
const active = computed(() => {
  const at = props.rows.findIndex((row) => row.node.key === activeKey.value);
  return at >= 0 ? at : Math.min(lastActive.value, Math.max(0, props.rows.length - 1));
});
watch(active, (at) => {
  lastActive.value = at;
});

/** The node whose row holds the focus, until the focus goes to an element outside the tree. */
const focusedKey = ref<string | null>(null);

function onFocusOut(event: FocusEvent) {
  const next = event.relatedTarget as Node | null;
  if (next && !list.value?.contains(next)) focusedKey.value = null;
}

/** A focused row the rows leave hands the focus to the row the keyboard is on now. */
watch(
  () => props.rows,
  (rows) => {
    const key = focusedKey.value;
    if (key === null || rows.some((row) => row.node.key === key)) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    void moveTo(active.value);
  },
  { flush: 'post' },
);

const shown = computed(() => {
  const first = Math.max(0, Math.floor(scrollTop.value / ROW_PX) - OVERSCAN);
  const last = Math.min(props.rows.length, Math.ceil((scrollTop.value + height.value) / ROW_PX) + OVERSCAN);
  const indexes = Array.from({ length: Math.max(0, last - first) }, (_, i) => first + i);
  if (props.rows[active.value] && (active.value < first || active.value >= last)) indexes.push(active.value);
  return indexes.map((index) => ({ index, row: props.rows[index]! }));
});

const TOO_MANY = `More than ${MAX_RUN_CASES} cases at once: run a part of it`;

const isLeaf = (node: DesktopTestNode) => node.kind === 'test' || node.kind === 'project';
const tooMany = (node: DesktopTestNode) => node.cases.length > MAX_RUN_CASES;
const isWatched = (node: DesktopTestNode) => isWatchedNode(node, props.watchedKeys);

/** The search terms to mark in a row's label: a test's by title, a block's by describe, a spec's or folder's by file. */
function patternsOf(node: DesktopTestNode): readonly string[] {
  if (node.kind === 'test') return props.highlights.title;
  if (node.kind === 'describe') return props.highlights.describe;
  if (node.kind === 'file' || node.kind === 'folder') return props.highlights.file;
  return [];
}

/** What a screen reader says of a row: its label, then how it stands. */
function spokenOf(node: DesktopTestNode): string {
  const words = [node.kind === 'folder' ? `${node.label}/` : node.label];
  if (node.running) words.push('running now');
  if (node.result) words.push(RESULT_WORDS[node.result].toLowerCase());
  if (node.team) words.push(TEAM_WORDS[node.team].toLowerCase());
  if (isWatched(node)) words.push('runs on change');
  if (node.children.length && !isLeaf(node)) {
    if (node.failed) words.push(`${node.failed} failed`);
    words.push(`${node.tests} ${node.tests === 1 ? 'test' : 'tests'}`);
  }
  return words.join(', ');
}

function titleOf(node: DesktopTestNode): string {
  if (node.kind === 'folder') return `${node.label}/ · ${node.tests} ${node.tests === 1 ? 'test' : 'tests'}`;
  const place = node.file ? `${node.file}${node.line ? `:${node.line}` : ''}` : '';
  return node.kind === 'file' ? place : `${node.label} · ${place}`;
}

/** The row's element once drawn. */
const rowElement = (index: number) => list.value?.querySelector<HTMLElement>(`[data-row="${index}"]`) ?? null;

/** Puts the row in sight, scrolling the least. */
function reveal(index: number) {
  const box = scroller.value;
  if (!box) return;
  const top = index * ROW_PX;
  if (top < box.scrollTop) box.scrollTop = top;
  else if (top + ROW_PX > box.scrollTop + box.clientHeight) box.scrollTop = top + ROW_PX - box.clientHeight;
  scrollTop.value = box.scrollTop;
}

/** Moves the keyboard to the row, in sight and focused. */
async function moveTo(index: number) {
  const row = props.rows[Math.max(0, Math.min(props.rows.length - 1, index))];
  if (!row) return;
  activeKey.value = row.node.key;
  reveal(active.value);
  await nextTick();
  rowElement(active.value)?.focus({ preventScroll: true });
}

function toggle(row: DesktopTestRow) {
  if (row.node.children.length) emit('toggle', row.node, !row.open);
}

function onClick(row: DesktopTestRow) {
  activeKey.value = row.node.key;
  toggle(row);
}

function onDoubleClick(row: DesktopTestRow) {
  if (isLeaf(row.node)) emit('run', row.node);
}

/** A row's action puts the keyboard on its row. */
function onAction(index: number) {
  const row = props.rows[index];
  if (!row) return;
  activeKey.value = row.node.key;
  void nextTick(() => rowElement(index)?.focus({ preventScroll: true }));
}

function onKeydown(event: KeyboardEvent) {
  if ((event.target as HTMLElement).getAttribute('role') !== 'treeitem') return;
  const at = active.value;
  const row = props.rows[at];
  if (!row) return;
  const page = Math.max(1, Math.floor(height.value / ROW_PX) - 1);
  const moves: Record<string, () => void> = {
    ArrowDown: () => void moveTo(at + 1),
    ArrowUp: () => void moveTo(at - 1),
    Home: () => void moveTo(0),
    End: () => void moveTo(props.rows.length - 1),
    PageDown: () => void moveTo(at + page),
    PageUp: () => void moveTo(at - page),
    ArrowRight: () => {
      if (!row.node.children.length) return;
      if (row.open) void moveTo(at + 1);
      else emit('toggle', row.node, true);
    },
    ArrowLeft: () => {
      if (row.open) emit('toggle', row.node, false);
      else if (row.parent >= 0) void moveTo(row.parent);
    },
    ' ': () => toggle(row),
    Enter: () => {
      if (!tooMany(row.node)) emit('run', row.node);
    },
    ContextMenu: () => openMenu(at),
  };
  const move = moves[event.key === 'F10' && event.shiftKey ? 'ContextMenu' : event.key];
  if (!move || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  move();
}

/** Opens the row's context menu under its label, as a right-click there would. */
function openMenu(index: number) {
  const element = rowElement(index);
  if (!element) return;
  const box = element.getBoundingClientRect();
  element.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left + 32, clientY: box.bottom }),
  );
}

/** The node the context menu is for. */
const menuKey = ref<string | null>(null);
const menuRow = computed(() => props.rows.find((row) => row.node.key === menuKey.value) ?? null);

function onContextMenu(row: DesktopTestRow) {
  menuKey.value = row.node.key;
  activeKey.value = row.node.key;
}

const { copy } = useCopy();

const menuItems = computed<ContextMenuItem[][]>(() => {
  const row = menuRow.value;
  if (!row) return [];
  const { node } = row;
  const run: ContextMenuItem[] = [
    {
      label: 'Run',
      icon: 'i-lucide-play',
      kbds: ['enter'],
      disabled: tooMany(node) || props.starting !== null,
      onSelect: () => emit('run', node),
    },
    {
      label: 'Run on change',
      icon: 'i-lucide-repeat',
      type: 'checkbox',
      checked: isWatched(node),
      disabled: tooMany(node),
      onUpdateChecked: () => emit('watch', node),
    },
  ];
  const source: ContextMenuItem[] = [];
  if (node.file) {
    source.push({
      label: 'Open in the editor',
      icon: 'i-lucide-square-arrow-out-up-right',
      onSelect: () => emit('open', node),
    });
  }
  if (node.kind === 'test' || node.kind === 'describe') {
    source.push({
      label: 'Copy the title',
      icon: 'i-lucide-copy',
      onSelect: () => void copy(node.label, { toast: true }),
    });
  }
  if (node.file) {
    const place = node.line ? `${node.file}:${node.line}` : node.file;
    source.push({ label: 'Copy the path', icon: 'i-lucide-copy', onSelect: () => void copy(place, { toast: true }) });
  }
  const fold: ContextMenuItem[] = node.children.length
    ? [
        {
          label: 'Unfold everything under it',
          icon: 'i-lucide-chevrons-up-down',
          onSelect: () => emit('unfoldUnder', node),
        },
        {
          label: 'Fold everything under it',
          icon: 'i-lucide-chevrons-down-up',
          onSelect: () => emit('foldUnder', node),
        },
      ]
    : [];
  return [run, source, fold].filter((group) => group.length);
});

/** Back on the row the keyboard is on, the menu's own unless it went, once the menu closes. */
function onMenuOpen(open: boolean) {
  if (!open) void nextTick(() => rowElement(active.value)?.focus({ preventScroll: true }));
}
</script>

<template>
  <div
    ref="scroller"
    class="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2"
    @scroll="scrollTop = ($event.target as HTMLElement).scrollTop"
  >
    <UContextMenu :items="menuItems" @update:open="onMenuOpen">
      <ul
        ref="list"
        role="tree"
        aria-label="Tests"
        class="relative"
        :style="{ height: `${rows.length * ROW_PX}px` }"
        data-testid="runs-window-tests-tree"
        @keydown="onKeydown"
        @focusout="onFocusOut"
      >
        <li
          v-for="{ index, row } in shown"
          :key="row.node.key"
          role="treeitem"
          :data-row="index"
          :tabindex="index === active ? 0 : -1"
          :aria-expanded="row.node.children.length ? row.open : undefined"
          :aria-level="row.depth + 1"
          :aria-setsize="row.size"
          :aria-posinset="row.position"
          :aria-selected="index === active"
          :aria-label="spokenOf(row.node)"
          :title="titleOf(row.node)"
          class="group absolute inset-x-0 top-0 flex h-7 cursor-pointer select-none items-center gap-1.5 rounded-md pr-1 outline-none transition-colors hover:bg-elevated focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60"
          :class="index === active ? 'bg-elevated/60' : ''"
          :style="{ transform: `translateY(${index * ROW_PX}px)`, paddingLeft: `${4 + row.depth * INDENT_PX}px` }"
          data-testid="runs-window-test-row"
          @click="onClick(row)"
          @dblclick="onDoubleClick(row)"
          @focus="activeKey = focusedKey = row.node.key"
          @contextmenu="onContextMenu(row)"
        >
          <span
            v-for="level in row.depth"
            :key="level"
            aria-hidden="true"
            class="pointer-events-none absolute inset-y-0 border-l border-default"
            :style="{ left: `${4 + (level - 1) * INDENT_PX + 7}px` }"
          />
          <span class="flex size-4 shrink-0 items-center justify-center text-muted" aria-hidden="true">
            <UIcon
              v-if="row.node.children.length"
              name="i-lucide-chevron-right"
              class="size-3.5 transition-transform duration-150"
              :class="row.open ? 'rotate-90' : ''"
            />
          </span>
          <span class="flex size-3 shrink-0 items-center justify-center">
            <UIcon
              v-if="row.node.running"
              name="i-lucide-loader-circle"
              class="size-3 animate-spin"
              :class="statusPalette('running').text"
              role="img"
              aria-label="Running now"
            />
            <span
              v-else-if="row.node.result"
              class="size-2 rounded-full"
              :class="statusPalette(row.node.result).bg"
              role="img"
              :aria-label="RESULT_WORDS[row.node.result]"
              :title="RESULT_WORDS[row.node.result]"
            />
          </span>
          <span
            v-if="row.node.team"
            class="size-2 shrink-0 rounded-full ring-[1.5px] ring-inset"
            :class="statusPalette(row.node.team).ring"
            :title="TEAM_WORDS[row.node.team]"
            role="img"
            :aria-label="TEAM_WORDS[row.node.team]"
            data-testid="runs-window-test-team"
          />
          <span
            class="min-w-0 flex-1 truncate"
            :class="
              row.node.kind === 'folder'
                ? 'font-mono text-xs text-muted'
                : row.node.kind === 'file'
                  ? 'font-mono text-sm text-highlighted'
                  : row.node.kind === 'project'
                    ? 'text-xs text-muted'
                    : 'text-sm text-highlighted'
            "
          >
            <SearchHighlight :text="row.node.label" :patterns="patternsOf(row.node)" /><span
              v-if="row.node.kind === 'folder'"
              >/</span
            ><span v-if="row.node.tags.length" class="ml-1.5 text-xs text-muted">{{ row.node.tags.join(' ') }}</span>
          </span>
          <span
            class="flex shrink-0 items-center gap-1.5 text-xs text-muted tabular-nums group-hover:hidden group-focus-visible:hidden"
          >
            <UIcon
              v-if="isWatched(row.node)"
              name="i-lucide-repeat"
              class="size-3"
              role="img"
              aria-label="Runs on change"
            />
            <template v-if="row.node.children.length && !isLeaf(row.node)">
              <span v-if="row.node.failed" :class="statusPalette('failed').text">{{ row.node.failed }} failed</span>
              <span>{{ row.node.tests }}</span>
            </template>
            <DurationValue v-else-if="row.node.ms !== null" :ms="row.node.ms" fallback="" />
          </span>
          <span
            class="hidden shrink-0 items-center group-hover:flex group-focus-visible:flex [@media(hover:none)]:flex"
            @click.stop="onAction(index)"
            @dblclick.stop
          >
            <UButton
              v-if="row.node.file"
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-square-arrow-out-up-right"
              tabindex="-1"
              :aria-label="`Open ${row.node.label} in the editor`"
              title="Open in the editor"
              data-testid="runs-window-test-open"
              @click="emit('open', row.node)"
            />
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-repeat"
              tabindex="-1"
              :class="isWatched(row.node) ? PRESSED_TOGGLE_CLASS : ''"
              :disabled="tooMany(row.node)"
              :aria-pressed="isWatched(row.node)"
              :aria-label="`Run ${row.node.label} on change`"
              title="Run on change: run it again when a file it imports changes"
              data-testid="runs-window-test-watch"
              @click="emit('watch', row.node)"
            />
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-play"
              tabindex="-1"
              :loading="starting === row.node.key"
              :disabled="tooMany(row.node) || (starting !== null && starting !== row.node.key)"
              :aria-label="`Run ${row.node.label}`"
              :title="tooMany(row.node) ? TOO_MANY : 'Run'"
              data-testid="runs-window-test-run"
              @click="emit('run', row.node)"
            />
          </span>
        </li>
      </ul>
    </UContextMenu>
  </div>
</template>
