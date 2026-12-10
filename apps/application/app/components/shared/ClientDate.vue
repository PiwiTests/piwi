<script setup lang="ts">
defineOptions({ inheritAttrs: false });

const props = defineProps<{
  date: string | Date | number | null | undefined;
  dateOnly?: boolean;
  /** Show how long ago ("3 hours ago"), the full date on hover. */
  relative?: boolean;
  /** The time a relative date is measured from, for a view that ticks; the current time by default. */
  now?: number;
}>();

const formatted = computed(() => prettyDateFormat(props.date, { dateOnly: props.dateOnly }));
const relativeText = computed(() => (props.date == null ? '' : formatRelativeTime(props.date, props.now)));
</script>

<!--
  Absolute timestamps render client-only: the server host and the visitor's
  browser rarely share a time zone, so an SSR'd prettyDateFormat string would
  differ from the hydrated one. Rendering only in the browser keeps every
  absolute date in the visitor's local time with no hydration mismatch.
-->
<template>
  <ClientOnly>
    <span v-if="relative" :title="formatted" v-bind="$attrs">{{ relativeText }}</span>
    <span v-else v-bind="$attrs">{{ formatted }}</span>
  </ClientOnly>
</template>
