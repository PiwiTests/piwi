<script setup lang="ts">
/**
 * One worker of a run as a tile, for every grid of workers: the Runs window's (`DesktopRunTile`) and the team
 * instance's **Watch all**. Its bar says the worker's name, where it stands when the host knows (`status`: its icon and
 * color), its test, or that it waits for the next one, and what the host adds (`marks`: a stop, a person, a cost), with
 * a second line under it (`detail`); under the bar, its page as the host draws it (the default slot), and what shows in
 * place of the page (`notice`) over it. The bar and the page are one button, which shows the worker large (`focus`);
 * the host's own buttons (`actions`) sit in the bar's end, outside it. With `fill`, the page takes the height the grid
 * gives the tile; otherwise it keeps a 16:10 box. The tile only shows the worker: its frames come from the host's
 * transport, the hub's or the instance's.
 */
import { CURRENT_ITEM_RING_CLASS } from '../utils/ui-classes';

defineProps<{
  /** The worker's name, as its host says it. */
  name: string;
  /** Its test's name; null between two tests. */
  test: string | null;
  /** The button's accessible name: what a click does, and what the tile shows in words. */
  label: string;
  /** The button's tooltip. */
  title?: string;
  /** Where the worker stands, as an icon in a color; none when the host does not say. */
  status?: { icon: string; color: string } | null;
  /** What shows over the page in place of it: why none shows, or that it has not come yet. */
  notice?: string | null;
  /** The worker is the one shown large. */
  focused?: boolean;
  /** The page fills the height the grid gives the tile. */
  fill?: boolean;
}>();
const emit = defineEmits<{ focus: [] }>();
defineSlots<{
  /** The worker's page, drawn by the host to fill the box. */
  default?: () => unknown;
  /** Marks after the test in the bar. */
  marks?: () => unknown;
  /** A line under the bar. */
  detail?: () => unknown;
  /** The host's buttons at the bar's end. */
  actions?: () => unknown;
}>();

const { t } = useRunUiWords();
</script>

<template>
  <article
    class="@container relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border border-default bg-default"
    :class="focused ? CURRENT_ITEM_RING_CLASS : ''"
  >
    <button
      type="button"
      class="group flex min-h-0 min-w-0 flex-1 flex-col text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
      :aria-label="label"
      :aria-pressed="focused"
      :title="title"
      @click="emit('focus')"
    >
      <span class="block min-w-0 border-b border-default px-2 py-1.5 group-hover:bg-elevated/50">
        <!-- In a tile narrower than 20rem, the test takes a line of its own under the name. -->
        <span class="flex min-w-0 flex-wrap items-center gap-x-2" :class="$slots.actions ? 'pr-7' : ''">
          <UIcon
            v-if="status"
            :name="status.icon"
            class="size-4 shrink-0"
            :style="{ color: status.color }"
            aria-hidden="true"
          />
          <span class="shrink-0 text-sm font-semibold text-highlighted">{{ name }}</span>
          <span
            class="order-last min-w-0 basis-full truncate text-xs text-muted @xs:order-none @xs:flex-1 @xs:basis-0"
            >{{ test ?? t('runui_tileIdle') }}</span
          >
          <slot name="marks" />
        </span>
        <slot name="detail" />
      </span>
      <!-- A grid of one cell, which the page drawn in it fills. -->
      <span class="relative grid min-h-0 w-full bg-muted" :class="fill ? 'flex-1' : 'aspect-[16/10]'">
        <slot />
        <span
          v-if="notice"
          class="absolute inset-0 grid place-items-center p-3 text-center text-xs text-muted wrap-anywhere"
        >
          {{ notice }}
        </span>
      </span>
    </button>
    <span v-if="$slots.actions" class="absolute top-1 right-1 flex">
      <slot name="actions" />
    </span>
  </article>
</template>
