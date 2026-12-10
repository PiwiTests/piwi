<script setup lang="ts">
/**
 * The line over a list whose rows can be selected: the select-all box when
 * the viewer can act on the rows, and how many rows show, out of how many
 * when a filter hides some ("2 / 5 flaky tests").
 */
defineProps<{
  /** Show the select-all box. */
  selectable: boolean;
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  /** The rows in the box's accessible name ("Select all flaky tests"). */
  noun: string;
  shown: number;
  total: number;
  /** The words after the count ("flaky tests", "quarantined"). */
  unit: string;
}>();
const emit = defineEmits<{ toggle: [] }>();
</script>

<template>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-default bg-elevated/40 px-3 py-1.5">
    <SelectAllCheckbox
      v-if="selectable"
      :checked="checked"
      :indeterminate="indeterminate"
      :disabled="disabled"
      :noun="noun"
      @toggle="emit('toggle')"
    />
    <span class="text-xs text-muted tabular-nums">
      {{ shown }}{{ shown !== total ? ` / ${total}` : '' }} {{ unit }}
    </span>
  </div>
</template>
