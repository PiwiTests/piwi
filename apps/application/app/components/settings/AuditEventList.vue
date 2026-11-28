<script setup lang="ts">
/**
 * The audit log, newest first, a page at a time: the whole log for an administrator, filtered by kind of event and
 * period, or one project's access history (`projectId`), for its admins, without the client's address. Export reads
 * every event the filters keep into a workbook.
 */
import {
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABELS,
  AUDIT_MAX_PAGE_SIZE,
  auditActorLabel,
  describeAuditEvent,
  type AuditCategory,
  type AuditEventEntry,
} from '#shared/audit-events';
import type { ApiResponse } from '~~/types/api';

const props = defineProps<{
  projectId?: number;
  /** Bumped by the page when it changed something the list shows, so the list reads it again. */
  version?: number;
}>();

type EventsAnswer = ApiResponse<typeof import('~~/server/api/audit-events.get').default>;
const endpoint = computed(() =>
  props.projectId === undefined ? '/api/audit-events' : `/api/projects/${props.projectId}/audit-events`,
);
const wholeLog = computed(() => props.projectId === undefined);

type Period = 'all' | '1' | '7' | '30';
const filters = useViewState(`audit-events-${props.projectId ?? 'all'}`, () => ({
  category: 'all' as AuditCategory | 'all',
  period: 'all' as Period,
}));
const categoryItems = [
  { label: 'Every event', value: 'all' },
  ...AUDIT_CATEGORIES.map((value) => ({ label: AUDIT_CATEGORY_LABELS[value], value })),
];
const periodItems = [
  { label: 'Any time', value: 'all' },
  { label: 'Last 24 hours', value: '1' },
  { label: 'Last 7 days', value: '7' },
  { label: 'Last 30 days', value: '30' },
];
const filtered = computed(() => filters.value.category !== 'all' || filters.value.period !== 'all');

function filterQuery(): Record<string, string> {
  const query: Record<string, string> = {};
  if (wholeLog.value && filters.value.category !== 'all') query.category = filters.value.category;
  if (filters.value.period !== 'all') {
    query.from = new Date(Date.now() - Number(filters.value.period) * 24 * 60 * 60 * 1000).toISOString();
  }
  return query;
}

const { items, nextCursor, loading, failed, load } = useCursorPages<AuditEventEntry>(
  (before) => $fetch<EventsAnswer>(endpoint.value, { query: { ...filterQuery(), ...(before ? { before } : {}) } }),
  'The audit log could not be read.',
);
const exporting = ref(false);

watch(
  [() => props.projectId, () => props.version, () => filters.value.category, () => filters.value.period],
  () => load(),
  { immediate: true },
);

const toast = useToast();
const { saveBlob } = useDesktopDownload();

async function exportXlsx() {
  exporting.value = true;
  try {
    const all: AuditEventEntry[] = [];
    const query = filterQuery();
    let before: number | null = null;
    do {
      const answer: EventsAnswer = await $fetch<EventsAnswer>(endpoint.value, {
        query: { ...query, limit: AUDIT_MAX_PAGE_SIZE, ...(before ? { before } : {}) },
      });
      all.push(...answer.items);
      before = answer.nextCursor;
    } while (before);
    const name = wholeLog.value ? 'piwi-audit-log' : `piwi-project-${props.projectId}-access-history`;
    await saveBlob(await auditEventsXlsx(all, wholeLog.value), `${name}.xlsx`);
  } catch (e) {
    toast.add({
      title: 'Export failed',
      description: errorMessage(e, 'The audit log could not be read.'),
      color: 'error',
    });
  } finally {
    exporting.value = false;
  }
}
</script>

<template>
  <div class="space-y-3" data-testid="audit-event-list">
    <div class="flex flex-wrap items-center gap-2">
      <USelect
        v-if="wholeLog"
        v-model="filters.category"
        :items="categoryItems"
        size="sm"
        aria-label="Filter the log by kind of event"
        class="w-52"
      />
      <USelect
        v-model="filters.period"
        :items="periodItems"
        size="sm"
        aria-label="Filter the log by period"
        class="w-40"
      />
      <UButton
        class="ms-auto"
        color="neutral"
        variant="outline"
        size="sm"
        icon="i-lucide-file-spreadsheet"
        label="Export"
        :loading="exporting"
        :disabled="loading || items.length === 0"
        @click="exportXlsx"
      />
    </div>
    <ErrorState v-if="failed" :text="failed">
      <template #action>
        <UButton size="sm" color="neutral" variant="outline" icon="i-lucide-refresh-cw" @click="load()">
          Retry
        </UButton>
      </template>
    </ErrorState>
    <LoadingState v-else-if="loading && items.length === 0" />
    <EmptyState
      v-else-if="items.length === 0"
      :text="filtered ? 'No event matches these filters.' : 'Nothing recorded yet.'"
      icon="i-lucide-scroll-text"
    />
    <ul v-else class="divide-y divide-default" :class="loading && 'opacity-60'" :aria-busy="loading">
      <li v-for="item in items" :key="item.id" class="py-2 space-y-0.5" data-testid="audit-event">
        <p class="text-sm text-highlighted break-words">{{ describeAuditEvent(item) }}</p>
        <p class="text-xs text-muted">
          <ClientDate :date="item.createdAt" />
          · {{ auditActorLabel(item) }}
          <template v-if="wholeLog && item.ip">
            · <span class="font-mono">{{ item.ip }}</span></template
          >
        </p>
      </li>
    </ul>
    <UButton
      v-if="nextCursor && !failed"
      color="neutral"
      variant="outline"
      size="sm"
      :loading="loading"
      label="Show older events"
      @click="load(true)"
    />
  </div>
</template>
