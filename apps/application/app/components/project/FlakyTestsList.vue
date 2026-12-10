<script setup lang="ts">
import type { ApiResponse, FlakyTest, VerifiedFixedFlakyTest } from '~~/types/api';
import type { TopFlakeSuspect } from '#shared/handlers/flake-profile';
import type { FlakeLabSummary } from '#shared/handlers/flake-lab';
import { buildTestRowBadges } from '~/utils/test-row-badges';
import { projectRunScopeQuery, type ProjectRunScope } from '#shared/project-run-scope';
import { FLAKY_SEARCH_FIELDS, collectTestSearchValues, type TestSearchSubject } from '#shared/test-search';
import { searchTestRows } from '~/utils/test-list-search';

const props = defineProps<{
  projectId: string | number;
  /** The project page's run scope: the analysis reads its runs. */
  scope?: ProjectRunScope | null;
  /** Piwi project name, threaded so the IDE opener can default the JetBrains project. */
  projectName?: string | null;
}>();

const emit = defineEmits<{ count: [total: number]; quarantined: [] }>();

const toast = useToast();
// Quarantining and dismissing a proposal need `quarantine:write` on the project.
const { can } = useAuth();
const canQuarantine = computed(() => can('quarantine:write', props.projectId));
const quarantiningId = ref<number | null>(null);
const bulkBusy = ref(false);

const runsWindow = useViewState('failures:flaky-runs-window', () => 50);
const rootCauseFilter = useViewState<string[]>('failures:flaky-root-causes', () => []);
const search = useViewState('failures:flaky-search', () => '');

const {
  data: flaky,
  status,
  refresh,
} = await useFetch(
  () => {
    const params = new URLSearchParams({
      runs: String(runsWindow.value),
      ...(props.scope ? projectRunScopeQuery(props.scope) : {}),
    });
    return `/api/projects/${props.projectId}/flaky-tests?${params.toString()}`;
  },
  {
    lazy: true,
    server: false,
    transform: (r: { items: FlakyTest[]; verifiedFixed?: VerifiedFixedFlakyTest[] }) => r,
  },
);
// A run that starts or ends reads the list again, as it does the tab's counts, and so does a read asked from outside
// the page (the assistant, once a proposal is applied).
useRunStream(() => refresh());
usePageReload(() => refresh());
const tests = computed(() => flaky.value?.items ?? null);
/** Tests a verified fix took off the ranking; they return to it at their next retry-pass. */
const verifiedFixed = computed(() => flaky.value?.verifiedFixed ?? []);
// The server renders before the client-only fetch starts (`idle`), so idle reads as loading too.
const loading = computed(() => status.value === 'idle' || status.value === 'pending');

function searchSubject(test: FlakyTest): TestSearchSubject {
  return {
    title: test.title,
    filePath: test.filePath,
    tags: test.tags,
    owner: test.owner,
    priority: test.priority,
    externalId: test.externalId,
  };
}
const searchValues = computed(() =>
  collectTestSearchValues((tests.value ?? []).map(searchSubject), FLAKY_SEARCH_FIELDS),
);
const searched = computed(() => {
  const byCause =
    rootCauseFilter.value.length === 0
      ? (tests.value ?? [])
      : (tests.value ?? []).filter((t) => rootCauseFilter.value.includes(t.rootCause ?? ''));
  return searchTestRows(byCause, search.value, FLAKY_SEARCH_FIELDS, searchSubject);
});
const filteredTests = computed(() => searched.value.rows);
const filtering = computed(() => rootCauseFilter.value.length > 0 || search.value.trim() !== '');

watch(tests, (list) => emit('count', list?.length ?? 0));

// The top suspect of each listed test and its latest Flake Lab result, read
// after the list so the list never waits on them. Hidden when the project
// declines flake suspects.
const { isHidden: capabilityHidden, state: capabilityState } = await useProjectCapabilities(Number(props.projectId));
// What quarantining a test leaves uncovered, beside its Quarantine button, where the project records coverage.
const coverageActive = computed(() => capabilityState('coverage') === 'active');
const topSuspects = ref(new Map<number, TopFlakeSuspect & { lab: FlakeLabSummary | null }>());
watch(
  tests,
  async (list) => {
    if (!list?.length || capabilityHidden('flake-lab')) return;
    const ids = list.map((t) => t.testCaseId).join(',');
    try {
      const res = await $fetch<{ items: Array<TopFlakeSuspect & { lab: FlakeLabSummary | null }> }>(
        `/api/projects/${props.projectId}/flake-suspects?testCaseIds=${ids}`,
      );
      topSuspects.value = new Map(res.items.map((item) => [item.testCaseId, item]));
    } catch {
      // The column is optional; the list reads the same without it.
    }
  },
  { immediate: true },
);

// Piwi's quarantine proposals among the listed tests, and the tests already quarantined, read after the list so the
// list never waits on them. A proposal dismissed since the newest run the candidates read is not marked.
type QuarantineResponse = ApiResponse<typeof import('~~/server/api/projects/[id]/quarantine.get').default>;
const proposals = ref(new Map<number, QuarantineResponse['candidates'][number]>());
const quarantined = ref(new Set<number>());

async function loadProposals() {
  if (capabilityHidden('quarantine')) return;
  try {
    const res = await $fetch<QuarantineResponse>(`/api/projects/${props.projectId}/quarantine`);
    proposals.value = new Map(res.candidates.filter((c) => !c.dismissed).map((c) => [c.testCaseId, c]));
    quarantined.value = new Set(res.entries.map((entry) => entry.testCaseId));
  } catch {
    // The proposals are optional; the list reads the same without them.
  }
}

watch(
  tests,
  (list) => {
    if (list?.length) loadProposals();
  },
  { immediate: true },
);

// ── Bulk quarantine ─────────────────────────────────────────────────────────
// Select the listed tests not yet quarantined, or all of them the filters show, and quarantine them at once.
const selectableTests = computed(() =>
  canQuarantine.value ? filteredTests.value.filter((t) => !quarantined.value.has(t.testCaseId)) : [],
);
const {
  selectedCount,
  selectedRows,
  allSelected,
  someSelected,
  isSelected,
  toggle: toggleSelected,
  toggleAll,
  clear: clearSelection,
} = useRowSelection(
  () => selectableTests.value,
  (t) => t.testCaseId,
);
const selectedTestCaseIds = computed(() => selectedRows.value.map((t) => t.testCaseId));

type BulkQuarantineResponse = ApiResponse<typeof import('~~/server/api/projects/[id]/quarantine/bulk.post').default>;

/** Quarantine the selected tests in one request, which reads the project's candidates once for all of them. */
async function quarantineSelected() {
  const selected = selectedRows.value;
  if (selected.length === 0) return;
  bulkBusy.value = true;
  try {
    const { quarantined: created, results } = await $fetch<BulkQuarantineResponse>(
      `/api/projects/${props.projectId}/quarantine/bulk`,
      { method: 'POST', body: { tests: selected.map(quarantineRequest) } },
    );
    const done = results.filter((r) => 'created' in r).map((r) => r.testCaseId);
    const missing = results.length - done.length;
    toast.add({
      title: `${created} test${created === 1 ? '' : 's'} quarantined`,
      description: missing > 0 ? `${missing} no longer in the project.` : undefined,
      color: missing > 0 ? 'warning' : 'success',
    });
    markQuarantined(done);
    clearSelection();
    emit('quarantined');
  } catch (error: unknown) {
    toast.add({ title: 'Quarantine failed', description: fetchErrorMessage(error), color: 'error' });
  } finally {
    bulkBusy.value = false;
  }
}

/** The latest Flake Lab experiment, when it reproduced the test. */
function reproducedBy(testCaseId: number): FlakeLabSummary | null {
  const lab = topSuspects.value.get(testCaseId)?.lab;
  return lab?.verdict === 'reproduced' ? lab : null;
}

function suspectLink(testCaseId: number, suspectId: string): string {
  return `/test-cases/${testCaseId}?tab=flakiness&suspect=${encodeURIComponent(suspectId)}`;
}

/** What quarantining a test sends: a proposed test is quarantined with Piwi's proposal and its reasons. */
function quarantineRequest(test: FlakyTest) {
  const proposal = proposals.value.get(test.testCaseId);
  return proposal
    ? { testCaseId: test.testCaseId, reason: proposal.rationale, source: 'proposed' }
    : { testCaseId: test.testCaseId, reason: 'Flaky', source: 'manual' };
}

/** The server's message of a failed request, or a generic one. */
function fetchErrorMessage(error: unknown): string {
  const message =
    error && typeof error === 'object' && 'data' in error ? (error.data as { message?: string })?.message : undefined;
  return message || 'An error occurred';
}

/** Mark tests quarantined in the list, and drop the proposals they applied. */
function markQuarantined(testCaseIds: number[]) {
  quarantined.value = new Set([...quarantined.value, ...testCaseIds]);
  const next = new Map(proposals.value);
  for (const id of testCaseIds) next.delete(id);
  proposals.value = next;
}

async function quarantineTest(test: FlakyTest) {
  quarantiningId.value = test.testCaseId;
  try {
    await $fetch(`/api/projects/${props.projectId}/quarantine`, { method: 'POST', body: quarantineRequest(test) });
    toast.add({ title: 'Test quarantined', description: test.title, color: 'success' });
    markQuarantined([test.testCaseId]);
    emit('quarantined');
  } catch (error: unknown) {
    toast.add({ title: 'Quarantine failed', description: fetchErrorMessage(error), color: 'error' });
  } finally {
    quarantiningId.value = null;
  }
}

function scoreColor(score: number): 'error' | 'warning' | 'neutral' {
  if (score >= 60) return 'error';
  if (score >= 30) return 'warning';
  return 'neutral';
}

function rootCauseColor(cause: string | null): string {
  switch (cause) {
    case 'timing':
      return 'amber';
    case 'network':
      return 'red';
    case 'assertion':
      return 'blue';
    case 'environment':
      return 'purple';
    case 'order':
      return 'teal';
    default:
      return 'gray';
  }
}

function toggleRootCauseFilter(cause: string) {
  const idx = rootCauseFilter.value.indexOf(cause);
  if (idx >= 0) {
    rootCauseFilter.value = rootCauseFilter.value.filter((c) => c !== cause);
  } else {
    rootCauseFilter.value = [...rootCauseFilter.value, cause];
  }
}

const ROOT_CAUSE_OPTIONS = [
  { label: 'Timing', value: 'timing' },
  { label: 'Network', value: 'network' },
  { label: 'Assertion', value: 'assertion' },
  { label: 'Environment', value: 'environment' },
  { label: 'Order', value: 'order' },
  { label: 'Other', value: 'other' },
];

function impactDotClass(wastedCiMinutes: number): string {
  if (wastedCiMinutes >= 30) return 'bg-red-500';
  if (wastedCiMinutes >= 5) return 'bg-amber-500';
  return 'bg-green-500';
}

/** Tags and ownership metadata rendered as the row's badges. */
function flakyBadges(test: FlakyTest) {
  return buildTestRowBadges({
    tags: test.tags,
    meta: { owner: test.owner ?? undefined, priority: toTestPriority(test.priority) },
  });
}
</script>

<template>
  <UCard data-shot="flaky-table">
    <template #header>
      <div class="space-y-3">
        <p class="text-sm text-gray-500 inline-flex items-center gap-1">
          Tests that fail intermittently — detected by retry passes and status alternations
          <HelpHint topic="project.flaky-tests" />
        </p>
        <FilterToolbar>
          <template #start>
            <UButton
              v-for="opt in ROOT_CAUSE_OPTIONS"
              :key="opt.value"
              size="xs"
              :variant="rootCauseFilter.includes(opt.value) ? 'solid' : 'outline'"
              color="neutral"
              @click="toggleRootCauseFilter(opt.value)"
            >
              {{ opt.label }}
            </UButton>
          </template>
          <TestSearchInput
            v-model="search"
            :fields="FLAKY_SEARCH_FIELDS"
            :values="searchValues"
            :find-shortcut="false"
            placeholder="Search, or filter with file:, tag:, owner:…"
            label="Search flaky tests"
            class="w-full sm:w-72"
            data-testid="flaky-search"
          />
          <USelect
            v-model="runsWindow"
            :items="[
              { label: 'Last 20 runs', value: 20 },
              { label: 'Last 50 runs', value: 50 },
              { label: 'Last 100 runs', value: 100 },
            ]"
            size="xs"
            class="w-36"
            aria-label="Runs the analysis reads"
          />
        </FilterToolbar>
      </div>
    </template>

    <BulkActionBar v-if="selectedCount > 0" class="mb-3" :count="selectedCount" @clear="clearSelection">
      <CoverageLossPopover
        :project-id="projectId"
        :project-name="projectName"
        :test-case-ids="selectedTestCaseIds"
        :active="coverageActive"
      >
        <UButton
          size="xs"
          color="neutral"
          variant="outline"
          icon="i-lucide-shield-alert"
          :loading="bulkBusy"
          data-testid="flaky-bulk-quarantine"
          @click="quarantineSelected"
        >
          Quarantine {{ selectedCount }}
        </UButton>
      </CoverageLossPopover>
    </BulkActionBar>

    <LoadingState v-if="loading && filteredTests.length === 0" text="Loading flaky tests…" />

    <div v-else-if="filteredTests.length" class="rounded-lg border border-default overflow-hidden">
      <SelectableListHeader
        :selectable="selectableTests.length > 0"
        :checked="allSelected"
        :indeterminate="someSelected"
        :disabled="bulkBusy"
        noun="flaky tests"
        :shown="filteredTests.length"
        :total="tests?.length ?? 0"
        :unit="(tests?.length ?? 0) === 1 ? 'flaky test' : 'flaky tests'"
        @toggle="toggleAll"
      />
      <TestRow
        v-for="test in filteredTests"
        :key="test.testCaseId"
        :href="`/test-cases/${test.testCaseId}`"
        data-tour="flaky-test-row"
        :title="test.title"
        :display-title="test.displayTitle"
        :external-id="test.externalId"
        status="flaky"
        :file-path="test.filePath"
        :badges="flakyBadges(test)"
        :project-key="projectId"
        :project-name="projectName"
        :highlight="searched.highlights"
        :selectable="canQuarantine"
        :select-disabled-reason="
          quarantined.has(test.testCaseId) ? 'Already quarantined' : bulkBusy ? 'Quarantining the selected tests' : null
        "
        :selected="isSelected(test.testCaseId)"
        @toggle="toggleSelected(test.testCaseId)"
      >
        <template #metrics>
          <span
            class="inline-flex items-center gap-1 tabular-nums"
            :title="`${formatWastedMinutes(test.wastedCiMinutes)} of CI time wasted`"
            data-tour-part="wasted"
          >
            <span class="inline-block size-2 rounded-full shrink-0" :class="impactDotClass(test.wastedCiMinutes)" />
            {{ formatWastedMinutes(test.wastedCiMinutes) }}
          </span>
          <UBadge :color="scoreColor(test.score)" variant="subtle" size="xs" title="Flaky score" data-tour-part="score">
            {{ test.score }}
          </UBadge>
          <NuxtLink
            v-if="reproducedBy(test.testCaseId)"
            :to="`/test-cases/${test.testCaseId}?tab=flakiness`"
            :title="`Reproduced by ${reproducedBy(test.testCaseId)!.label ?? 'a Flake Lab arm'}`"
            data-testid="flaky-reproduced"
            @click.stop
          >
            <UBadge color="neutral" variant="outline" size="xs">Reproduced</UBadge>
          </NuxtLink>
          <span class="tabular-nums" title="Failure rate">{{ Math.round(test.failureRate * 100) }}% fail</span>
          <QuarantineDismissButton
            v-if="canQuarantine && proposals.has(test.testCaseId)"
            :project-id="projectId"
            :test-case-id="test.testCaseId"
            proposal="quarantine"
            @dismissed="loadProposals"
          />
          <span
            v-if="quarantined.has(test.testCaseId)"
            class="inline-flex"
            data-testid="flaky-quarantined"
            data-tour-part="quarantine"
          >
            <QuarantinedChip />
          </span>
          <CoverageLossPopover
            v-else-if="canQuarantine"
            :project-id="projectId"
            :project-name="projectName"
            :test-case-ids="[test.testCaseId]"
            :active="coverageActive"
          >
            <UButton
              size="xs"
              variant="outline"
              color="warning"
              icon="i-lucide-shield-alert"
              :loading="quarantiningId === test.testCaseId"
              :disabled="bulkBusy"
              data-tour="flaky-test-quarantine"
              data-tour-part="quarantine"
              @click="quarantineTest(test)"
            >
              Quarantine
            </UButton>
          </CoverageLossPopover>
        </template>

        <template #subline>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            <span
              v-if="proposals.has(test.testCaseId)"
              :title="proposals.get(test.testCaseId)!.reasons.join('\n')"
              data-testid="flaky-quarantine-proposed"
            >
              Proposed for quarantine
            </span>
            <NuxtLink
              v-if="topSuspects.get(test.testCaseId)?.suspect"
              :to="suspectLink(test.testCaseId, topSuspects.get(test.testCaseId)!.suspect!.id)"
              class="min-w-0 break-words underline decoration-dotted underline-offset-2 hover:decoration-solid"
              :title="topSuspects.get(test.testCaseId)!.suspect!.sentence"
              data-testid="flaky-top-suspect"
              data-tour-part="top-suspect"
              @click.stop
            >
              Top suspect: {{ topSuspects.get(test.testCaseId)!.suspect!.label }} ·
              <span class="tabular-nums"
                >{{ topSuspects.get(test.testCaseId)!.suspect!.counts.failuresWith }}/{{
                  topSuspects.get(test.testCaseId)!.suspect!.counts.failures
                }}
                failures</span
              >
            </NuxtLink>
            <TagBadge v-if="test.rootCause" :text="test.rootCause" :color="rootCauseColor(test.rootCause)" />
            <span v-if="test.retryPassRuns" class="tabular-nums">
              {{ test.retryPassRuns }} retry pass{{ test.retryPassRuns === 1 ? '' : 'es' }}
            </span>
            <span v-if="test.alternations >= 2" class="tabular-nums">{{ test.alternations }} flips</span>
            <span v-if="test.lastFlakeAt">Last flake <ClientDate :date="test.lastFlakeAt" relative /></span>
          </div>
        </template>
      </TestRow>
    </div>

    <p v-if="!loading && filteredTests.length === 0" class="text-sm text-gray-500 py-4 text-center">
      <template v-if="filtering && tests?.length">No flaky test matches the filters.</template>
      <template v-else>No flaky tests detected in the last {{ runsWindow }} runs.</template>
    </p>

    <div v-if="verifiedFixed.length" class="mt-4 space-y-1.5" data-testid="flaky-verified-fixed">
      <p class="text-xs text-muted inline-flex items-center gap-1">
        <UIcon name="i-lucide-badge-check" class="size-3.5 text-success" />
        Verified fixed: off the ranking until they retry-pass again
      </p>
      <ul class="rounded-lg border border-default divide-y divide-default">
        <li
          v-for="test in verifiedFixed"
          :key="test.testCaseId"
          class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2"
          data-testid="flaky-verified-row"
        >
          <NuxtLink
            :to="`/test-cases/${test.testCaseId}?tab=flakiness`"
            class="min-w-0 text-sm font-medium text-highlighted hover:underline break-words"
          >
            {{ test.title }}
          </NuxtLink>
          <span class="min-w-0 text-xs text-muted font-mono truncate">{{ test.filePath }}</span>
          <span class="flex-1" />
          <UBadge
            color="success"
            variant="soft"
            size="xs"
            :title="`Flake Lab verified the fix ${formatRelativeTime(test.verifiedFix.verifiedAt)}`"
            data-testid="flaky-verified-badge"
          >
            Verified fixed{{ test.verifiedFix.commit ? ` on ${test.verifiedFix.commit.slice(0, 7)}` : '' }}
          </UBadge>
          <span class="text-xs text-muted tabular-nums">
            {{ test.retryPassRuns }} retry pass{{ test.retryPassRuns === 1 ? '' : 'es' }} before it
          </span>
        </li>
      </ul>
    </div>
  </UCard>
</template>
