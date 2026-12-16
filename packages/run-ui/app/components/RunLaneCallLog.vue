<script setup lang="ts">
/**
 * Playwright's log of the call a lane's test is in, as every lane view shows it: its lines in a box that follows the
 * last one as more come, from each call's start (`call`), until the reader scrolls up in it, and again once they
 * scroll back to its end.
 */
const props = defineProps<{
  lines: readonly string[];
  /** The call the lines are of: a new one follows the last line again. */
  call: string | null;
  /** A short box, for a view under a tile. */
  compact?: boolean;
}>();

const words = useRunUiWords();
const box = ref<HTMLElement | null>(null);
let follow = true;
function onScroll(): void {
  const shown = box.value;
  if (shown) follow = shown.scrollHeight - shown.scrollTop - shown.clientHeight < 8;
}
watch(
  () => [props.call, props.lines] as const,
  async ([call], [before]) => {
    if (call !== before) follow = true;
    await nextTick();
    if (follow && box.value) box.value.scrollTop = box.value.scrollHeight;
  },
);
onMounted(() => {
  if (box.value) box.value.scrollTop = box.value.scrollHeight;
});
</script>

<template>
  <pre
    v-if="lines.length"
    ref="box"
    role="region"
    tabindex="0"
    class="m-0 overflow-auto rounded-md border border-default bg-elevated px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words text-highlighted focus-visible:outline-2 focus-visible:outline-primary"
    :class="compact ? 'max-h-40' : 'max-h-48 sm:max-h-72 @3xl:max-h-[min(32rem,60svh)]'"
    :aria-label="words.t('runui_laneCallLogLabel')"
    data-testid="live-call-log"
    @scroll="onScroll"
    >{{ lines.join('\n') }}</pre>
</template>
