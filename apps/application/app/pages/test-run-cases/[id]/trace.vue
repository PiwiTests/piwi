<script setup lang="ts">
import { testLabel } from '#shared/utils/test-label';
import type { ApiResponse, AttachmentInfo, TraceInfo } from '~~/types/api';
import { storedTraceSource, type TraceVideo } from '~/utils/trace-source';
import { createPageEndMs, videoTimingMap, type TimingStep } from '#shared/video-reel';
import { executionBreadcrumb } from '~/utils/execution-breadcrumb';
import { useExecutionTimeline } from '~/composables/useExecutionTimeline';

const route = useRoute();
const testRunsCaseId = Number(route.params.id);

type ExecutionDetail = ApiResponse<typeof import('~~/server/api/test-run-cases/[id].get').default>;
const { data: execution, error: executionError } = await useFetch<ExecutionDetail>(
  `/api/test-run-cases/${testRunsCaseId}`,
);
if (executionError.value) showPageLoadError(executionError.value, 'execution');

const config = useRuntimeConfig();
const source = storedTraceSource(testRunsCaseId, {
  fetch: (path, options) => $fetch(path, options),
  baseURL: config.app.baseURL || '/',
  demo: !!config.public.demoMode,
});

// The trace is read in the browser: the page around it renders first.
const {
  data: modelAnswer,
  status: modelStatus,
  error: modelError,
  refresh: readModelAgain,
} = useAsyncData(`trace-view-model-${testRunsCaseId}`, () => source.model(), { server: false, lazy: true });
const model = computed(() => modelAnswer.value?.model ?? null);

const { data: traces, status: tracesStatus } = useFetch(`/api/test-run-cases/${testRunsCaseId}/traces`, {
  server: false,
  lazy: true,
  transform: (r: { items: TraceInfo[] }) => r.items,
});
const { viewUrl, viewUnavailable, downloadUrl, onView, onDownload } = useTraceLinks(() => traces.value?.[0] ?? null);

const loading = (status: string) => status === 'idle' || status === 'pending';
/** What the page can show: the trace, a trace it could not read, or no trace at all. */
const state = computed<'loading' | 'ready' | 'unreadable' | 'none'>(() => {
  if (model.value) return 'ready';
  if (loading(modelStatus.value)) return 'loading';
  if (modelError.value) return 'unreadable';
  if (loading(tracesStatus.value)) return 'loading';
  return traces.value?.length ? 'unreadable' : 'none';
});

const mounted = ref(false);
onMounted(() => (mounted.value = true));
const { data: timeline } = useExecutionTimeline(testRunsCaseId, mounted);
/** Whether the execution failed: times then read from its failure, else from its start. */
const failed = computed(() => !execution.value || isFailedStatus(execution.value.status));

/** The video the execution recorded (Playwright's own, else the first attached), timed as its Video tab times it. */
const video = computed<TraceVideo | null>(() => {
  const run = execution.value;
  if (!run) return null;
  const found = ((run.attachments ?? []) as AttachmentInfo[]).filter((att) => isVideoFile(att.path, att.contentType));
  const own = found.find((att) => att.name === 'video') ?? found[0];
  const map = videoTimingMap({
    startedAtMs: run.startedAt ?? null,
    durationMs: run.duration ?? null,
    createPageEndMs: createPageEndMs(run.steps as TimingStep[] | null),
  });
  if (!own || !map) return null;
  return { src: fileApiUrl(own.path, own.contentType, config.app.baseURL), startMs: map.videoStartMs };
});

const executionLabel = computed(
  () => (execution.value ? testLabel(execution.value) : '') || `Execution #${testRunsCaseId}`,
);
useSeoMeta({ title: () => `Trace · ${executionLabel.value}` });
useViewScroll(() => dashboardPanelBody('trace-view'));
</script>

<template>
  <UDashboardPanel id="trace-view">
    <template #header>
      <UDashboardNavbar data-tour="trace-view-heading">
        <template #leading>
          <UDashboardSidebarCollapse />
          <BreadcrumbNav
            :items="[
              ...executionBreadcrumb(execution, testRunsCaseId, `/test-run-cases/${testRunsCaseId}`),
              { label: 'Trace' },
            ]"
          />
        </template>
        <template #right>
          <div class="flex shrink-0 items-center gap-1">
            <HelpHint topic="case.traceView" />
            <UButton
              v-if="viewUrl || viewUnavailable"
              :to="viewUrl ?? undefined"
              target="_blank"
              size="xs"
              color="neutral"
              variant="outline"
              label="Playwright's trace viewer"
              :title="viewUnavailable ?? 'Open this trace in Playwright\'s trace viewer'"
              :disabled="!!viewUnavailable"
              @click="onView"
            />
            <UButton
              v-if="downloadUrl"
              :to="downloadUrl"
              target="_blank"
              size="xs"
              color="neutral"
              variant="outline"
              icon="i-lucide-download"
              aria-label="Download the trace"
              title="Download the trace"
              @click="onDownload"
            />
          </div>
        </template>
      </UDashboardNavbar>
    </template>

    <template #body>
      <LoadingState v-if="state === 'loading'" text="Reading the trace…" />
      <ErrorState v-else-if="state === 'unreadable'" text="The trace could not be read.">
        <template #action>
          <UButton size="xs" color="neutral" variant="outline" label="Try again" @click="readModelAgain()" />
        </template>
      </ErrorState>
      <EmptyState
        v-else-if="!model"
        icon="i-lucide-file-archive"
        text="This execution kept no trace. Its steps are on the execution's Timeline."
      />
      <TraceView
        v-else
        :source="source"
        :model="model"
        :timeline="timeline ?? null"
        :failed="failed"
        :test-runs-case-id="testRunsCaseId"
        :run-id="execution?.testRun?.id ?? null"
        :attachments="execution?.attachments ?? []"
        :video="video"
        :project-key="execution?.testRun?.project?.id ?? null"
        :project-name="execution?.testRun?.project?.name ?? null"
        :spec-file="execution?.filePath ?? null"
        :working-dir="execution?.testRun?.metadata?.workingDir ?? null"
      />
    </template>
  </UDashboardPanel>
</template>
