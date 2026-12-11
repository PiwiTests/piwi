<script setup lang="ts">
import type { MarkerInfo } from '~~/types/api';
import { getMarkerCategory } from '#shared/marker-categories';

/**
 * Body of the markers panel: the project's timeline markers as a vertical
 * list, newest first, and the add / edit form, shown in place of the list.
 * When the project has both manual and automatic markers, a filter narrows
 * the list to one source.
 */
const props = defineProps<{
  projectId: number;
  markers: MarkerInfo[];
  /** When set, open these markers (the markers of a chart line that was clicked). */
  focusMarkerIds?: number[] | null;
}>();

const emit = defineEmits<{ changed: []; 'clear-focus': [] }>();

const toast = useToast();
// Adding, editing and removing markers needs `marker:write` on the project.
const { can } = useAuth();
const canEdit = computed(() => can('marker:write', props.projectId));

const SOURCE_FILTERS = [
  { label: 'All markers', value: 'all' },
  { label: 'Manual only', value: 'manual' },
  { label: 'Automatic only', value: 'auto' },
] as const;
type SourceFilter = (typeof SOURCE_FILTERS)[number]['value'];

const sourceFilter = ref<SourceFilter>('all');
const hasBothSources = computed(
  () => props.markers.some((m) => m.source === 'auto') && props.markers.some((m) => m.source !== 'auto'),
);

const rows = computed(() =>
  props.markers
    .filter((m) => {
      if (!hasBothSources.value || sourceFilter.value === 'all') return true;
      return sourceFilter.value === 'auto' ? m.source === 'auto' : m.source !== 'auto';
    })
    .sort((a, b) => +new Date(b.occurredAt) - +new Date(a.occurredAt)),
);

// The panel shows either the list or the form; `editing` null in the form means "add".
const view = ref<'list' | 'form'>('list');
const editing = ref<MarkerInfo | null>(null);
// The markers last opened or saved, outlined in the list so they are easy to find again.
const highlightIds = ref<number[]>([]);

function openAdd() {
  editing.value = null;
  view.value = 'form';
}

function openEdit(marker: MarkerInfo) {
  editing.value = marker;
  highlightIds.value = [marker.id];
  view.value = 'form';
}

async function backToList() {
  view.value = 'list';
  editing.value = null;
  await nextTick();
  const first = rows.value.find((m) => highlightIds.value.includes(m.id));
  if (first) document.getElementById(`marker-${first.id}`)?.scrollIntoView({ block: 'nearest' });
}

// A saved marker is always listed: saving shows every source.
function onSaved(id: number) {
  sourceFilter.value = 'all';
  highlightIds.value = [id];
  emit('changed');
  backToList();
}

// A click on a chart line opens its markers: one marker in the form for an
// editor, otherwise outlined in the list, the filter showing every source.
watch(
  () => props.focusMarkerIds,
  (ids) => {
    if (!ids?.length) return;
    const targets = props.markers.filter((m) => ids.includes(m.id));
    if (targets.length === 1 && canEdit.value) openEdit(targets[0]!);
    else if (targets.length > 0) {
      sourceFilter.value = 'all';
      highlightIds.value = targets.map((m) => m.id);
      backToList();
    }
    emit('clear-focus');
  },
  { immediate: true },
);

const isDeleteOpen = ref(false);
const toDelete = ref<MarkerInfo | null>(null);

function confirmDelete(marker: MarkerInfo) {
  toDelete.value = marker;
  isDeleteOpen.value = true;
}

async function handleDelete() {
  const marker = toDelete.value;
  isDeleteOpen.value = false;
  toDelete.value = null;
  if (!marker) return;
  try {
    await $fetch(`/api/markers/${marker.id}`, { method: 'DELETE' });
    toast.add({ title: 'Marker deleted', color: 'success' });
    emit('changed');
    if (editing.value?.id === marker.id) backToList();
  } catch (error: unknown) {
    toast.add({ title: 'Failed to delete marker', description: errorMessage(error), color: 'error' });
  }
}
</script>

<template>
  <div data-shot="markers-panel" data-tour="project-timeline">
    <div v-if="view === 'form'" class="space-y-4">
      <div class="flex items-center gap-2">
        <UButton
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="ghost"
          size="sm"
          aria-label="Back to the markers"
          @click="backToList"
        />
        <h3 class="font-semibold text-highlighted">{{ editing ? 'Edit marker' : 'Add marker' }}</h3>
      </div>
      <MarkerForm
        :key="editing?.id ?? 'new'"
        :project-id="projectId"
        :marker="editing"
        @saved="onSaved"
        @cancel="backToList"
        @delete="confirmDelete"
      />
    </div>

    <div v-else class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <p class="flex items-center gap-1.5 text-sm text-muted">
          {{ rows.length }} {{ rows.length === 1 ? 'marker' : 'markers' }}, newest first
          <HelpHint topic="project.timeline" />
        </p>
        <div class="flex items-center gap-2">
          <USelect
            v-if="hasBothSources"
            v-model="sourceFilter"
            :items="[...SOURCE_FILTERS]"
            size="sm"
            class="w-40"
            aria-label="Markers shown"
            data-testid="marker-source-filter"
          />
          <UButton v-if="canEdit" label="Add marker" icon="i-lucide-plus" size="sm" @click="openAdd" />
        </div>
      </div>

      <EmptyState
        v-if="markers.length === 0"
        icon="i-lucide-milestone"
        text="No markers yet. Add a deploy, config change, or incident to see it on the charts."
      />

      <ol v-else data-testid="marker-list">
        <li
          v-for="(m, index) in rows"
          :id="`marker-${m.id}`"
          :key="m.id"
          class="flex gap-3 scroll-mt-4"
          :data-testid="`marker-item-${m.id}`"
          :data-highlighted="highlightIds.includes(m.id) || undefined"
        >
          <!-- Category icon on a vertical line joining the markers. -->
          <div class="flex flex-col items-center">
            <span
              class="flex size-8 shrink-0 items-center justify-center rounded-full ring"
              :class="MARKER_TONE_CLASSES[getMarkerCategory(m.category).color].soft"
            >
              <UIcon :name="getMarkerCategory(m.category).icon" class="size-4" />
            </span>
            <span v-if="index < rows.length - 1" class="w-px flex-1 bg-accented my-1" />
          </div>

          <div
            class="min-w-0 flex-1 rounded-lg border p-3 mb-3 transition-colors"
            :class="highlightIds.includes(m.id) ? 'border-primary bg-primary/5' : 'border-default'"
          >
            <div class="flex items-start gap-2">
              <div class="min-w-0 flex-1">
                <div class="font-medium text-highlighted break-words">{{ m.label }}</div>
                <div class="mt-0.5 text-xs text-muted">
                  <ClientDate :date="m.occurredAt" />
                  <ClientOnly> · <ClientDate :date="m.occurredAt" relative /></ClientOnly>
                </div>
              </div>
              <div v-if="canEdit" class="flex shrink-0 -me-1 -mt-1">
                <UButton
                  icon="i-lucide-pencil"
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  :aria-label="`Edit ${m.label}`"
                  @click="openEdit(m)"
                />
                <UButton
                  icon="i-lucide-trash-2"
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  :aria-label="`Delete ${m.label}`"
                  @click="confirmDelete(m)"
                />
              </div>
            </div>

            <div class="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <MarkerBadge :marker="m" category-only size="sm" />
              <EnvironmentBadge v-if="m.environment" :name="m.environmentName ?? m.environment" />
              <span v-else class="text-muted">All environments</span>
              <span v-if="m.commit" class="font-mono text-muted" :title="m.commit">{{ m.commit.slice(0, 7) }}</span>
              <NuxtLink v-if="m.runId" :to="`/test-runs/${m.runId}`" class="text-primary hover:underline">
                Run #{{ m.runId }}
              </NuxtLink>
            </div>

            <p v-if="m.description" class="mt-2 text-sm text-muted whitespace-pre-line break-words">
              {{ m.description }}
            </p>
          </div>
        </li>
      </ol>
    </div>

    <ClientOnly>
      <UModal :open="isDeleteOpen" title="Delete marker" @update:open="isDeleteOpen = $event">
        <template #body>
          <p>
            Delete marker
            <MarkerBadge v-if="toDelete" :marker="toDelete" class="inline-flex align-middle" />? This can't be undone.
          </p>
        </template>
        <template #footer>
          <UButton color="neutral" variant="ghost" label="Cancel" @click="isDeleteOpen = false" />
          <UButton color="error" label="Delete" icon="i-lucide-trash-2" @click="handleDelete" />
        </template>
      </UModal>
    </ClientOnly>
  </div>
</template>
