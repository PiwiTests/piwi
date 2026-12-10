<script setup lang="ts">
/**
 * The images a screenshot assertion attached, compared: its **Diff** image, the expected and actual images **Side by
 * side**, one over the other behind a **Slider** (expected on the left of it, actual on the right), or shown in turn in
 * one place (**Blink**). A click on an image opens it larger (`open`, with the image's role).
 */
import type { ImageComparison } from '~/utils/trace-attachments';

const props = defineProps<{
  comparison: ImageComparison;
  /** The URL each image loads from. */
  urls: { expected: string; actual: string; diff: string | null };
}>();

const emit = defineEmits<{ open: [image: 'expected' | 'actual' | 'diff'] }>();

type Mode = 'diff' | 'side' | 'slider' | 'blink';
const MODE_LABELS: Record<Mode, string> = { diff: 'Diff', side: 'Side by side', slider: 'Slider', blink: 'Blink' };
const modes = computed<Mode[]>(() =>
  props.urls.diff ? ['diff', 'side', 'slider', 'blink'] : ['side', 'slider', 'blink'],
);
const BLINK_PARTS = ['expected', 'actual'] as const;
const blinkImages = computed(
  () =>
    [
      { src: props.urls.expected, label: 'Expected', alt: `${props.comparison.name}: expected` },
      { src: props.urls.actual, label: 'Actual', alt: `${props.comparison.name}: actual` },
    ] as const,
);
const mode = ref<Mode>(props.urls.diff ? 'diff' : 'side');
/** Where the slider sits, in percent of the width from the left: the expected image shows left of it. */
const position = ref(50);
/** The images that did not load: each says so in its place. */
const broken = ref<Partial<Record<'expected' | 'actual' | 'diff', boolean>>>({});
const PART_WORDS = { expected: 'expected image', actual: 'actual image', diff: 'diff' } as const;
const brokenText = computed(() => {
  const parts = (['expected', 'actual', 'diff'] as const).filter((part) => broken.value[part]);
  return parts.length ? `The ${parts.map((part) => PART_WORDS[part]).join(' and the ')} could not be loaded.` : null;
});
</script>

<template>
  <div class="space-y-2" data-testid="trace-image-comparison">
    <div class="flex flex-wrap items-center gap-2">
      <p class="min-w-0 truncate text-sm text-highlighted">{{ comparison.name }}</p>
      <div
        role="group"
        :aria-label="`Compare ${comparison.name}`"
        class="ml-auto inline-flex shrink-0 rounded-lg border border-default bg-elevated/40 p-0.5"
      >
        <button
          v-for="option in modes"
          :key="option"
          type="button"
          class="rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors"
          :class="mode === option ? SEGMENTED_SELECTED_CLASS : 'text-muted hover:text-highlighted'"
          :aria-pressed="mode === option"
          @click="mode = option"
        >
          {{ MODE_LABELS[option] }}
        </button>
      </div>
    </div>

    <button
      v-if="mode === 'diff' && urls.diff"
      type="button"
      class="block w-full cursor-zoom-in overflow-hidden rounded-md border border-default bg-elevated/40"
      title="Open the diff larger"
      @click="emit('open', 'diff')"
    >
      <img
        :src="urls.diff"
        :alt="`${comparison.name}: where the actual image differs`"
        class="mx-auto max-h-96"
        @error="broken.diff = true"
      />
    </button>

    <div v-else-if="mode === 'side'" class="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <figure v-for="part in ['expected', 'actual'] as const" :key="part" class="min-w-0 space-y-1">
        <button
          type="button"
          class="block w-full cursor-zoom-in overflow-hidden rounded-md border border-default bg-elevated/40"
          :title="`Open the ${part} image larger`"
          @click="emit('open', part)"
        >
          <img
            :src="urls[part]"
            :alt="`${comparison.name}: ${part}`"
            class="mx-auto max-h-96"
            @error="broken[part] = true"
          />
        </button>
        <figcaption class="text-xs text-muted">{{ part === 'expected' ? 'Expected' : 'Actual' }}</figcaption>
      </figure>
    </div>

    <ImageBlink
      v-else-if="mode === 'blink'"
      :images="blinkImages"
      @open="(index) => emit('open', BLINK_PARTS[index])"
      @error="(index) => (broken[BLINK_PARTS[index]] = true)"
    />

    <div v-else class="space-y-1">
      <div class="relative mx-auto w-fit max-w-full overflow-hidden rounded-md border border-default bg-elevated/40">
        <img
          :src="urls.actual"
          :alt="`${comparison.name}: actual`"
          class="block max-h-96 max-w-full"
          @error="broken.actual = true"
        />
        <img
          :src="urls.expected"
          :alt="`${comparison.name}: expected`"
          class="absolute inset-0 block size-full object-contain object-left-top"
          :style="{ clipPath: `inset(0 ${100 - position}% 0 0)` }"
          @error="broken.expected = true"
        />
        <div
          class="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-inverted/70"
          :style="{ left: `${position}%` }"
        />
      </div>
      <div class="flex items-center gap-2 text-xs text-muted">
        <span>Expected</span>
        <input
          v-model.number="position"
          type="range"
          min="0"
          max="100"
          class="min-w-0 flex-1 accent-current"
          aria-label="Expected image shown to the left of the slider, actual image to its right"
        />
        <span>Actual</span>
      </div>
    </div>
    <p v-if="brokenText" class="text-xs text-muted">{{ brokenText }}</p>
  </div>
</template>
