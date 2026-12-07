<script setup lang="ts">
/**
 * The SQLite database's size, the space in it that holds no data and how it gives that space back, on the Storage
 * settings page, with the button that compacts it (`POST /api/admin/database/compact`, a full `VACUUM`) once confirmed.
 */
import type { ApiResponse, DatabaseCompaction, DatabaseSpace } from '~~/types/api';

const props = defineProps<{ space: DatabaseSpace }>();
const emit = defineEmits<{ compacted: [result: DatabaseCompaction] }>();

const toast = useToast();

const AUTO_VACUUM_LABELS: Record<DatabaseSpace['autoVacuum'], string> = {
  none: 'Off',
  incremental: 'Incremental',
  full: 'Full',
};

const AUTO_VACUUM_NOTES: Record<DatabaseSpace['autoVacuum'], string> = {
  none: 'This database was created without auto-vacuum: later writes reuse its free space, but the file keeps its size until it is compacted. Compacting also turns auto-vacuum on.',
  incremental:
    'Cleanups give the free space back to the filesystem by themselves. Compacting also rewrites the file in order, which can make reads from disk faster on a database that has lived through many deletions.',
  full: 'Each commit gives the free space back to the filesystem.',
};

/** The share of the file that holds no data, in whole percents. */
const freeShare = computed(() =>
  props.space.fileBytes > 0 ? `${Math.round((props.space.freeBytes / props.space.fileBytes) * 100)} %` : '0 %',
);
const dataBytes = computed(() => Math.max(0, props.space.fileBytes - props.space.freeBytes));

const confirmOpen = ref(false);
const compacting = ref(false);

async function compact() {
  confirmOpen.value = false;
  compacting.value = true;
  try {
    const result = await $fetch<ApiResponse<typeof import('~~/server/api/admin/database/compact.post').default>>(
      '/api/admin/database/compact',
      { method: 'POST' },
    );
    toast.add({
      title: 'Database compacted',
      description: `Gave ${formatBytes(result.freedBytes)} back to the filesystem.`,
      color: 'success',
    });
    emit('compacted', result);
  } catch (error: unknown) {
    const message =
      error && typeof error === 'object' && 'data' in error ? (error.data as { message?: string })?.message : undefined;
    toast.add({ title: 'Compaction failed', description: message || 'An error occurred', color: 'error' });
  } finally {
    compacting.value = false;
  }
}
</script>

<template>
  <SectionCard icon="i-lucide-database" title="Database space" help="settings.database-space">
    <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
      <dt class="text-muted">File size</dt>
      <dd class="text-highlighted">{{ formatBytes(space.fileBytes) }}</dd>
      <dt class="text-muted">Free space</dt>
      <dd class="text-highlighted">{{ formatBytes(space.freeBytes) }} ({{ freeShare }} of the file)</dd>
      <dt class="text-muted">Auto-vacuum</dt>
      <dd class="text-highlighted">{{ AUTO_VACUUM_LABELS[space.autoVacuum] }}</dd>
    </dl>
    <p class="mt-3 text-xs text-muted">{{ AUTO_VACUUM_NOTES[space.autoVacuum] }}</p>
    <UButton
      icon="i-lucide-shrink"
      color="neutral"
      variant="outline"
      label="Compact the database"
      class="mt-3"
      :loading="compacting"
      data-tour="compact-database"
      @click="confirmOpen = true"
    />

    <ClientOnly>
      <UModal :open="confirmOpen" title="Compact the database" @update:open="confirmOpen = $event">
        <template #body>
          <div class="space-y-3 text-sm text-highlighted leading-relaxed" data-shot="compact-confirm">
            <p v-if="space.autoVacuum === 'incremental'">
              Piwi rewrites the database file in order, without its free space ({{ formatBytes(space.freeBytes) }}).
            </p>
            <p v-else>
              Piwi rewrites the database file without its free space ({{ formatBytes(space.freeBytes) }}) and turns
              incremental auto-vacuum on, so cleanups give the space back by themselves from then on.
            </p>
            <p>
              The server answers no request while it runs: from a few seconds to a few minutes on a large database. It
              needs free memory and free disk space about the size of the data that stays ({{
                formatBytes(dataBytes)
              }}).
            </p>
          </div>
        </template>
        <template #footer>
          <UButton color="neutral" variant="ghost" label="Cancel" @click="confirmOpen = false" />
          <UButton color="primary" label="Compact" icon="i-lucide-shrink" :loading="compacting" @click="compact" />
        </template>
      </UModal>
    </ClientOnly>
  </SectionCard>
</template>
