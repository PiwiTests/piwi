<script setup lang="ts">
/**
 * The trace view's details of the selected action, in tabs: its **Call**, its call **Log**, a **Locator** looked for in
 * the page the pane shows (starting from the action's own), the trace's **Console** and
 * **Network** (all of it, what happened during the action or in the range the time axis shows, or the requests the
 * action started; in a trace of several pages, on every page or on one), its **Source** (the call stack), the
 * **Attachments** it made (with those of the actions under it, shown in place) and the trace's **Metadata**.
 */
import type {
  AttachmentInfo,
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
  TRACE_LIST_FILTERS,
  traceConsoleEntries,
  traceMetadataRows,
  within,
  type TraceSpan,
} from '~/utils/trace-details';
import { SELECTED_TAB_CLASS } from '~/utils';
import { actionAttachments, attachmentEntries, type AttachmentUrls } from '~/utils/trace-attachments';
import type { TraceDetailsTab } from '~/utils/trace-view-url';
import { pageChoices } from '~/utils/trace-pages';
import { formatTimelineTime } from '~/utils/timeline';
import { formatFromFailure } from '~/utils/timeline-axis';
import { traceActionRows } from '~/utils/trace-action-list';
import { requestActions, requestsStartedBy } from '~/utils/trace-network';
import { actionLocatorOf, type Locatable, type LocateAnswer } from '~/utils/snapshot-locator';

const props = defineProps<{
  source: TraceSource;
  /** The execution whose trace it is; none for a trace read in the browser. */
  testRunsCaseId: number | null;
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
  /** What the page pane found for the **Locator** tab's locator; null while it has not answered. */
  located: LocateAnswer | null;
  /** Whether the page pane shows a DOM to look for a locator in. */
  locatable: Locatable;
}>();

const emit = defineEmits<{
  'update:tab': [tab: TraceDetailsTab];
  select: [actionId: string];
  /** The **Locator** tab asks the page pane to show the DOM. */
  'show-dom': [];
}>();
/** The **Locator** tab's locator, and the match chosen. */
const locator = defineModel<string>('locator', { required: true });
const locatorIndex = defineModel<number>('locatorIndex', { required: true });
const tab = computed({
  get: () => props.tab,
  set: (value: TraceDetailsTab) => emit('update:tab', value),
});

// ── The action's details ─────────────────────────────────────────────────────
const details = ref<TraceActionResponse | null>(null);
const loading = ref(false);
const failed = ref(false);
// Each action's details are read once per source; the latest selection wins. A new source (a running test's trace
// that grew) reads the action shown again, which stays shown until the new answer comes.
const read = new Map<string, TraceActionResponse>();
let asked = 0;
watch(
  () => [props.source, props.action?.id] as const,
  async ([source, id], before) => {
    const kept = before && before[0] !== source && before[1] === id && !failed.value ? details.value : null;
    if (before && before[0] !== source) read.clear();
    const ask = ++asked;
    failed.value = false;
    details.value = id ? (read.get(id) ?? kept) : null;
    loading.value = !!id && !details.value;
    if (!id || read.has(id)) return;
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
/** When each line of the call log was recorded, when the trace says. */
const logAt = computed(() => {
  const at = details.value?.logAt;
  return at && at.length === log.value.length ? at : null;
});
/** A call log line's moment, after the action began. */
function lineOffset(at: number): string {
  return `+${formatTimelineTime(Math.max(0, Math.round(at - (props.action?.start ?? at))))}`;
}
const factRows = computed(() => callLogFactRows(details.value?.facts));
const actionLocator = computed(() => actionLocatorOf(details.value?.params));
const frames = computed(() => details.value?.stack?.frames ?? []);

// ── Console and Network: the whole trace, or a span of it ────────────────────
const scopes = computed(() => detailScopes(props.action, props.range, props.model.end));

// In a trace of several pages, both lists narrow to one page; what the test wrote and its own requests belong to none.
const pageItems = computed(() => pageChoices(props.model.pages, props.action?.pageId));
const pageChoice = useViewState<string>(TRACE_LIST_FILTERS[0], () => 'all');
const pageFilter = computed({
  get: () => (pageItems.value.some((item) => item.value === pageChoice.value) ? pageChoice.value : 'all'),
  set: (value: string) => (pageChoice.value = value),
});
const onPage = (pageId: string | undefined) => pageFilter.value === 'all' || pageId === pageFilter.value;

const allConsoleEntries = computed(() => traceConsoleEntries(props.model.events));
const consoleEntries = computed(() => allConsoleEntries.value.filter((entry) => onPage(entry.pageId)));
const consoleChoice = useViewState<string>(TRACE_LIST_FILTERS[1], () => 'all');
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
// The requests are read the first time the tab opens, once per source; those shown stay until a new source's come.
let networkOf: TraceSource | null = null;
watch(
  () => [tab.value, props.source] as const,
  async ([shown, source], before) => {
    if (before && before[1] !== source && shown !== 'network') network.value = null;
    if (shown !== 'network' || (network.value && networkOf === source)) return;
    networkOf = source;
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
const windows = computed(() => (network.value ? networkWindows(scopes.value, network.value.origin) : null));
// Each request's action: the one of its page running when it started. The selected action's requests are offered.
const actionRows = computed(() => traceActionRows(props.model.actions));
const startedUnder = computed(() =>
  network.value?.requests ? requestActions(network.value.requests, actionRows.value, network.value.origin) : null,
);
const startedBy = computed(() =>
  startedUnder.value?.size && props.action
    ? requestsStartedBy(startedUnder.value, actionRows.value, props.action.id)
    : null,
);
const networkShown = computed<TraceNetworkResponse | null>(() => {
  const data = network.value;
  if (!data?.requests || pageFilter.value === 'all') return data;
  return { ...data, requests: data.requests.filter((request) => onPage(request.pageId)) };
});

// ── Attachments: the action's own and those of the actions under it ─────────
const attached = computed(() => (props.action ? actionAttachments(props.model.actions, props.action.id) : []));
const config = useRuntimeConfig();
const attachmentUrls: AttachmentUrls = {
  file: (file) => fileApiUrl(file.path, file.contentType, config.app?.baseURL),
  trace: (sha1, limit) => props.source.attachment(sha1, limit),
};
const made = computed(() => attachmentEntries(attached.value, props.attachments, attachmentUrls));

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
    { value: 'locator' as const, label: 'Locator', count: null, quiet: false },
    {
      value: 'console' as const,
      label: 'Console',
      count: allConsoleEntries.value.length || null,
      quiet: !allConsoleEntries.value.length,
    },
    { value: 'network' as const, label: 'Network', count: requests || null, quiet: !requests },
    { value: 'source' as const, label: 'Source', count: null, quiet: !a?.has.stack },
    {
      value: 'attachments' as const,
      label: 'Attachments',
      count: attached.value.length || null,
      quiet: !attached.value.length,
    },
    { value: 'metadata' as const, label: 'Metadata', count: null, quiet: false },
  ];
});

// The strip is one keyboard stop: the arrow keys, Home and End move to another tab and show it.
const uid = useId();
const tabId = (value: TraceDetailsTab) => `${uid}-tab-${value}`;
const panelId = `${uid}-panel`;
const tabStrip = ref<HTMLElement | null>(null);
function onTabKey(event: KeyboardEvent): void {
  const values = tabs.value.map((t) => t.value);
  const at = values.indexOf(tab.value);
  const to =
    event.key === 'ArrowRight'
      ? (at + 1) % values.length
      : event.key === 'ArrowLeft'
        ? (at - 1 + values.length) % values.length
        : event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? values.length - 1
            : -1;
  if (to < 0) return;
  event.preventDefault();
  tab.value = values[to]!;
  void nextTick(() => tabStrip.value?.querySelector<HTMLElement>(`#${CSS.escape(tabId(values[to]!))}`)?.focus());
}
</script>

<template>
  <div class="flex flex-col" data-shot="trace-action-details">
    <div class="shrink-0 border-b border-default px-2 py-1.5">
      <div
        ref="tabStrip"
        class="flex flex-wrap items-center gap-1"
        role="tablist"
        aria-label="Details of the action"
        @keydown="onTabKey"
      >
        <button
          v-for="item in tabs"
          :id="tabId(item.value)"
          :key="item.value"
          type="button"
          role="tab"
          :aria-selected="tab === item.value ? 'true' : 'false'"
          :aria-controls="panelId"
          :tabindex="tab === item.value ? 0 : -1"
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

    <div :id="panelId" class="min-h-0 flex-1 overflow-y-auto p-2" role="tabpanel" :aria-labelledby="tabId(tab)">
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
            <li v-for="(line, i) in log" :key="i" class="flex gap-3">
              <span
                v-if="logAt"
                class="w-14 shrink-0 text-right tabular-nums"
                :title="formatFromFailure(logAt[i]!, anchor)"
                data-testid="trace-call-log-time"
                >{{ lineOffset(logAt[i]!) }}</span
              >
              <span class="min-w-0 break-words">{{ line }}</span>
            </li>
          </ol>
        </div>
        <EmptyState
          v-else
          :text="failed ? 'The call log could not be loaded.' : 'The trace recorded no call log for this action.'"
        />
      </template>

      <TraceLocatorTab
        v-else-if="tab === 'locator'"
        v-model="locator"
        v-model:index="locatorIndex"
        :answer="located"
        :locatable="locatable"
        :action-locator="actionLocator"
        @show-dom="emit('show-dom')"
      />

      <template v-else-if="tab === 'console'">
        <EmptyState v-if="!allConsoleEntries.length" text="The trace recorded no console message and no test output." />
        <div v-else class="space-y-2">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <UTabs
              v-if="consoleItems.length > 1"
              v-model="consoleFilter"
              color="neutral"
              :items="consoleItems"
              size="xs"
              variant="link"
              :ui="{ list: 'gap-2', trigger: 'px-1.5' }"
            />
            <USelect
              v-if="pageItems.length"
              v-model="pageFilter"
              :items="pageItems"
              size="xs"
              aria-label="Page"
              class="w-44"
              data-testid="trace-console-page"
            />
          </div>
          <TestCaseConsoleCard v-if="consoleShown.length" :entries="consoleShown" embedded />
          <p v-else class="py-2 text-sm text-muted">
            {{ consoleScope ? `No message ${consoleScope.words}.` : 'No message on this page.' }}
          </p>
        </div>
      </template>

      <template v-else-if="tab === 'network'">
        <EmptyState v-if="!model.counts.requests" text="The trace recorded no request." />
        <p v-else-if="networkFailed" class="text-sm text-muted">The requests could not be loaded.</p>
        <LoadingState v-else-if="!network" text="Loading the requests…" :padded="false" />
        <div v-else-if="network.status === 'ok' && networkShown" class="space-y-2">
          <USelect
            v-if="pageItems.length"
            v-model="pageFilter"
            :items="pageItems"
            size="xs"
            aria-label="Page"
            class="w-44"
            data-testid="trace-network-page"
          />
          <TraceNetworkList
            :data="networkShown"
            :kept="network?.requests?.length"
            :run-id="runId"
            :test-runs-case-id="testRunsCaseId"
            :read-body="source.body"
            :windows="windows"
            :actions="startedUnder"
            :started-by="startedBy"
            @select-action="emit('select', $event)"
          />
        </div>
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
        <TraceAttachmentList v-if="made.length" :entries="made" :action-title="action?.title ?? null" />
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
