<script setup lang="ts">
/**
 * The bar a list shows once rows are selected: how many, the bulk actions the
 * list passes in its default slot, and Clear.
 */
defineProps<{ count: number }>();
const emit = defineEmits<{ clear: [] }>();
</script>

<template>
  <div
    class="flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-2"
    data-testid="bulk-action-bar"
  >
    <span class="text-sm font-medium" aria-live="polite">{{ count }} selected</span>
    <div class="flex flex-wrap items-center gap-2 ml-auto">
      <slot />
      <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-x" @click="emit('clear')">Clear</UButton>
    </div>
  </div>
</template>
