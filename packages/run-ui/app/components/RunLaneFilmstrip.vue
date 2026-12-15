<script setup lang="ts">
/**
 * A test's filmstrip, in every lane view: the desktop app's (`DesktopRunLaneLayers`) and the team instance's lane
 * panel. An image of the page after each call that ended, in the order of its calls, each a button that shows it
 * larger with its call's title (`chosen`, by its call's id), a second click or **Close** putting it away. The strip
 * scrolls to its latest image as one comes, unless one shows larger. The host keeps the images and their addresses.
 */
import { CURRENT_ITEM_RING_CLASS } from '../utils/ui-classes';

interface RunLaneShot {
  /** The call's id. */
  call: string;
  /** The call's title. */
  title: string;
  /** The address of the image's bytes. */
  url: string;
  width?: number;
  height?: number;
}

const props = defineProps<{ shots: readonly RunLaneShot[] }>();
/** The call whose image shows larger; null while none does. */
const chosen = defineModel<string | null>('chosen', { default: null });

const words = useRunUiWords();
const shown = computed(() => props.shots.find((shot) => shot.call === chosen.value) ?? null);
watch(
  () => props.shots,
  (shots) => {
    if (chosen.value && !shots.some((shot) => shot.call === chosen.value)) chosen.value = null;
  },
);

const list = useTemplateRef<HTMLElement>('list');
watch(
  () => props.shots.length,
  async () => {
    await nextTick();
    if (list.value && !chosen.value) list.value.scrollLeft = list.value.scrollWidth;
  },
);
</script>

<template>
  <div class="grid min-w-0 gap-2" data-testid="lane-film">
    <ol ref="list" class="m-0 flex list-none gap-2 overflow-x-auto p-1" :aria-label="words.say('runs_layerFilmstrip')">
      <li v-for="shot in shots" :key="shot.call" class="shrink-0">
        <button
          type="button"
          class="block overflow-hidden rounded border border-default bg-elevated focus-visible:outline-2 focus-visible:outline-primary"
          :class="shot === shown ? CURRENT_ITEM_RING_CLASS : ''"
          :aria-pressed="shot === shown"
          :aria-label="words.say('runs_filmstripAlt', { call: shot.title })"
          :title="shot.title"
          data-testid="lane-film-shot"
          @click="chosen = shot === shown ? null : shot.call"
        >
          <img :src="shot.url" alt="" :width="shot.width" :height="shot.height" class="block h-14 w-auto" />
        </button>
      </li>
    </ol>
    <template v-if="shown">
      <figure class="m-0 grid max-w-md gap-1" data-testid="lane-film-large">
        <img
          :src="shown.url"
          :alt="words.say('runs_filmstripAlt', { call: shown.title })"
          class="block h-auto w-full rounded-md border border-default"
        />
        <figcaption class="font-mono text-xs break-words text-muted">{{ shown.title }}</figcaption>
      </figure>
      <div>
        <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-x" @click="chosen = null">
          {{ words.say('runs_filmstripClose') }}
        </UButton>
      </div>
    </template>
  </div>
</template>
