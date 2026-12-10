<script setup lang="ts">
/**
 * Two images of one screen shown in turn in the same place, every 500 ms, so what differs between them flickers (the
 * Blink view of Playwright's own report). Both are drawn at one scale from their top-left corner, in a frame as wide
 * and as tall as the larger of the two, so images of different sizes line up as a comparison of their pixels does.
 * **Pause** holds the image showing and **Resume** blinks again; a click on an image's name shows that one, paused.
 * With reduced motion it starts paused. A click on the image opens it larger (`open`, with its index); an image that
 * does not load says so through `error`.
 */
export interface BlinkImage {
  src: string;
  /** What the image is, on the button that shows it: `Expected`, `Failing`. */
  label: string;
  alt: string;
}

const props = defineProps<{
  images: readonly [BlinkImage, BlinkImage];
  /** The frame's height limit, in pixels. */
  maxHeight?: number;
}>();

const emit = defineEmits<{ open: [index: 0 | 1]; error: [index: 0 | 1] }>();

const BLINK_MS = 500;
const shown = ref<0 | 1>(0);
const motion = usePreferredReducedMotion();
const {
  isActive: blinking,
  pause,
  resume,
} = useIntervalFn(
  () => {
    shown.value = shown.value === 0 ? 1 : 0;
  },
  BLINK_MS,
  { immediate: motion.value !== 'reduce' },
);
watch(motion, (value) => {
  if (value === 'reduce') pause();
});

function show(index: 0 | 1): void {
  pause();
  shown.value = index;
}

/** Each image's natural size, once it has loaded. */
const sizes = ref<[{ width: number; height: number } | null, { width: number; height: number } | null]>([null, null]);
watch(
  () => [props.images[0].src, props.images[1].src],
  () => {
    sizes.value = [null, null];
  },
);
function measure(index: 0 | 1, event: Event): void {
  const image = event.target as HTMLImageElement;
  if (image.naturalWidth > 0 && image.naturalHeight > 0) {
    sizes.value[index] = { width: image.naturalWidth, height: image.naturalHeight };
  }
}

const limit = computed(() => props.maxHeight ?? 384);
/** The frame both images are drawn in, once both have loaded: the larger width by the larger height, scaled to fit. */
const frame = computed(() => {
  const [first, second] = sizes.value;
  if (!first || !second) return null;
  const width = Math.max(first.width, second.width);
  const height = Math.max(first.height, second.height);
  return {
    width,
    style: {
      aspectRatio: `${width} / ${height}`,
      width: `min(100%, ${width}px, ${(limit.value * width) / height}px)`,
    },
  };
});
function imageStyle(index: 0 | 1): Record<string, string> {
  const size = sizes.value[index];
  if (frame.value && size) return { width: `${(size.width / frame.value.width) * 100}%` };
  return { maxHeight: `${limit.value}px` };
}
</script>

<template>
  <div class="space-y-1" data-testid="image-blink">
    <button
      type="button"
      class="block w-full cursor-zoom-in overflow-hidden rounded-md border border-default bg-elevated/40"
      title="Open the image showing larger"
      aria-label="Open the image showing larger"
      @click="emit('open', shown)"
    >
      <span class="relative mx-auto" :class="frame ? 'block' : 'grid'" :style="frame?.style">
        <img
          v-for="(image, index) in images"
          :key="index"
          :src="image.src"
          :alt="image.alt"
          :aria-hidden="index !== shown"
          :class="[
            frame ? 'absolute top-0 left-0 max-w-none' : 'mx-auto [grid-area:1/1] object-contain',
            index === shown ? 'visible' : 'invisible',
          ]"
          :style="imageStyle(index as 0 | 1)"
          @load="measure(index as 0 | 1, $event)"
          @error="emit('error', index as 0 | 1)"
        />
      </span>
    </button>
    <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
      <UButton size="xs" color="neutral" variant="outline" @click="blinking ? pause() : resume()">
        {{ blinking ? 'Pause' : 'Resume' }}
      </UButton>
      <span>{{ blinking ? 'Blinking every half second' : 'Paused' }}</span>
      <div
        role="group"
        aria-label="Image shown"
        class="ml-auto inline-flex shrink-0 rounded-lg border border-default bg-elevated/40 p-0.5"
      >
        <button
          v-for="(image, index) in images"
          :key="index"
          type="button"
          class="rounded-md px-2 py-0.5 whitespace-nowrap transition-colors"
          :class="index === shown ? SEGMENTED_SELECTED_CLASS : 'hover:text-highlighted'"
          :aria-pressed="!blinking && index === shown"
          :title="`Show the ${image.label.toLowerCase()} image, paused`"
          @click="show(index as 0 | 1)"
        >
          {{ image.label }}
        </button>
      </div>
    </div>
  </div>
</template>
