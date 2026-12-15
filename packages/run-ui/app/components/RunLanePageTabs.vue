<script setup lang="ts">
/**
 * The open pages of a lane as a row over its image, the one the test shows marked: **Follow the test** shows the page
 * the test shows, and a click on a page shows it in its place (`pin`), a second click following the test again. Each
 * page may offer a window of its own at its real size (`windowable`, `window`). Shown with two pages or more: the
 * desktop app's lane view (`DesktopRunLaneView`) and the team instance's lane panel.
 */
import type { LanePage } from '@piwitests/core/run-view';
import { lanePageName, lanePageSize } from '@piwitests/run-model/pages';
import { PRESSED_TOGGLE_CLASS } from '../utils/ui-classes';

const props = defineProps<{
  pages: readonly LanePage[];
  /** The page shown in place of the one the test shows; null while the row follows the test. */
  pinned: string | null;
  /** A pin waits for its answer: the row waits with it. */
  busy?: boolean;
  /** Whether each page offers a window of its own. */
  windowable?: boolean;
}>();
const emit = defineEmits<{ pin: [page: string | null]; window: [page: string] }>();
const { t } = useRunUiWords();

/** A page's button's tooltip: its address, and what a click on it does. */
function pageTitle(page: LanePage): string {
  return t(props.pinned === page.page ? 'runui_laneUnpinTitle' : 'runui_lanePinTitle', { url: page.url });
}
</script>

<template>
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
      :aria-disabled="busy || undefined"
      :class="pinned ? '' : PRESSED_TOGGLE_CLASS"
      :title="t('runui_laneFollowTitle')"
      @click="!busy && emit('pin', null)"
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
        :aria-disabled="busy || undefined"
        :class="pinned === page.page ? PRESSED_TOGGLE_CLASS : ''"
        :title="pageTitle(page)"
        :data-page="page.page"
        @click="!busy && emit('pin', pinned === page.page ? null : page.page)"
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
        @click="emit('window', page.page)"
      />
    </template>
  </div>
</template>
