<script setup lang="ts">
/**
 * The trace view of a trace file on this machine: the file is read in this browser, nothing is uploaded, and the view
 * is the one an execution's stored trace opens in. **Import into a project** hands the file to a project's import page
 * to keep it.
 */
import type { FailureTimeline } from '#shared/failure-timeline';
import type { ProjectWithStats, TraceModel } from '~~/types/api';
import { openZipBlob } from '~/utils/trace-zip';
import { openTraceArchive } from '~~/server/utils/trace-archive';
import { archiveCase, archiveTimeline, archiveTraceSource, type ArchiveTraceSource } from '~/utils/local-trace-source';
import { handOverImport } from '~/utils/import-handover';

interface OpenedTrace {
  file: File;
  name: string;
  source: ArchiveTraceSource;
  model: TraceModel;
  timeline: FailureTimeline | null;
  failed: boolean;
  specFile: string | null;
}

const toast = useToast();
const router = useRouter();
const route = useRoute();
const opened = shallowRef<OpenedTrace | null>(null);
const opening = ref(false);
const failure = ref<string | null>(null);
/** Each file opened gets a view of its own, which reads its selection from scratch: a file dropped anywhere opens. */
const openedCount = ref(0);

async function open(file: File): Promise<void> {
  opening.value = true;
  failure.value = null;
  try {
    const archive = await openTraceArchive(await openZipBlob(file));
    const model = archive.model();
    if (!model) throw new Error('This file holds no Playwright trace: a trace is the `trace.zip` a test run writes.');
    const testCase = archiveCase(archive);
    // The address and the kept lists name the trace shown: another file opens on its own.
    await router.replace({ query: {} });
    clearViewState(route.path);
    opened.value?.source.close();
    opened.value = {
      file,
      name: file.name,
      source: archiveTraceSource(archive),
      model,
      timeline: archiveTimeline(archive),
      failed: testCase ? testCase.status !== 'passed' : model.actions.some((a) => a.error),
      specFile: testCase?.filePath ?? null,
    };
    openedCount.value += 1;
  } catch (error) {
    failure.value =
      error instanceof Error && error.message.startsWith('This file')
        ? error.message
        : 'This file could not be read as a Playwright trace. A trace is the `trace.zip` a test run writes.';
    // With a trace open, the trace stays and the failure is said over it.
    if (opened.value) toast.add({ title: `${file.name} was not opened`, description: failure.value, color: 'error' });
  } finally {
    opening.value = false;
  }
}
onBeforeUnmount(() => opened.value?.source.close());
useSeoMeta({ title: () => (opened.value ? `Trace · ${opened.value.name}` : 'Open a trace file') });
useViewScroll(() => dashboardPanelBody('local-trace'));

const fileInput = ref<HTMLInputElement | null>(null);
const dragging = ref(false);
function onPicked(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) void open(file);
  // Reset so picking the same file again opens it again.
  input.value = '';
}
function onDrop(event: DragEvent): void {
  dragging.value = false;
  const file = event.dataTransfer?.files?.[0];
  if (file) void open(file);
}

const { data: projects } = useFetch('/api/projects', {
  key: 'projects',
  lazy: true,
  server: false,
  default: () => [] as ProjectWithStats[],
  transform: (r: { items: ProjectWithStats[] }) => r.items,
  dedupe: 'defer',
});
const importItems = computed(() =>
  (projects.value ?? []).map((project) => ({
    label: project.label || project.name,
    onSelect: () => {
      if (!opened.value) return;
      handOverImport(opened.value.file, project.id);
      void navigateTo(`/projects/${project.id}/import`);
    },
  })),
);
</script>

<template>
  <UDashboardPanel
    id="local-trace"
    @dragover.prevent="dragging = true"
    @dragleave.prevent="dragging = false"
    @drop.prevent="onDrop"
  >
    <template #header>
      <UDashboardNavbar data-tour="local-trace-heading">
        <template #leading>
          <UDashboardSidebarCollapse />
          <BreadcrumbNav
            :items="[
              { label: 'Home', icon: 'i-lucide-house', to: '/' },
              { label: opened ? opened.name : 'Open a trace file' },
            ]"
          />
        </template>
        <template #right>
          <div class="flex shrink-0 items-center gap-1">
            <HelpHint topic="trace.localFile" />
            <template v-if="opened">
              <UButton
                size="xs"
                color="neutral"
                variant="outline"
                label="Open another"
                data-testid="local-trace-open-another"
                @click="fileInput?.click()"
              />
              <UDropdownMenu :items="importItems" :content="{ align: 'end' }">
                <UButton
                  size="xs"
                  color="neutral"
                  variant="outline"
                  label="Import into a project"
                  trailing-icon="i-lucide-chevron-down"
                  :disabled="importItems.length === 0"
                  data-testid="local-trace-import"
                />
              </UDropdownMenu>
            </template>
          </div>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <input
        ref="fileInput"
        type="file"
        accept=".zip"
        class="hidden"
        data-testid="local-trace-input"
        @change="onPicked"
      />
      <LoadingState v-if="opening" text="Reading the trace…" />
      <TraceView
        v-else-if="opened"
        :key="openedCount"
        :source="opened.source"
        :model="opened.model"
        :timeline="opened.timeline"
        :failed="opened.failed"
        :spec-file="opened.specFile"
      />
      <div v-else class="mx-auto w-full max-w-2xl space-y-4 max-sm:px-4" data-shot="local-trace-open">
        <div
          class="rounded-lg border-2 border-dashed p-8 text-center transition-colors"
          :class="dragging ? 'border-primary bg-primary/5' : 'border-default'"
          data-testid="local-trace-drop"
        >
          <p class="text-sm text-highlighted leading-relaxed">
            Drop a Playwright <code>trace.zip</code> here, or choose one. It is read in this browser: nothing is
            uploaded.
          </p>
          <UButton
            class="mt-3"
            color="primary"
            label="Choose a trace file"
            data-testid="local-trace-choose"
            @click="fileInput?.click()"
          />
        </div>
        <p v-if="failure" class="text-sm text-error" role="alert" data-testid="local-trace-failure">{{ failure }}</p>
        <p class="text-xs text-muted">
          A test writes its trace with <code>trace: 'on'</code> (or <code>'retain-on-failure'</code>) in the Playwright
          config, under <code>test-results/</code>. To keep a trace with its project's history, import it into the
          project after opening it.
        </p>
      </div>
    </template>
  </UDashboardPanel>
</template>
