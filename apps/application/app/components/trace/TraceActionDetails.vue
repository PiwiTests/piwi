<script setup lang="ts">
/**
 * The trace view's details of the selected action, in tabs: its **Call**, its call **Log**, the trace's **Console** and
 * **Network** (all of it, or what happened during the action or in the range the time axis shows), its **Source** (the
 * call stack), the **Attachments** it made and the trace's **Metadata**.
 */
import type {
  AttachmentInfo,
  TraceActionAttachment,
  TraceActionResponse,
  TraceModel,
  TraceModelAction,
  TraceNetworkResponse,
} from '~~/types/api';
import type { TraceSource } from '~/utils/trace-source';
import {
  callLogFactRows,
  contextOptionRows,
  detailScopes,
  networkWindows,
  traceConsoleEntries,
  traceMetadataRows,
  within,
  type TraceSpan,
} from '~/utils/trace-details';
import { SELECTED_TAB_CLASS, fileApiUrl } from '~/utils';
import type { TraceDetailsTab } from '~/utils/trace-view-url';

const props = defineProps<{
  source: TraceSource;
  testRunsCaseId: number;
  model: TraceModel;
  /** The selected action. */
  action: TraceModelAction | null;
  /** The moment its start reads from (epoch ms): the failure, else the trace's start. */
  anchor: number;
  /** The span the time axis shows while zoomed, on the trace's clock; null while it shows the whole test. */
  range: TraceSpan | null;
  /** The execution's run: a request's body is read through it. */
  runId: number | null;
  /** The execution's stored files: an attachment the action made opens from there. */
  attachments: readonly AttachmentInfo[];
  projectKey?: string | number | null;
  projectName?: string | null;
  /** The tab shown. */
  tab: TraceDetailsTab;
}>();

const emit = defineEmits<{ 'update:tab': [tab: TraceDetailsTab] }>();
const tab = computed({
  get: () => props.tab,
  set: (value: TraceDetailsTab) => emit('update:tab', value),
});

// ── The action's details ─────────────────────────────────────────────────────
const details = ref<TraceActionResponse | null>(null);
const loading = ref(false);
const failed = ref(false);
// Each action's details are read once per source; the latest selection wins.
const read = new Map<string, TraceActionResponse>();
let asked = 0;
watch(
  () => [props.source, props.action?.id] as const,
  async ([source, id], before) => {
    if (before && before[0] !== source) read.clear();
    const ask = ++asked;
    failed.value = false;
    details.value = id ? (read.get(id) ?? null) : null;
    loading.value = !!id && !details.value;
    if (!id || details.value) return;
    try {
      const answer = await source.action(id);
      read.set(id, answer);
      if (ask === asked) details.value = answer;
    } catch {
      if (ask === asked) failed.value = true;
    } finally {
      if (ask === asked) loading.value = false;
    }
  },
  { immediate: true },
);

const log = computed(() => details.value?.log ?? []);
const factRows = computed(() => callLogFactRows(details.value?.facts));
const frames = computed(() => details.value?.stack?.frames ?? []);
const made = computed<TraceActionAttachment[]>(() => details.value?.attachments ?? []);

// ── Console and Network: the whole trace, or a span of it ────────────────────
const scopes = computed(() => detailScopes(props.action, props.range, props.model.end));

const consoleEntries = computed(() => traceConsoleEntries(props.model.events));
const consoleChoice = useViewState<string>('trace-console-scope', () => 'all');
const consoleScope = computed(() => scopes.value.find((s) => s.key === consoleChoice.value) ?? null);
const consoleFilter = computed({
  get: () => consoleScope.value?.key ?? 'all',
  set: (value: string) => (consoleChoice.value = value),
});
const consoleItems = computed(() => [
  { label: `All (${consoleEntries.value.length})`, value: 'all' },
  ...scopes.value.map((scope) => {
    const n = consoleEntries.value.filter((e) => within(e.timestamp, scope)).length;
    return { label: `${scope.label} (${n})`, value: scope.key };
  }),
]);
const consoleShown = computed(() => {
  const scope = consoleScope.value;
  return scope ? consoleEntries.value.filter((e) => within(e.timestamp, scope)) : consoleEntries.value;
});

const network = ref<TraceNetworkResponse | null>(null);
const networkFailed = ref(false);
// The requests are read the first time the tab opens, once per source.
watch(
  () => [tab.value, props.source] as const,
  async ([shown, source], before) => {
    if (before && before[1] !== source) network.value = null;
    if (shown !== 'network' || network.value) return;
    networkFailed.value = false;
    try {
      const answer = await source.network();
      if (source === props.source) network.value = answer;
    } catch {
      if (source === props.source) networkFailed.value = true;
    }
  },
  { immediate: true },
);
const windows = computed(() => (network.value ? networkWindows(scopes.value, network.value.origin) : []));

// ── Attachments ──────────────────────────────────────────────────────────────
const config = useRuntimeConfig();
const { isDesktop, openWindow } = useDesktopWindow();
/** The execution's stored file of an attachment the action made, by its name. */
function storedFile(attachment: TraceActionAttachment): string | null {
  const file = props.attachments.find((a) => a.name === attachment.name);
  return file ? fileApiUrl(file.path, file.contentType, config.app?.baseURL) : null;
}
function openStored(event: MouseEvent, url: string): void {
  if (!isDesktop) return;
  event.preventDefault();
  void openWindow(url);
}

// ── Metadata ─────────────────────────────────────────────────────────────────
const metadataRows = computed(() => traceMetadataRows(props.model));
/** When the trace began, on the wall clock; null for a trace that counts from its own zero, with no wall clock. */
const recordedAt = computed(() => (props.model.start >= 1_000_000_000_000 ? props.model.start : null));
/** The browser contexts the trace emulated something in, each with its options. */
const contexts = computed(() =>
  props.model.contexts
    .map((context, i) => ({
      key: i,
      title: context.browser ? `Browser context (${context.browser})` : 'Browser context',
      rows: contextOptionRows(context.options),
    }))
    .filter((context) => context.rows.length),
);

// ── Tabs ─────────────────────────────────────────────────────────────────────
const tabs = computed(() => {
  const a = props.action;
  const { requests } = props.model.counts;
  return [
    { value: 'call' as const, label: 'Call', count: null, quiet: false },
    { value: 'log' as const, label: 'Log', count: log.value.length || null, quiet: !a?.has.log },
    {
      value: 'console' as const,
      label: 'Console',
      count: consoleEntries.value.length || null,
      quiet: !consoleEntries.value.length,
    },
    { value: 'network' as const, label: 'Network', count: requests || null, quiet: !requests },
    { value: 'source' as const, label: 'Source', count: null, quiet: !a?.has.stack },
    {
      value: 'attachments' as const,
      label: 'Attachments',
      count: made.value.length || null,
      quiet: !made.value.length,
    },
    { value: 'metadata' as const, label: 'Metadata', count: null, quiet: false },
  ];
});
const tabLabel = computed(() => tabs.value.find((t) => t.value === tab.value)?.label ?? 'Call');
</script>

<template>
  <div data-shot="trace-action-details">
    <div class="border-b border-default px-3 py-2">
      <div class="flex flex-wrap items-center gap-1" role="tablist" aria-label="Details of the action">
        <button
          v-for="item in tabs"
          :key="item.value"
          type="button"
          role="tab"
          :aria-selected="tab === item.value ? 'true' : 'false'"
          class="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm whitespace-nowrap outline-none transition-colors focus-visible:outline-2 focus-visible:outline-primary"
          :class="[
            tab === item.value ? SELECTED_TAB_CLASS : 'text-muted hover:bg-elevated/60',
            item.quiet && tab !== item.value ? 'opacity-50' : '',
          ]"
          @click="tab = item.value"
        >
          {{ item.label }}
          <span v-if="item.count" class="text-xs font-normal text-muted tabular-nums">{{ item.count }}</span>
        </button>
      </div>
    </div>

    <div class="p-3" role="tabpanel" :aria-label="tabLabel">
      <TraceActionCall
        v-if="tab === 'call'"
        :action="action"
        :details="details"
        :loading="loading"
        :failed="failed"
        :anchor="anchor"
      />

      <template v-else-if="tab === 'log'">
        <LoadingState v-if="loading" text="Loading the call log…" :padded="false" />
        <div v-else-if="log.length || factRows.length" class="space-y-3">
          <TraceFactList v-if="factRows.length" :rows="factRows" data-testid="trace-call-facts" />
          <ol
            v-if="log.length"
            class="space-y-0.5 font-mono text-xs break-words text-muted"
            data-testid="trace-call-log"
          >
            <li v-for="(line, i) in log" :key="i">{{ line }}</li>
          </ol>
        </div>
        <EmptyState
          v-else
          :text="failed ? 'The call log could not be loaded.' : 'The trace recorded no call log for this action.'"
        />
      </template>

      <template v-else-if="tab === 'console'">
        <EmptyState v-if="!consoleEntries.length" text="The trace recorded no console message and no test output." />
        <div v-else class="space-y-2">
          <UTabs
            v-if="consoleItems.length > 1"
            v-model="consoleFilter"
            color="neutral"
            :items="consoleItems"
            size="xs"
            variant="link"
            :ui="{ list: 'gap-2', trigger: 'px-1.5' }"
          />
          <TestCaseConsoleCard v-if="consoleShown.length" :entries="consoleShown" embedded />
          <p v-else class="py-2 text-sm text-muted">No message {{ consoleScope?.words }}.</p>
        </div>
      </template>

      <template v-else-if="tab === 'network'">
        <EmptyState v-if="!model.counts.requests" text="The trace recorded no request." />
        <p v-else-if="networkFailed" class="text-sm text-muted">The requests could not be loaded.</p>
        <LoadingState v-else-if="!network" text="Loading the requests…" :padded="false" />
        <TraceNetworkList
          v-else-if="network.status === 'ok'"
          :data="network"
          :run-id="runId"
          :test-runs-case-id="testRunsCaseId"
          :windows="windows"
        />
        <EmptyState v-else text="The trace recorded no request." />
      </template>

      <template v-else-if="tab === 'source'">
        <EmptyState v-if="!action" text="Pick an action to see where the test called it." />
        <LoadingState v-else-if="loading" text="Loading the call stack…" :padded="false" />
        <TraceCallStack
          v-else-if="frames.length"
          :frames="frames"
          :project-key="projectKey"
          :project-name="projectName"
        />
        <EmptyState
          v-else
          :text="failed ? 'The call stack could not be loaded.' : 'The trace recorded no call stack for this action.'"
        />
      </template>

      <template v-else-if="tab === 'attachments'">
        <LoadingState v-if="loading" text="Loading the attachments…" :padded="false" />
        <ul v-else-if="made.length" class="divide-y divide-default">
          <li v-for="(attachment, i) in made" :key="i" class="flex items-center justify-between gap-2 py-2">
            <div class="min-w-0">
              <p class="truncate text-sm text-highlighted">{{ attachment.name }}</p>
              <p class="text-xs text-muted">{{ attachment.contentType }}</p>
            </div>
            <UButton
              v-if="storedFile(attachment)"
              :to="storedFile(attachment)!"
              target="_blank"
              size="xs"
              color="neutral"
              variant="outline"
              label="Open"
              @click="openStored($event, storedFile(attachment)!)"
            />
            <span v-else class="shrink-0 text-xs text-muted">Kept in the trace only</span>
          </li>
        </ul>
        <EmptyState v-else text="This action attached nothing." />
      </template>

      <div v-else class="space-y-4">
        <p class="text-xs text-muted">
          <template v-if="recordedAt">Recorded <ClientDate :date="recordedAt" /> over </template>
          <template v-else>Recorded over </template>
          <DurationValue :ms="model.end - model.start" />
        </p>
        <TraceFactList :rows="metadataRows" data-testid="trace-metadata" />
        <div v-for="context in contexts" :key="context.key" class="space-y-1">
          <h3 class="text-sm font-semibold text-highlighted">{{ context.title }}</h3>
          <TraceFactList :rows="context.rows" />
        </div>
      </div>
    </div>
  </div>
</template>
