<script setup lang="ts">
/** Labelled facts of a trace, one per row (`Resolved to` · `<button disabled>Pay now</button>`). */
import type { FactRow } from '~/utils/trace-details';

defineProps<{ rows: readonly FactRow[] }>();
</script>

<template>
  <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
    <template v-for="row in rows" :key="row.label">
      <dt class="text-xs leading-5 text-muted">{{ row.label }}</dt>
      <dd class="break-words text-highlighted" :class="row.code ? 'font-mono text-xs leading-5' : ''">
        {{ row.value }}
      </dd>
    </template>
  </dl>
</template>
