<script setup lang="ts">
/**
 * Color/label key for a chart. Rendered by `ChartCard` from its `legend` prop,
 * so it sits in the card header rather than under the plot.
 */
defineProps<{
  items: readonly { color: string; label: string }[];
  /** Tighter spacing, for a legend under a small chart. */
  dense?: boolean;
}>();
</script>

<template>
  <div
    class="flex items-center flex-wrap gap-y-1 text-xs text-gray-500 dark:text-gray-400"
    :class="dense ? 'gap-x-2.5' : 'gap-x-4'"
  >
    <span v-for="item in items" :key="item.label" class="flex items-center gap-1">
      <span class="rounded-full inline-block w-2.5 h-2.5" :style="{ backgroundColor: item.color }" />
      {{ item.label }}
    </span>
  </div>
</template>
