<script setup lang="ts">
/**
 * Two images of one screen shown in turn in the same place, every 500 ms, so what differs between them flickers (the
 * Blink view of Playwright's own report). The image showing is named under it; **Pause** holds it, **Resume** blinks
 * again, **Show …** switches to the other by hand. With reduced motion it starts paused. A click on the image opens it
 * larger (`open`, with its index); an image that does not load says so through `error`.
 */
export interface BlinkImage {
  src: string;
  /** What the image is, under it while it shows: `Expected`, `Failing`. */
  label: string;
  alt: string;
}

const props = defineProps<{
  images: readonly [BlinkImage, BlinkImage];
  /** Classes of each image: its height limit. */
  imageClass?: string;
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

const other = computed(() => props.images[shown.value === 0 ? 1 : 0]);
function showOther(): void {
  pause();
  shown.value = shown.value === 0 ? 1 : 0;
}
</script>

<template>
  <div class="space-y-1" data-testid="image-blink">
    <button
      type="button"
      class="grid w-full cursor-zoom-in overflow-hidden rounded-md border border-default bg-elevated/40"
      :title="`Open the ${images[shown].label.toLowerCase()} image larger`"
      @click="emit('open', shown)"
    >
      <img
        v-for="(image, index) in images"
        :key="index"
        :src="image.src"
        :alt="image.alt"
        :aria-hidden="index !== shown"
        class="mx-auto [grid-area:1/1] object-contain"
        :class="[imageClass ?? 'max-h-96', index === shown ? 'visible' : 'invisible']"
        @error="emit('error', index as 0 | 1)"
      />
    </button>
    <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
      <span class="font-medium text-highlighted" data-testid="image-blink-shown">{{ images[shown].label }}</span>
      <span>{{ blinking ? `alternates with ${other.label.toLowerCase()} every half second` : 'paused' }}</span>
      <div class="ml-auto flex gap-1">
        <UButton size="xs" color="neutral" variant="outline" @click="showOther"
          >Show {{ other.label.toLowerCase() }}</UButton
        >
        <UButton size="xs" color="neutral" variant="outline" @click="blinking ? pause() : resume()">
          {{ blinking ? 'Pause' : 'Resume' }}
        </UButton>
      </div>
    </div>
  </div>
</template>
