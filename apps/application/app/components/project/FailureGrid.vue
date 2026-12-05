<script setup lang="ts">
/**
 * The project's failing tests by its last runs: a row per test that failed or passed only on a retry, a column per
 * run, oldest on the left, each square the test's outcome in that run. A failure scattered across rows and runs reads
 * as flakiness; a full column, as a run that broke for every test. The bar over a column counts the rows that failed
 * in it. A square opens the test in its run; a row's name opens the test, a column's bar the run.
 */
import type { FailureGrid, FailureGridRun, FailureGridTest } from '#shared/handlers/failure-grid';
import type { HistoryOutcome } from '#shared/notification-events';
import { formatTestSearchValue } from '#shared/test-search';
import { projectRunScopeQuery, type ProjectRunScope } from '#shared/project-run-scope';

const props = defineProps<{
  projectId: string | number;
  /** The project page's run scope: the grid reads its runs. */
  scope?: ProjectRunScope | null;
}>();

const emit = defineEmits<{ count: [total: number] }>();

const runsWindow = useViewState('failures:grid-runs-window', () => 30);

const {
  data: grid,
  status,
  refresh,
} = await useFetch(
  () => {
    const params = new URLSearchParams({
      runs: String(runsWindow.value),
      ...(props.scope ? projectRunScopeQuery(props.scope) : {}),
    });
    return `/api/projects/${props.projectId}/failure-grid?${params.toString()}`;
  },
  { lazy: true, server: false, transform: (r: FailureGrid) => r },
);
useRunStream(() => refresh());
usePageReload(() => refresh());
// The server renders before the client-only fetch starts (`idle`), so idle reads as loading too.
const loading = computed(() => status.value === 'idle' || status.value === 'pending');
watch(grid, (value) => emit('count', value?.tests.length ?? 0));

const OUTCOME_WORDS: Record<NonNullable<HistoryOutcome>, string> = {
  failed: 'failed',
  flaky: 'flaky, passed on a retry',
  passed: 'passed',
  skipped: 'skipped',
  didnotrun: 'did not run',
  interrupted: 'interrupted',
};

/** The tallest column bar, in pixels, for a run where every row failed. */
const BAR_HEIGHT = 24;

function runLabel(run: FailureGridRun): string {
  const when = new Date(run.startTime).toLocaleString();
  const rows = grid.value?.tests.length ?? 0;
  return `Run #${run.id}, ${when}${run.branch ? `, ${run.branch}` : ''}: ${run.failedTests} of ${rows} failed`;
}

function cellLabel(test: FailureGridTest, run: FailureGridRun, outcome: HistoryOutcome): string {
  return `${test.title} in run #${run.id}: ${outcome ? OUTCOME_WORDS[outcome] : 'not run'}`;
}

function testInRunPath(test: FailureGridTest, run: FailureGridRun): string {
  return `/test-runs/${run.id}?search=${encodeURIComponent(formatTestSearchValue(test.title))}`;
}

function barHeight(run: FailureGridRun): string {
  const rows = grid.value?.tests.length ?? 0;
  if (rows === 0 || run.failedTests === 0) return '2px';
  return `${Math.max(3, Math.round((run.failedTests / rows) * BAR_HEIGHT))}px`;
}

function testSummary(test: FailureGridTest): string {
  const parts: string[] = [];
  if (test.failedRuns > 0) parts.push(`${test.failedRuns} failed`);
  if (test.flakyRuns > 0) parts.push(`${test.flakyRuns} flaky`);
  return parts.join(', ');
}

const LEGEND_ORDER: NonNullable<HistoryOutcome>[] = [
  'passed',
  'failed',
  'flaky',
  'skipped',
  'didnotrun',
  'interrupted',
];

/** The outcomes the grid shows, in the palette's colors, and the empty square when a run left a test out. */
const legend = computed(() => {
  const shown = new Set(grid.value?.tests.flatMap((t) => t.outcomes) ?? []);
  const items = LEGEND_ORDER.filter((outcome) => shown.has(outcome)).map((outcome) => ({
    color: statusPalette(outcome).color,
    label: OUTCOME_WORDS[outcome].replace(/^./, (c) => c.toUpperCase()).replace(/, .*$/, ''),
  }));
  return shown.has(null) ? [...items, { color: 'transparent', label: 'Not in the run (dashed)' }] : items;
});
</script>

<template>
  <UCard data-shot="failure-grid">
    <template #header>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <p class="text-sm text-muted inline-flex items-center gap-1">
          The tests that failed in the most of the last runs, one column per run, oldest on the left
          <HelpHint topic="project.failure-grid" />
        </p>
        <USelect
          v-model="runsWindow"
          :items="[
            { label: 'Last 30 runs', value: 30 },
            { label: 'Last 50 runs', value: 50 },
            { label: 'Last 100 runs', value: 100 },
          ]"
          size="xs"
          class="w-36"
          aria-label="Runs in the grid"
        />
      </div>
    </template>

    <LoadingState v-if="loading && !grid" text="Loading the grid…" />

    <EmptyState
      v-else-if="!grid?.tests.length"
      icon="i-lucide-grid-3x3"
      :text="
        grid?.runs.length
          ? `No test failed or passed only on a retry in the last ${grid.runs.length} runs.`
          : 'No finished run matches the filters.'
      "
    />

    <div v-else class="overflow-x-auto -mx-1 px-1" data-testid="failure-grid">
      <table class="border-separate border-spacing-0.5 text-xs">
        <caption class="sr-only">
          Each test's outcome in each of the last
          {{
            grid.runs.length
          }}
          runs, oldest first
        </caption>
        <thead>
          <tr>
            <th scope="col" class="sticky left-0 z-10 bg-default text-left font-medium text-muted align-bottom pr-2">
              Test
            </th>
            <th v-for="run in grid.runs" :key="run.id" scope="col" class="p-0 align-bottom">
              <NuxtLink
                :to="`/test-runs/${run.id}`"
                :title="runLabel(run)"
                :aria-label="runLabel(run)"
                class="flex h-7 w-3.5 items-end rounded-sm hover:bg-elevated outline-none focus-visible:outline-2 focus-visible:outline-primary"
              >
                <span
                  class="block w-full rounded-sm"
                  :class="run.failedTests > 0 ? statusPalette('failed').bg : 'bg-accented'"
                  :style="{ height: barHeight(run) }"
                />
              </NuxtLink>
            </th>
            <th scope="col" class="text-left font-medium text-muted align-bottom pl-2 whitespace-nowrap">Runs</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="test in grid.tests" :key="test.testCaseId" data-testid="failure-grid-row">
            <th scope="row" class="sticky left-0 z-10 bg-default text-left font-normal pr-2">
              <NuxtLink
                :to="`/test-cases/${test.testCaseId}`"
                :title="`${test.title} (${test.filePath})`"
                class="block max-w-40 truncate sm:max-w-72 hover:underline"
              >
                {{ test.title }}
              </NuxtLink>
            </th>
            <td v-for="(outcome, column) in test.outcomes" :key="grid.runs[column]!.id" class="p-0">
              <NuxtLink
                v-if="outcome"
                :to="testInRunPath(test, grid.runs[column]!)"
                :title="cellLabel(test, grid.runs[column]!, outcome)"
                :aria-label="cellLabel(test, grid.runs[column]!, outcome)"
                tabindex="-1"
                class="block size-3.5 rounded-sm hover:opacity-80"
                :class="statusPalette(outcome).bg"
              />
              <span
                v-else
                :title="cellLabel(test, grid.runs[column]!, outcome)"
                class="block size-3.5 rounded-sm border border-dashed border-default"
              />
            </td>
            <td class="pl-2 whitespace-nowrap tabular-nums text-muted">{{ testSummary(test) }}</td>
          </tr>
        </tbody>
      </table>
      <ChartLegend :items="legend" dense class="mt-3" />
    </div>
  </UCard>
</template>
