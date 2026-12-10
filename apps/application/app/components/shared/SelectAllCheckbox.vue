<script setup lang="ts">
/**
 * The select-all box over a list of selectable rows: checked when every shown
 * row is selected, indeterminate when only some are. `noun` names the rows in
 * its accessible name ("Select all flaky tests").
 */
defineProps<{ checked: boolean; indeterminate: boolean; noun: string; disabled?: boolean }>();
const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <input
    type="checkbox"
    class="size-4 shrink-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 accent-primary focus-visible:ring-2 focus-visible:ring-primary rounded"
    :checked="checked"
    :indeterminate.prop="indeterminate"
    :disabled="disabled"
    :aria-label="checked ? `Deselect all ${noun}` : `Select all ${noun}`"
    @change="emit('toggle')"
  />
</template>
