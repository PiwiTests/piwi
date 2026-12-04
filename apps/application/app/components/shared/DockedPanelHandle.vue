<script setup lang="ts">
/**
 * The handle on the left edge of a panel docked at the page's right edge (its parent element): dragging it sets the
 * panel's width (left widens it), the arrow keys step it, a double-click puts it back to where it starts. Widths are in
 * rem, held between `min` and `max`.
 */
defineProps<{
  /** The width the panel shows. */
  width: number;
  min: number;
  max: number;
  /** The width a double-click puts back. */
  initial: number;
  /** What the handle resizes, for a screen reader: "Resize the assistant panel". */
  label: string;
}>();
const emit = defineEmits<{ 'update:width': [rem: number] }>();
</script>

<template>
  <ResizeHandle
    :size="width"
    :min="min"
    :max="max"
    :initial="initial"
    :label="label"
    axis="x"
    :grows="-1"
    measure="parent"
    class="absolute inset-y-0 -left-1 w-2"
    @update:size="emit('update:width', $event)"
  />
</template>
