<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import type { SortingState } from '@tanstack/vue-table';
import type {
  ProjectWithStats,
  ProjectWithTestRuns,
  TestRunSummary,
  PerformanceTrendPoint,
  SlowTest,
  FlakyTest,
  MarkersResponse,
} from '~~/types/api';
import { drillQueryKey, parseDrillQuery, type DrillScope } from '~/utils/analytics-drilldown';
import { projectRunScopeQuery, runInProjectScope, type ProjectRunScope } from '#shared/project-run-scope';
import { joinOwnRuns, listsRun, ownRunMark } from '~/utils/own-run-mark';
import { ranToItsEnd } from '#shared/project-health';
import { markerInEnvironmentFilter } from '#shared/marker-environments';
import { passRatePercent } from '#shared/utils/pass-rate';
import { compareOrder } from '~/utils/run-compare';
import { refetchKeeping } from '~/utils/refetch-keeping';
import { sortRows, type SortValue } from '~/utils/table-sort';
import type { ProjectHeaderTarget } from '~/components/project/ProjectHeader.vue';
import { COVERAGE_VIEW_KEYS } from '~/utils/coverage-tab';
import type { CiDispatchView } from '#shared/ci-dispatches';
import type { RunWhat } from '~/composables/useRunPlace';
import { projectMenuPageHidden, projectTabHidden } from '~/utils/project-tabs';
import {
  PROJECT_FAILURE_VIEWS,
  PROJECT_MENU_PAGES,
  PROJECT_TABS,
  type ProjectFailureView,
  type ProjectTabValue,
} from '#shared/app-places';

const route = useRoute();
const router = useRouter();
const projectId = route.params.id as string;

// === FILTERS (persisted per project) ===
const filters = useProjectFilters(projectId);

// === RUN SCOPE ===
// The filters as the run scope every tab that reads run history follows: the
// header and the runs table and chart, which the project's own request reads
// within it, and the catalog, the failures, the Flake Lab and the performance
// tab on the server.
const runScope = computed<ProjectRunScope>(() => ({
  environments: filters.value.environments,
  allEnvironments: !!filters.value.allEnvironments,
  branches: filters.value.branches,
  allBranches: !!filters.value.allBranches,
  fullRunsOnly: filters.value.fullRunsOnly,
}));
const runScopeQuery = computed(() => projectRunScopeQuery(runScope.value));

// === MAIN PROJECT DATA ===
// Its newest runs within the scope (`testRuns`), and the newest runs of any scope (`unscopedRuns`).
const { data: project, error: projectError } = await useFetch<ProjectWithTestRuns>(`/api/projects/${projectId}`, {
  query: runScopeQuery,
});
if (projectError.value) showPageLoadError(projectError.value, 'project');
// Every later read of the project keeps the one the page shows when it fails.
const refresh = refetchKeeping(project, () =>
  $fetch<ProjectWithTestRuns>(`/api/projects/${projectId}`, { query: runScopeQuery.value }),
);
provideExternalIdUrl(() => project.value?.externalIdUrl);
provideTestManagementKeys(() => project.value?.id);

useHead(computed(() => ({ title: `${project.value?.label || project.value?.name || 'Project'} — Piwi` })));

const toast = useToast();

const { can } = useAuth();
// Project-level capability states gate the bell, the Quarantine segment, the
// Coverage tab and the Timeline's add-marker control.
const { isHidden: projCapHidden } = await useProjectCapabilities(Number(projectId));

// The run button: the project's whole suite, or its tests carrying the tags picked in the dialog, on its default
// branch, which only CI runs. A dispatch sent from it shows at once among the runs list's waiting rows.
const machine = await useRunOnMyMachine(Number(projectId));
const sentDispatch = shallowRef<CiDispatchView | null>(null);
const runPlace = await useRunPlace({
  projectId: Number(projectId),
  machine,
  whats: (): RunWhat[] => [
    { key: 'suite', label: 'The whole suite', wholeSuite: true, app: null, ci: { source: {} } },
    { key: 'tags', label: 'Tests tagged…', app: null, ci: { source: { tags: [] } } },
  ],
  prefersCi: () => true,
  onDispatched: (dispatch) => (sentDispatch.value = dispatch),
});

// *Quality report*: this project as a quality report over the last 30 days, the project page's own window.
const reportOpen = ref(false);
const reportQuery = computed(() => ({ projects: String(projectId), period: 'last-30d' }));
// *Schedule…*: a report schedule over this project.
const scheduleOpen = ref(false);
const runtimeConfig = useRuntimeConfig();
const { isDesktop, openReport } = useDesktopReportLink();
// What the viewer may do on this project; the server checks each route's permission.
const canEditSettings = computed(() => can('project:manage', projectId));
const canDeleteRuns = computed(() => can('run:delete', projectId));
const canDeleteProject = computed(() => can('project:delete', projectId));
// Importing runs from a blob report or a trace is an instance permission.
const canImport = computed(() => can('storage:manage'));
const canScheduleReport = computed(() => can('report:write', projectId));

const showDeleteProjectModal = ref(false);
/** The project list the sidebar and the projects page show (`useFetch` key `projects`). */
const { data: projectList } = useNuxtData<ProjectWithStats[]>('projects');
const deleteProjectConfirmInput = ref('');
const deleteProjectConfirmValid = computed(() => deleteProjectConfirmInput.value === project.value?.name);
const {
  deleting: deletingProject,
  progress: deletionProgress,
  elapsedMs: deletionElapsedMs,
  deleteProject,
} = useProjectDeletion(projectId);

async function handleDeleteProject() {
  if (!deleteProjectConfirmValid.value || deletingProject.value) return;
  try {
    await deleteProject();
    toast.add({ title: 'Project deleted', color: 'success' });
    // The sidebar's project list drops it at once, with nothing to read.
    if (projectList.value) projectList.value = projectList.value.filter((p) => p.id !== Number(projectId));
    await router.push('/');
  } catch (error: unknown) {
    const message =
      error && typeof error === 'object' && 'data' in error ? (error.data as { message?: string })?.message : undefined;
    toast.add({ title: 'Delete failed', description: message || 'An error occurred', color: 'error' });
  }
}

// === DRILL-DOWN FROM ANALYTICS ===
// A number on a dashboard links here with its scope: the filters and branch
// policy it names replace the saved ones, and its period narrows the runs
// table and chart until cleared.
function viewerTimeZone(): string {
  const tz = activeLocalePrefs().timeZone;
  return tz === 'auto' ? Intl.DateTimeFormat().resolvedOptions().timeZone : tz;
}
const drill = ref<DrillScope | null>(null);
function readDrill() {
  const parsed = parseDrillQuery(route.query as Record<string, unknown>, {
    now: Date.now(),
    timeZone: import.meta.client ? viewerTimeZone() : 'UTC',
    markers: markers.value,
  });
  drill.value = parsed;
  if (parsed) {
    filters.value = {
      environments: parsed.environments,
      allEnvironments: parsed.allEnvironments,
      branches: parsed.branches,
      fullRunsOnly: parsed.fullRunsOnly,
      allBranches: parsed.branches.length === 0 && !parsed.defaultBranchOnly,
    };
  }
}
function clearDrill() {
  drill.value = null;
  const { source: _s, period: _p, tz: _t, status: _st, allBranches: _a, allEnvironments: _ae, ...rest } = route.query;
  router.replace({ query: rest });
}
/** The branch the filters read with no branch picked: the project's setting, else its most common run branch. */
const defaultBranch = computed(
  () => project.value?.effectiveDefaultBranch || project.value?.defaultBranch?.trim() || 'main',
);
/** The environment the filters read with no environment picked, when the project has one: else every environment. */
const defaultEnvironment = computed(() => project.value?.effectiveDefaultEnvironment ?? null);
const defaultEnvironmentKey = computed(() => defaultEnvironment.value?.key ?? null);
const drillText = computed(() => drill.value?.period?.label ?? null);

/** A run as the filters read it: a run of a list, or of `unscopedRuns`. */
interface ScopedRun {
  startTime: string | Date;
  environment?: string | null;
  /** The key of the environment the run's label resolves to, as the server read it; null for none. */
  environmentKey?: string | null;
  branch?: string | null;
  isFullRun?: boolean;
  metadata?: { scm?: { branch?: string | null } } | null;
  /** The viewer's own run, which the runs list shows whatever the partial-run and branch filters say. */
  mine?: true;
}

// A run's branch reads the scalar column, falling back to the SCM metadata for
// runs reported before the branch column existed.
function runBranch(run: { branch?: string | null; metadata?: { scm?: { branch?: string | null } } | null }) {
  return run.branch ?? run.metadata?.scm?.branch ?? null;
}

/** The newest runs of any scope: what the filters offer, and the runs they hide. */
const recentRuns = computed<ScopedRun[]>(() => project.value?.unscopedRuns ?? project.value?.testRuns ?? []);

// The project's environments: the filter offers them by key, shown by name, with the labels of recent runs none takes.
const { environments: projectEnvironments, forLabel: environmentForLabel } = useProjectEnvironments(projectId);

const environmentFilterChoices = computed(() =>
  environmentFilterItems({
    environments: projectEnvironments.value,
    labels: recentRuns.value.map((run) => run.environment),
    selected: filters.value.environments,
  }),
);

/**
 * The key of the environment a run's label resolves to, which the filter matches like the label: the one the run was
 * read with, else the one the project's environments name.
 */
function environmentKeyOf(run: { environment?: string | null; environmentKey?: string | null }): string | null {
  if (run.environmentKey !== undefined) return run.environmentKey;
  return environmentForLabel(run.environment)?.key ?? null;
}

/**
 * A run's environment as the runs list shows it: its environment's name, else its label. The name the run was read
 * with comes first, so the server renders the list as the browser does.
 */
function environmentNameOf(run: { environment?: string | null; environmentName?: string | null }): string | null {
  if (run.environmentName !== undefined) return run.environmentName ?? run.environment ?? null;
  return environmentForLabel(run.environment)?.name ?? run.environment ?? null;
}

const availableBranches = computed(() => {
  const branches = new Set<string>();
  for (const run of recentRuns.value) {
    const b = runBranch(run);
    if (b) branches.add(b);
  }
  return [...branches].sort();
});

function inScope(run: ScopedRun, scope: ProjectRunScope = runScope.value): boolean {
  return runInProjectScope(
    {
      environment: run.environment,
      environmentKey: environmentKeyOf(run),
      branch: runBranch(run),
      isFullRun: run.isFullRun,
    },
    scope,
    defaultBranch.value,
    defaultEnvironmentKey.value,
  );
}

/** A run as the own-run rule reads it, its branch read as the filters read it. */
function listedRun(run: ScopedRun) {
  return {
    environment: run.environment,
    environmentKey: environmentKeyOf(run),
    branch: runBranch(run),
    isFullRun: run.isFullRun,
    mine: run.mine,
  };
}

/** Whether the runs list shows a run: in the scope, or the viewer's own in its environments. */
function inRunsList(run: ScopedRun): boolean {
  return listsRun(listedRun(run), runScope.value, defaultBranch.value, defaultEnvironmentKey.value);
}

/** Why the runs list shows an own run the filters leave out ("Yours · partial run"), else null. */
function ownMark(run: ScopedRun): string | null {
  return ownRunMark(listedRun(run), runScope.value, defaultBranch.value, defaultEnvironmentKey.value);
}

/** The drill-down period from Analytics, which narrows the runs table and chart only. */
function inDrillPeriod(run: Pick<ScopedRun, 'startTime'>): boolean {
  const period = drill.value?.period;
  if (!period) return true;
  const t = new Date(run.startTime).getTime();
  return t >= period.from && t < period.to;
}

// The server lists the newest runs within the scope, which the chart and the figures read.
const scopedRuns = computed(() => project.value?.testRuns ?? []);
const filteredRuns = computed(() => scopedRuns.value.filter(inDrillPeriod));
// The runs list adds the viewer's own runs the partial-run or branch filter leaves out, in date order.
const listedRuns = computed(() =>
  joinOwnRuns(filteredRuns.value, (project.value?.ownRuns ?? []).filter(inDrillPeriod)),
);

// The tab on screen: `?tab=` picks it, and the address follows it.
const activeTab = ref<TabValue>('runs');

// === RUNS TAB: kept runs ===
// Kept runs are mostly old, past the recent window the project loads, so the
// "Kept runs only" view reads them from their own endpoint, in the server
// render: the toggle sits in the Filters block, which would grow once they come.
const keptOnly = useViewState('runs:kept-only', () => false);
const { data: keptRunsData, refresh: refreshKeptRuns } = useFetch<{ items: TestRunSummary[]; total: number }>(
  `/api/projects/${projectId}/kept-runs`,
  { lazy: true, default: () => ({ items: [], total: 0 }) },
);
/**
 * The Filters block holds Kept runs only while the project keeps a run or while
 * it is on, so it can always be turned off. Off the Runs tab, which alone reads
 * it, the toggle keeps its room but hides, so switching tabs moves nothing.
 */
const keptOnlyShown = computed(() => keptRunsData.value.total > 0 || keptOnly.value);
const filteredKeptRuns = computed(() =>
  (keptRunsData.value?.items ?? []).filter((run) => inRunsList(run) && inDrillPeriod(run)),
);
const tableRuns = computed(() => (keptOnly.value ? filteredKeptRuns.value : listedRuns.value));

function resetFilters(): void {
  filters.value = defaultProjectFilters();
  keptOnly.value = false;
}

const filtersActive = computed(
  () =>
    filters.value.environments.length > 0 ||
    (!!defaultEnvironment.value && !!filters.value.allEnvironments) ||
    filters.value.branches.length > 0 ||
    !!filters.value.allBranches ||
    !filters.value.fullRunsOnly ||
    (keptOnly.value && activeTab.value === 'runs'),
);

// The table shows one page of runs at a time, so the page's HTML and its
// hydration stay the same size however many runs are loaded; the chart above it
// draws them all. The sort reads every run before the page is cut, and the
// table and the mobile cards show the same page.
const RUNS_PAGE_SIZE = 25;
const runsPage = useViewState('runs:page', () => 1);
const runsSorting = useViewState<SortingState>('runs:sorting', () => []);
/** What each sortable column of the runs table sorts by. */
const RUN_SORT_VALUES: Record<string, (run: TestRunSummary) => SortValue> = {
  id: (run) => run.id,
  status: (run) => run.status,
  startTime: (run) => new Date(run.startTime).getTime(),
  environment: (run) => run.environment,
  duration: (run) => run.duration,
};
const sortedRuns = computed(() => sortRows(tableRuns.value, runsSorting.value, RUN_SORT_VALUES));
// A running run's row shows its latest tally as it comes, with no read of the project.
const liveRow = useLiveRunProgress();
const pagedRuns = computed(() =>
  sortedRuns.value.slice((runsPage.value - 1) * RUNS_PAGE_SIZE, runsPage.value * RUNS_PAGE_SIZE).map(liveRow),
);
// A new sort starts from its first page.
watch(runsSorting, () => (runsPage.value = 1), { deep: true });
const runsPageCount = computed(() => Math.max(1, Math.ceil(tableRuns.value.length / RUNS_PAGE_SIZE)));
/** "Runs 1–25 of 64": the rows of the page on screen, beside the pages. */
const runsRange = computed(() => {
  const total = tableRuns.value.length;
  const first = (runsPage.value - 1) * RUNS_PAGE_SIZE + 1;
  const last = Math.min(total, runsPage.value * RUNS_PAGE_SIZE);
  return `Runs ${first}–${last} of ${total}`;
});
// A narrower filter (or a deleted run) can leave the page past the last one.
watch(tableRuns, (rows) => {
  const last = Math.max(1, Math.ceil(rows.length / RUNS_PAGE_SIZE));
  if (runsPage.value > last) runsPage.value = last;
});

// Runs the other filters keep but "Full runs only", the default-branch or the
// default-environment reading hides — all are on by default, so without a note
// those runs look missing. The viewer's own runs are listed all the same, and
// not counted.
const hiddenRuns = computed(() => {
  const runs: ScopedRun[] = (keptOnly.value ? keptRunsData.value?.items : recentRuns.value) ?? [];
  const scope = runScope.value;
  const withPartialRuns = { ...scope, fullRunsOnly: false };
  const withAllBranches = { ...scope, allBranches: true };
  const withAllEnvironments = { ...scope, allEnvironments: true };
  const readsDefaultEnvironment =
    !!defaultEnvironmentKey.value && scope.environments.length === 0 && !scope.allEnvironments;
  let partial = 0;
  let otherBranches = 0;
  let otherEnvironments = 0;
  for (const run of runs) {
    if (!inDrillPeriod(run) || inRunsList(run)) continue;
    if (scope.fullRunsOnly && inScope(run, withPartialRuns)) partial++;
    else if (scope.branches.length === 0 && !scope.allBranches && inScope(run, withAllBranches)) otherBranches++;
    else if (readsDefaultEnvironment && inScope(run, withAllEnvironments)) otherEnvironments++;
  }
  return { partial, otherBranches, otherEnvironments };
});

function includePartialRuns(): void {
  filters.value = { ...filters.value, fullRunsOnly: false };
}

function showAllBranches(): void {
  filters.value = { ...filters.value, allBranches: true };
}

function showAllEnvironments(): void {
  filters.value = { ...filters.value, allEnvironments: true };
}

const filtersSummary = computed(() => {
  const hidden: string[] = [];
  if (hiddenRuns.value.otherEnvironments > 0)
    hidden.push(hiddenRunsPhrase(hiddenRuns.value.otherEnvironments, 'other-environments'));
  if (hiddenRuns.value.otherBranches > 0)
    hidden.push(hiddenRunsPhrase(hiddenRuns.value.otherBranches, 'other-branches'));
  if (hiddenRuns.value.partial > 0) hidden.push(hiddenRunsPhrase(hiddenRuns.value.partial, 'partial'));
  if (drill.value) hidden.push(drillText.value ? `from Analytics: ${drillText.value}` : 'from Analytics');
  return filterBarSummary(filters.value, {
    environments: environmentFilterChoices.value.length > 0,
    environmentLabel: (value) => environmentFilterLabel(value, projectEnvironments.value),
    environmentPolicy: !!defaultEnvironment.value,
    defaultEnvironment: defaultEnvironment.value?.name ?? null,
    branches: availableBranches.value.length > 0,
    // As the bar: the policy reads only once a run is off the default branch.
    branchPolicy: availableBranches.value.some((branch) => branch !== defaultBranch.value),
    defaultBranch: defaultBranch.value,
    extra: keptOnly.value && activeTab.value === 'runs' ? ['kept runs only'] : [],
    hidden,
  });
});

const keepRunId = ref<number | null>(null);
const isKeepOpen = ref(false);
const { release: releaseKeep, canRelease } = useRunKeep();

async function refreshAfterKeepChange() {
  await Promise.all([refresh(), refreshKeptRuns()]);
}

// === HEADER FIGURES ===
// Within the filters: the latest run and the pass rate come from the runs
// already loaded; the open clusters and flaky counts come from the same
// endpoints the Failures tab reads, fetched lazily so they never block the
// first paint. The quarantine is the project's, whatever the filters.
const PASS_RATE_RUNS = 20;
const newestFirst = (a: TestRunSummary, b: TestRunSummary) =>
  new Date(b.startTime).getTime() - new Date(a.startTime).getTime();

// A run in progress, interrupted or cancelled has no outcome: the latest run is the newest one that ran to its end,
// else the newest of any status, and the pass rate reads the runs that ran to their end only.
const endedRuns = computed(() => scopedRuns.value.filter((run) => ranToItsEnd(run.status)).sort(newestFirst));
const latestRun = computed(() => endedRuns.value[0] ?? [...scopedRuns.value].sort(newestFirst)[0] ?? null);

const passRateRuns = computed(() => endedRuns.value.slice(0, PASS_RATE_RUNS));
const passRate = computed(() => {
  let passed = 0;
  let failed = 0;
  for (const r of passRateRuns.value) {
    passed += r.passedTests;
    failed += r.failedTests;
  }
  return passRatePercent({ passed, failed });
});

const {
  data: clustersCount,
  status: clustersCountStatus,
  refresh: refreshClustersCount,
} = await useFetch(`/api/projects/${projectId}/failure-clusters`, {
  lazy: true,
  server: false,
  query: runScopeQuery,
  default: () => ({ total: 0, open: 0 }),
  transform: (r: { items: Array<{ status?: string | null }> }) => ({
    total: r.items.length,
    open: r.items.filter((c) => (c.status ?? 'open') === 'open').length,
  }),
});

const {
  data: flakyCount,
  status: flakyCountStatus,
  refresh: refreshFlakyCount,
} = await useFetch(`/api/projects/${projectId}/flaky-tests`, {
  lazy: true,
  server: false,
  query: computed(() => ({ runs: 50, enrich: 'false', ...runScopeQuery.value })),
  default: () => 0,
  transform: (r: { items: FlakyTest[] }) => r.items.length,
});

const {
  data: quarantineCount,
  status: quarantineCountStatus,
  refresh: refreshQuarantineCount,
} = await useFetch(`/api/projects/${projectId}/quarantine?candidates=false`, {
  lazy: true,
  server: false,
  default: () => 0,
  transform: (r: { debt?: { active?: number } }) => r.debt?.active ?? 0,
});

// The counts read as loading until each has answered once; a later refresh keeps the last figures.
const failureCountsReady = ref(false);
watchEffect(() => {
  const settled = (status: string) => status === 'success' || status === 'error';
  if ([clustersCountStatus.value, flakyCountStatus.value, quarantineCountStatus.value].every(settled))
    failureCountsReady.value = true;
});
const headerFailures = computed(() =>
  failureCountsReady.value
    ? {
        openClusters: clustersCount.value.open,
        flaky: flakyCount.value ?? 0,
        quarantined: projCapHidden('quarantine') ? null : (quarantineCount.value ?? 0),
      }
    : null,
);

// The catalog owns its fetch and emits its total for the Tests tab label.
const testCasesTotal = ref<number | null>(null);

function refreshFailureCounts() {
  return Promise.all([refreshClustersCount(), refreshFlakyCount(), refreshQuarantineCount()]);
}

useRunStream(() => Promise.all([refresh(), refreshFailureCounts()]));
// A read asked from outside the page (the assistant, once a proposal is applied): the project, its kept runs, its
// failure counts and its capability states; the open failures list adds its own.
usePageReload(() =>
  Promise.all([
    refresh(),
    refreshKeptRuns(),
    refreshFailureCounts(),
    refreshNuxtData(`capabilities-project-${projectId}`),
  ]),
);

// === TABS ===
type TabValue = ProjectTabValue;
const TABS: readonly TabValue[] = PROJECT_TABS.map((tab) => tab.value);

// Other ?tab= values (and the redirecting sub-routes) land on the tab that holds them.
const TAB_ALIASES: Record<string, TabValue> = {
  'test-runs': 'runs',
  compare: 'runs',
  timeline: 'runs',
  'test-cases': 'tests',
  'spec-health': 'tests',
  'failure-clusters': 'failures',
  'flaky-tests': 'failures',
  'failure-grid': 'failures',
  quarantine: 'failures',
  gaps: 'coverage',
  'ai-steps': 'performance',
  members: 'settings',
};

type FailureSegment = ProjectFailureView;
const ALIAS_SEGMENT: Record<string, FailureSegment> = {
  'failure-clusters': 'clusters',
  'flaky-tests': 'flaky',
  quarantine: 'quarantine',
  'failure-grid': 'by-run',
};

const failureSegment = useViewState<FailureSegment>('failures:segment', () => 'clusters');
// The tests the By run grid shows, once it has been opened; no count before.
const failureGridCount = ref<number | null>(null);

// The Quarantine segment follows the `quarantine` capability: a project that
// declined it loses the segment button, and a stale `?tab=quarantine` link falls
// back to Clusters.
const failureSegments = computed(() => {
  const counts: Record<FailureSegment, number | null> = {
    clusters: clustersCount.value.total,
    flaky: flakyCount.value ?? 0,
    quarantine: quarantineCount.value ?? 0,
    'by-run': failureGridCount.value,
  };
  return PROJECT_FAILURE_VIEWS.filter((view) => view.value !== 'quarantine' || !projCapHidden('quarantine')).map(
    (view) => ({ key: view.value, label: view.label, count: counts[view.value] }),
  );
});
watch(
  () => projCapHidden('quarantine'),
  (hidden) => {
    if (hidden && failureSegment.value === 'quarantine') failureSegment.value = 'clusters';
  },
  { immediate: true },
);

function resolveTab(raw: unknown): TabValue | null {
  if (typeof raw !== 'string') return null;
  if (TABS.includes(raw as TabValue)) return raw as TabValue;
  return TAB_ALIASES[raw] ?? null;
}

// A project that declined the capabilities a tab stands on (Flake Lab, Coverage)
// loses the tab, and a stale `?tab=` link to it falls back to Runs.
const tabHidden = (tab: TabValue) => projectTabHidden(tab, projCapHidden);
watch(
  () => tabHidden(activeTab.value),
  (hidden) => {
    if (hidden) activeTab.value = 'runs';
  },
  { immediate: true },
);

const initialTab = resolveTab(route.query.tab);
if (initialTab && !tabHidden(initialTab)) {
  activeTab.value = initialTab;
  if (typeof route.query.tab === 'string' && ALIAS_SEGMENT[route.query.tab])
    failureSegment.value = ALIAS_SEGMENT[route.query.tab]!;
}

// A link to this project from the page itself (the command palette's project
// tabs, an assistant answer) changes only the query, so the tab follows it:
// the tab it names, else Runs.
watch(
  () => route.query.tab,
  (raw) => {
    const tab = resolveTab(raw);
    activeTab.value = tab && !tabHidden(tab) ? tab : 'runs';
    if (typeof raw === 'string' && ALIAS_SEGMENT[raw]) failureSegment.value = ALIAS_SEGMENT[raw]!;
  },
);

// Reflect the active tab in the URL (replace, so tab switches don't stack history).
// A tab's own keys leave with it: the Settings section, the Coverage tab's view and the keys of its views.
const TAB_QUERY_KEYS: Partial<Record<TabValue, string[]>> = {
  settings: ['section'],
  coverage: ['view', ...Object.values(COVERAGE_VIEW_KEYS).flat()],
};
watch(activeTab, (tab) => {
  if (route.query.tab === tab) return;
  const patch: Record<string, string | undefined> = { tab };
  for (const [owner, keys] of Object.entries(TAB_QUERY_KEYS)) {
    if (owner !== tab) for (const key of keys) patch[key] = undefined;
  }
  void replaceQuery(router, patch);
});

// === RUNS TAB: waiting rows ===
// What no run has answered yet, above the runs whatever the filters: the list of kept runs, or of a period from
// Analytics, has none.
const { rows: waitingRows } = await useWaitingRuns(Number(projectId), {
  dispatches: () => !!project.value?.ciRerun?.enabled,
  requests: () => machine.shown.value,
  shown: () => activeTab.value === 'runs' && !keptOnly.value && !drill.value?.period,
  sent: () => sentDispatch.value,
});
// Whether waiting rows sit above the runs list: the table's headers then take a
// line above them, and the phone cards no inset of their own.
const waitingRowsShown = computed(() => !keptOnly.value && !drill.value?.period && waitingRows.value.length > 0);

// The page scrolls inside its own body; each tab keeps its position for when
// the user comes back to the project. From `lg` up the Runs tab fills the
// height left and its table scrolls instead, keeping its own position. A new
// page of runs starts at its top: the table's, and below `lg` the page's too
// when the runs card's top has scrolled out of view (its pages sit under it).
const scrollEl = ref<HTMLElement | null>(null);
useViewScroll(
  () => scrollEl.value,
  () => activeTab.value,
);
const runsTable = ref<{ $el?: HTMLElement } | null>(null);
const runsCard = ref<{ $el?: HTMLElement } | null>(null);
useViewScroll(() => runsTable.value?.$el, 'runs-list');
watch(runsPage, () => {
  runsTable.value?.$el?.scrollTo({ top: 0 });
  const card = runsCard.value?.$el;
  const scroller = scrollEl.value;
  if (card && scroller && card.getBoundingClientRect().top < scroller.getBoundingClientRect().top) {
    card.scrollIntoView({ block: 'start' });
  }
});

// Rewrite an old ?tab= alias to its canonical value once the page is interactive;
// `members` names a section of the Settings tab, so it keeps that section.
onMounted(() => {
  if (route.query.tab !== activeTab.value) {
    const section = route.query.tab === 'members' ? { section: 'members' } : {};
    void replaceQuery(router, { tab: activeTab.value, ...section }, { hash: route.hash });
  }
});

const failuresCount = computed(() => clustersCount.value.open + (flakyCount.value ?? 0) + (quarantineCount.value ?? 0));

/** The count a tab's label carries, for the tabs that show one. */
const tabCounts = computed<Partial<Record<TabValue, number>>>(() => ({
  runs: tableRuns.value.length,
  tests: testCasesTotal.value ?? undefined,
  failures: failuresCount.value > 0 ? failuresCount.value : undefined,
}));

const tabItems = computed(() =>
  PROJECT_TABS.filter((tab) => !tabHidden(tab.value)).map((tab) => {
    const count = tabCounts.value[tab.value];
    return { label: count === undefined ? tab.label : `${tab.label} (${count})`, icon: tab.icon, value: tab.value };
  }),
);

const tabNavItems = computed(() =>
  tabItems.value.map((item) => ({
    label: item.label,
    icon: item.icon,
    active: activeTab.value === item.value,
    'aria-current': activeTab.value === item.value ? ('true' as const) : undefined,
    onSelect: () => {
      activeTab.value = item.value;
    },
  })),
);

const tabSelectItems = computed(() => tabItems.value.map((t) => ({ label: t.label, value: t.value })));
const activeTabIcon = computed(() => tabItems.value.find((t) => t.value === activeTab.value)?.icon);

// A header figure links to the tab that holds it (Failures also selects the
// segment it belongs to).
function goToTab(tab: TabValue, segment?: FailureSegment) {
  if (segment) failureSegment.value = segment;
  activeTab.value = tab;
}

function openHeaderTarget(target: ProjectHeaderTarget) {
  goToTab('failures', target);
}

// === RUNS TAB: selection → compare or delete ===
const selectedRunIds = ref<number[]>([]);
const isRunSelected = (runId: number) => selectedRunIds.value.includes(runId);
// The header checkbox selects (or clears) the runs of the page on screen.
const allRunsSelected = computed(
  () => pagedRuns.value.length > 0 && pagedRuns.value.every((r) => selectedRunIds.value.includes(r.id)),
);
const someRunsSelected = computed(() => selectedRunIds.value.length > 0 && !allRunsSelected.value);

function toggleRunSelection(runId: number) {
  const idx = selectedRunIds.value.indexOf(runId);
  if (idx >= 0) selectedRunIds.value.splice(idx, 1);
  else selectedRunIds.value.push(runId);
}

function toggleAllRuns() {
  const page = new Set(pagedRuns.value.map((r) => r.id));
  selectedRunIds.value = allRunsSelected.value
    ? selectedRunIds.value.filter((id) => !page.has(id))
    : [...new Set([...selectedRunIds.value, ...page])];
}

// A filter that hides a selected run drops it from the selection, so a bulk
// delete only ever covers rows on screen.
watch(tableRuns, (rows) => {
  const visible = new Set(rows.map((r) => r.id));
  if (selectedRunIds.value.some((id) => !visible.has(id))) {
    selectedRunIds.value = selectedRunIds.value.filter((id) => visible.has(id));
  }
});

// === RUNS TAB: delete (one run from its menu, or the selection) ===
const runsToDelete = ref<TestRunSummary[]>([]);
const isDeleteRunsOpen = ref(false);

function openDeleteRuns(runs: TestRunSummary[]) {
  runsToDelete.value = runs;
  isDeleteRunsOpen.value = true;
}

function deleteSelectedRuns() {
  openDeleteRuns(tableRuns.value.filter((r) => selectedRunIds.value.includes(r.id)));
}

async function onRunsDeleted(runIds: number[]) {
  selectedRunIds.value = selectedRunIds.value.filter((id) => !runIds.includes(id));
  await Promise.all([refresh(), refreshKeptRuns()]);
}

// Compare opens the newer run's Changes tab (by start time, `compareOrder`) with the older run as its baseline.
function compareSelectedRuns() {
  if (selectedRunIds.value.length !== 2) return;
  const [a, b] = selectedRunIds.value.map((id) => tableRuns.value.find((run) => run.id === id));
  if (!a || !b) return;
  const { newer, older } = compareOrder(a, b);
  navigateTo(`/test-runs/${newer.id}?tab=changes&baseline=${older.id}`);
}

function scopeTooltip(run: TestRunSummary): string {
  if (run.isFullRun !== false) return 'Full run — the complete test suite ran';
  const parts: string[] = [];
  const grep = run.filterDetails?.grep?.trim();
  const grepInvert = run.filterDetails?.grepInvert?.trim();
  const files = run.filterDetails?.files;
  if (grep && grep !== '.*') parts.push(`grep: ${grep}`);
  if (grepInvert) parts.push(`grep-invert: ${grepInvert}`);
  if (files?.length) parts.push(`files: ${files.join(', ')}`);
  return parts.length
    ? `Partial run — ${parts.join(' · ')}`
    : 'Partial run — only part of the suite ran (a grep, file or line filter, --last-failed or --only-changed)';
}

const runsColumns: TableColumn<TestRunSummary>[] = [
  { accessorKey: 'select', header: 'Select' },
  { accessorKey: 'id', header: createSortHeader<TestRunSummary>('Run') },
  { accessorKey: 'status', header: createSortHeader<TestRunSummary>('Status') },
  { accessorKey: 'isFullRun', header: 'Scope' },
  { accessorKey: 'startTime', header: createSortHeader<TestRunSummary>('Started') },
  { accessorKey: 'environment', header: createSortHeader<TestRunSummary>('Environment') },
  { accessorKey: 'metadata', header: 'Branch / Commit' },
  { accessorKey: 'duration', header: createSortHeader<TestRunSummary>('Duration') },
  { id: 'actions', header: 'Actions' },
];

function openRun(runId: number) {
  navigateTo(`/test-runs/${runId}`);
}

/** A run's page as an href, under the base path the app is served at (`/demo/` in the demo). */
function runHref(runId: number): string {
  return router.resolve(`/test-runs/${runId}`).href;
}

/** A plain click on a run link routes in the app; a modified click opens it as the browser does. */
function onRunLinkClick(event: MouseEvent, runId: number) {
  if (isModifiedClick(event)) return;
  event.preventDefault();
  openRun(runId);
}

// The report links and the delete action share one row overflow menu, so the
// table fits without a horizontal scroll at 1280 px with the sidebar open.
function runMenuItems(run: TestRunSummary) {
  // In the desktop shell a `target="_blank"` menu link is inert, so open the
  // report through the shell instead (a window for viewable reports, a disk
  // save for a blob archive); on the web it stays a normal new-tab link.
  const items: Array<Record<string, unknown>> = (run.reports ?? []).map((report) =>
    isDesktop
      ? { label: report.label, icon: reportIcon(report.type), onSelect: () => openReport(report) }
      : {
          label: report.label,
          icon: reportIcon(report.type),
          to: fileApiUrl(report.path, null, runtimeConfig.app?.baseURL),
          target: '_blank',
        },
  );
  if (items.length) items.push({ type: 'separator' });
  if (!run.keptAt) {
    items.push({
      label: 'Keep forever…',
      icon: 'i-lucide-lock',
      onSelect: () => {
        keepRunId.value = run.id;
        isKeepOpen.value = true;
      },
    });
  } else if (canRelease(projectId)) {
    items.push({
      label: 'Release keep',
      icon: 'i-lucide-lock-open',
      onSelect: async () => {
        if (await releaseKeep(run.id)) await refreshAfterKeepChange();
      },
    });
  }
  // A kept run cannot be deleted until it is released.
  if (canDeleteRuns.value) {
    items.push({
      label: run.keptAt ? 'Delete run (release it first)' : 'Delete run',
      icon: 'i-lucide-trash-2',
      color: 'error',
      disabled: !!run.keptAt,
      onSelect: () => openDeleteRuns([run]),
    });
  }
  return items;
}

// === RUNS TAB: markers ===
const { data: markersData, refresh: refreshMarkers } = await useFetch<MarkersResponse>(
  `/api/projects/${projectId}/markers`,
  { default: () => ({ items: [] }) },
);
const markers = computed(() => markersData.value?.items ?? []);

// The drill-down period resolves in the viewer's zone, so it applies once mounted,
// and again only when the drill-down's own query keys change (a new link), not
// on any other change of the URL (a tab, a page of a list, a filter).
onMounted(readDrill);
watch(
  () => drillQueryKey(route.query as Record<string, unknown>),
  (drilled) => {
    if (drilled) readDrill();
  },
);

// A marker shows under the environments the page reads (those picked, else the default environment) through its
// environment's key or its label; one of every environment always shows.
const markerEnvironments = computed(() => {
  const scope = runScope.value;
  if (scope.environments.length > 0 || scope.allEnvironments || !defaultEnvironmentKey.value) return scope.environments;
  return [defaultEnvironmentKey.value];
});
const visibleMarkers = computed(() =>
  markers.value.filter((m) =>
    markerInEnvironmentFilter(
      m,
      markerEnvironments.value,
      (id) => projectEnvironments.value.find((environment) => environment.id === id)?.key,
    ),
  ),
);

const markersOpen = ref(false);
const focusMarkerIds = ref<number[] | null>(null);

function handleMarkerClick(ids: number[]) {
  focusMarkerIds.value = ids;
  markersOpen.value = true;
}

// `?marker=<id>[,<id>…]` (a marker line clicked on a test case's history chart)
// opens those markers in the panel, once.
onMounted(() => {
  const ids = String(route.query.marker ?? '')
    .split(',')
    .map(Number)
    .filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return;
  handleMarkerClick(ids);
  void replaceQuery(router, { marker: undefined });
});

// === PERFORMANCE TAB ===
const RUNS_WINDOW_OPTIONS = [
  { label: 'Last 20 runs', value: 20 },
  { label: 'Last 50 runs', value: 50 },
  { label: 'Last 100 runs', value: 100 },
  { label: 'Last 200 runs', value: 200 },
];
const perfRunsWindow = useViewState('performance:runs-window', () => 50);

const performanceData = ref<PerformanceTrendPoint[] | null>(null);
const performanceLoading = ref(false);
const slowTests = ref<SlowTest[] | null>(null);
const slowTestsError = ref(false);
const slowTestsLoading = ref(false);
const performanceInitialLoading = computed(() => performanceLoading.value && performanceData.value === null);

// Whether the project ships committed AI-step artifacts; the coverage card only
// appears when it does, so the check waits for the Performance tab.
const {
  data: hasAiSteps,
  status: aiStepsStatus,
  execute: checkAiSteps,
} = useFetch(`/api/projects/${projectId}/ai-steps?days=90`, {
  lazy: true,
  server: false,
  immediate: false,
  default: () => false,
  transform: (r: { artifacts?: unknown[] }) => (r.artifacts?.length ?? 0) > 0,
});

// The slowest tests follow the run scope, not the window, so they are read
// again only when the scope changes. Each read counts its requests, so an
// answer to an older window or scope never replaces a newer one.
let slowTestsScope: string | null = null;
let performanceRequest = 0;
let slowTestsRequest = 0;
watch(
  [activeTab, perfRunsWindow, runScopeQuery],
  async ([tab, runsWindow, scopeQuery]) => {
    if (tab !== 'performance') return;
    const scopeKey = JSON.stringify(scopeQuery);
    const readSlowTests = slowTestsScope !== scopeKey;
    performanceLoading.value = true;
    if (readSlowTests) slowTestsLoading.value = true;
    if (import.meta.server) return;
    if (aiStepsStatus.value === 'idle') void checkAiSteps();
    const performanceAsked = ++performanceRequest;
    const slowTestsAsked = readSlowTests ? ++slowTestsRequest : 0;
    if (readSlowTests) slowTestsScope = scopeKey;
    const perfRes = await $fetch<{ items: PerformanceTrendPoint[] }>(`/api/projects/${projectId}/performance`, {
      query: { runs: runsWindow, ...scopeQuery },
    }).catch((err) => {
      console.warn('[PerformanceTab] Failed to fetch performance trend:', err);
      return null;
    });
    if (performanceAsked === performanceRequest) {
      performanceData.value = perfRes?.items ?? null;
      performanceLoading.value = false;
    }
    if (readSlowTests) {
      slowTestsError.value = false;
      const slowRes = await $fetch<{ items: SlowTest[] }>(`/api/projects/${projectId}/slow-tests`, {
        query: scopeQuery,
      }).catch((err) => {
        if (slowTestsAsked === slowTestsRequest) slowTestsError.value = true;
        console.warn('[PerformanceTab] Failed to fetch slow tests:', err);
        return null;
      });
      if (slowTestsAsked === slowTestsRequest) {
        slowTests.value = slowRes?.items ?? null;
        slowTestsLoading.value = false;
      }
    }
  },
  { immediate: true },
);

const slowTestsColumns: TableColumn<SlowTest>[] = [
  { accessorKey: 'title', header: createSortHeader<SlowTest>('Test') },
  { accessorKey: 'avgDuration', header: createSortHeader<SlowTest>('Avg duration') },
  { accessorKey: 'maxDuration', header: createSortHeader<SlowTest>('Max') },
  { accessorKey: 'minDuration', header: createSortHeader<SlowTest>('Min') },
  { accessorKey: 'latestDuration', header: createSortHeader<SlowTest>('Latest') },
  { accessorKey: 'trend', header: createSortHeader<SlowTest>('Trend') },
  { accessorKey: 'runCount', header: createSortHeader<SlowTest>('Runs') },
];
const slowTestsSorting = useViewState<SortingState>('performance:slow-tests-sorting', () => []);

// Latest run seeds the slow-endpoints selector.
const slowEndpointsRunId = ref<number | null>(null);
watch(
  latestRun,
  (run) => {
    if (run && slowEndpointsRunId.value == null) slowEndpointsRunId.value = run.id;
  },
  { immediate: true },
);

// Clusters list refreshes after a suggested merge is approved.
const clustersRefreshKey = ref(0);

// === NAVBAR MORE MENU ===
const moreMenuItems = computed(() => {
  const items: {
    label: string;
    icon: string;
    color?: 'error';
    onSelect: () => void;
    to?: string;
    'data-tour'?: string;
  }[] = [];
  if (canEditSettings.value)
    items.push({ label: 'Edit', icon: 'i-lucide-pencil', onSelect: () => goToTab('settings') });
  for (const menuPage of PROJECT_MENU_PAGES) {
    if (projectMenuPageHidden(menuPage.path, projCapHidden)) continue;
    items.push({
      label: menuPage.label,
      icon: menuPage.icon,
      onSelect: () => navigateTo(`/projects/${projectId}/${menuPage.path}`),
    });
  }
  if (canScheduleReport.value && !projCapHidden('quality-reports'))
    items.push({
      label: 'Schedule a quality report…',
      icon: 'i-lucide-calendar-clock',
      'data-tour': 'project-schedule-report',
      onSelect: () => (scheduleOpen.value = true),
    });
  if (canDeleteProject.value)
    items.push({
      label: 'Delete',
      icon: 'i-lucide-trash-2',
      color: 'error',
      onSelect: () => {
        deleteProjectConfirmInput.value = '';
        showDeleteProjectModal.value = true;
      },
    });
  items.push({ label: 'Refresh', icon: 'i-lucide-refresh-cw', onSelect: () => refresh() });
  return items;
});
</script>

<template>
  <UDashboardPanel id="project-detail">
    <template #header>
      <UDashboardNavbar>
        <template #leading>
          <UDashboardSidebarCollapse />
          <BreadcrumbNav
            :items="[
              { label: 'Home', icon: 'i-lucide-house', to: '/' },
              { label: 'Projects', to: '/projects' },
              { label: project?.label || project?.name || 'Project' },
            ]"
          />
        </template>
        <template #right>
          <div class="flex items-center gap-1.5 shrink-0">
            <RunButton :place="runPlace" size="sm" />
            <RunDialog :place="runPlace" />
            <SubscribeBell
              v-if="!projCapHidden('notifications')"
              :project-id="parseInt(projectId)"
              :project-label="project?.label || project?.name"
              :known-branches="availableBranches"
            />
            <UButton
              v-if="!projCapHidden('quality-reports')"
              label="Quality report"
              icon="i-lucide-file-down"
              size="sm"
              color="neutral"
              variant="outline"
              title="Export this project as a quality report"
              @click="reportOpen = true"
            />
            <UButton
              v-if="canImport"
              label="Import"
              icon="i-lucide-import"
              size="sm"
              :to="`/projects/${projectId}/import`"
            />
            <UDropdownMenu :items="moreMenuItems">
              <UButton
                size="sm"
                color="neutral"
                variant="ghost"
                icon="i-lucide-ellipsis-vertical"
                aria-label="More actions"
                title="More actions"
                data-tour="project-more-actions"
              />
            </UDropdownMenu>
          </div>
        </template>
      </UDashboardNavbar>
      <ReportPreviewModal v-model:open="reportOpen" :query="reportQuery" />
      <ScheduleForm v-model:open="scheduleOpen" :scope="reportQuery" />
    </template>

    <template #body>
      <div ref="scrollEl" class="flex flex-col h-full overflow-y-auto gap-4">
        <ProjectHeader
          :title="project?.label || project?.name || 'Project'"
          :description="project?.description"
          :tags="project?.tags"
          :latest-run="latestRun"
          :pass-rate="passRate"
          :pass-rate-runs="passRateRuns.length"
          :has-runs="recentRuns.length > 0"
          :failures="headerFailures"
          @open="openHeaderTarget"
        >
          <!-- From xl up the Run trend sits in the header, on every tab; below, at the top of the Runs tab -->
          <template v-if="filteredRuns.length > 0" #trend>
            <ProjectRunTrend
              embedded
              :runs="filteredRuns"
              :markers="visibleMarkers"
              :marker-count="markers.length"
              :hide-markers="projCapHidden('markers')"
              :height="72"
              @marker-click="handleMarkerClick"
              @open-markers="markersOpen = true"
            />
          </template>
        </ProjectHeader>

        <!-- The filters the header and every tab that reads run history follow -->
        <FiltersBlock
          inline
          :summary="filtersSummary"
          :resettable="filtersActive"
          help="project.filters"
          test-id="project-filters"
          data-shot="project-filters"
          data-tour="project-filters"
          @reset="resetFilters"
        >
          <FilterBar
            v-model="filters"
            :available-environments="environmentFilterChoices"
            :available-branches="availableBranches"
            branch-policy
            :default-branch="defaultBranch"
            :environment-policy="!!defaultEnvironment"
            :default-environment="defaultEnvironment?.name"
          >
            <!-- Read by the runs list alone: off the Runs tab it keeps its room, hidden -->
            <template v-if="keptOnlyShown" #trailing>
              <div class="flex items-center gap-1.5" :class="{ invisible: activeTab !== 'runs' }">
                <label
                  class="flex items-center gap-1.5 cursor-pointer select-none text-sm text-muted hover:text-default transition-colors"
                  data-shot="kept-runs-toggle"
                >
                  <UCheckbox v-model="keptOnly" size="sm" />
                  Kept runs only ({{ filteredKeptRuns.length }})
                </label>
                <HelpHint topic="run.keep" />
              </div>
            </template>
          </FilterBar>
          <template
            v-if="drill || hiddenRuns.partial > 0 || hiddenRuns.otherBranches > 0 || hiddenRuns.otherEnvironments > 0"
            #notes
          >
            <p v-if="drill" data-testid="analytics-drill">
              From Analytics<template v-if="drillText">: {{ drillText }}</template> ·
              <button
                type="button"
                class="underline decoration-dotted underline-offset-2 hover:decoration-solid"
                @click="clearDrill"
              >
                Show every run
              </button>
            </p>
            <HiddenRunsNote
              v-if="hiddenRuns.partial > 0 || hiddenRuns.otherBranches > 0 || hiddenRuns.otherEnvironments > 0"
              :partial-runs="hiddenRuns.partial"
              :other-branch-runs="hiddenRuns.otherBranches"
              :other-environment-runs="hiddenRuns.otherEnvironments"
              @include-partial="includePartialRuns"
              @all-branches="showAllBranches"
              @all-environments="showAllEnvironments"
            />
          </template>
        </FiltersBlock>

        <!-- Desktop shell only (renders nothing without the IPC bridge). -->
        <DesktopProjectLinkCard :project-id="projectId" />

        <!-- Mobile: a select replaces the cramped tab strip; the strip scrolls from sm up. -->
        <USelect
          v-model="activeTab"
          :items="tabSelectItems"
          value-key="value"
          :icon="activeTabIcon"
          size="md"
          aria-label="Select tab"
          class="w-full sm:hidden"
        />
        <UDashboardToolbar class="hidden sm:block p-1">
          <UNavigationMenu
            :items="tabNavItems"
            highlight
            class="-mx-1 flex-1"
            :ui="{ list: 'overflow-x-auto', root: 'min-w-0', item: 'shrink-0' }"
          />
        </UDashboardToolbar>

        <!-- RUNS TAB: from lg up it fills the height left, and its table scrolls -->
        <div v-if="activeTab === 'runs'" class="flex flex-col gap-4 lg:flex-1 lg:min-h-64" data-tour="project-runs-tab">
          <div
            v-if="filteredRuns.length > 0"
            class="shrink-0 rounded-lg border border-default bg-default p-3 max-sm:rounded-none max-sm:border-x-0 xl:hidden"
          >
            <ProjectRunTrend
              embedded
              :runs="filteredRuns"
              :markers="visibleMarkers"
              :marker-count="markers.length"
              :hide-markers="projCapHidden('markers')"
              :height="72"
              @marker-click="handleMarkerClick"
              @open-markers="markersOpen = true"
            />
          </div>

          <UCard
            ref="runsCard"
            class="lg:min-h-0 lg:flex lg:flex-col"
            :ui="{ body: 'p-0 sm:p-0 max-sm:p-0 lg:min-h-0 lg:flex lg:flex-col' }"
            data-shot="runs-table"
            data-tour="project-runs-table"
          >
            <!-- What the selection can do, while runs are selected; the live region is there from the start -->
            <div aria-live="polite" class="shrink-0">
              <div
                v-if="selectedRunIds.length > 0"
                class="flex flex-wrap items-center gap-2 px-3 py-2 sm:px-4 min-h-12"
                data-testid="runs-selection"
              >
                <span class="text-sm font-semibold text-highlighted">
                  {{ selectedRunIds.length }} run{{ selectedRunIds.length > 1 ? 's' : '' }} selected
                </span>
                <UButton
                  v-if="selectedRunIds.length === 2"
                  icon="i-lucide-git-compare-arrows"
                  size="xs"
                  color="primary"
                  label="Compare"
                  @click="compareSelectedRuns"
                />
                <span v-else-if="selectedRunIds.length === 1" class="text-xs text-muted">
                  Select another run to compare
                </span>
                <UButton
                  v-if="canDeleteRuns"
                  icon="i-lucide-trash-2"
                  size="xs"
                  color="neutral"
                  variant="outline"
                  label="Delete"
                  :title="`Delete the ${selectedRunIds.length === 1 ? 'selected run' : `${selectedRunIds.length} selected runs`}`"
                  @click="deleteSelectedRuns"
                />
                <UButton
                  size="xs"
                  variant="ghost"
                  color="neutral"
                  icon="i-lucide-x"
                  label="Clear"
                  @click="selectedRunIds = []"
                />
              </div>
            </div>

            <!-- Bounded from lg up, so the runs table keeps its room however many rows wait -->
            <ProjectWaitingRuns
              v-if="waitingRowsShown"
              class="shrink-0 px-3 pt-3 sm:px-4 lg:max-h-36 lg:overflow-y-auto"
              :rows="waitingRows"
            />

            <!-- md+ : the runs table, its header row kept in view; below md a card list keeps it scroll-free -->
            <UTable
              v-if="tableRuns.length > 0"
              ref="runsTable"
              v-model:sorting="runsSorting"
              sticky
              data-testid="runs-list"
              :sorting-options="{ manualSorting: true }"
              :data="pagedRuns"
              :columns="runsColumns"
              class="hidden md:block lg:min-h-0"
              :ui="{
                base: 'w-full border-separate border-spacing-0',
                thead: '[&>tr]:bg-elevated [&>tr]:after:content-none',
                tbody: '[&>tr]:last:[&>td]:border-b-0 [&>tr]:hover:bg-gray-50 dark:[&>tr]:hover:bg-gray-900/50',
                th: [
                  'px-2 py-2.5 whitespace-nowrap border-b border-default first:ps-3 last:pe-3 sm:first:ps-4 sm:last:pe-4',
                  // At the card's top edge the card's own border is the line above the headers.
                  selectedRunIds.length > 0 || waitingRowsShown ? 'border-t' : '',
                ],
                td: 'px-2 py-2 border-b border-default first:ps-3 last:pe-3 sm:first:ps-4 sm:last:pe-4',
              }"
            >
              <template #select-header>
                <input
                  type="checkbox"
                  :checked="allRunsSelected"
                  :indeterminate.prop="someRunsSelected"
                  class="cursor-pointer size-4 accent-primary"
                  :aria-label="allRunsSelected ? 'Deselect all runs' : 'Select all runs'"
                  @change="toggleAllRuns"
                />
              </template>
              <template #select-cell="{ row }">
                <input
                  type="checkbox"
                  :checked="isRunSelected(row.original.id)"
                  class="cursor-pointer size-4 accent-primary"
                  :aria-label="`Select run #${row.original.id}`"
                  @click.stop="toggleRunSelection(row.original.id)"
                />
              </template>
              <template #id-cell="{ row }">
                <div class="flex items-center gap-1.5">
                  <a
                    :href="runHref(row.original.id)"
                    class="text-primary hover:underline font-medium"
                    @click="onRunLinkClick($event, row.original.id)"
                  >
                    Run #{{ row.original.id }}
                  </a>
                  <DeferredTooltip v-if="row.original.keptAt" :text="describeKeep(row.original)">
                    <UIcon
                      name="i-lucide-lock"
                      class="size-3.5 shrink-0 text-muted"
                      :aria-label="`Run #${row.original.id} is kept forever`"
                    />
                  </DeferredTooltip>
                  <span
                    v-if="row.original.label"
                    class="text-xs text-muted truncate max-w-20"
                    :title="row.original.label"
                  >
                    {{ row.original.label }}
                  </span>
                  <span
                    v-if="ownMark(row.original)"
                    class="text-xs text-muted truncate max-w-20"
                    :title="ownMark(row.original) ?? undefined"
                    data-testid="own-run-mark"
                    >{{ ownMark(row.original) }}</span
                  >
                </div>
              </template>
              <template #status-cell="{ row }">
                <RunStatusBadge
                  :status="row.original.status"
                  class="cursor-pointer"
                  @click="openRun(row.original.id)"
                />
              </template>
              <template #isFullRun-header>
                <span class="inline-flex items-center gap-1">Scope <HelpHint topic="run.partial" /></span>
              </template>
              <template #isFullRun-cell="{ row }">
                <div class="flex items-center gap-1">
                  <DeferredTooltip :text="scopeTooltip(row.original)">
                    <UIcon
                      :name="row.original.isFullRun === false ? 'i-lucide-list-filter' : 'i-lucide-list-checks'"
                      class="size-4 shrink-0 cursor-help"
                      :class="row.original.isFullRun === false ? 'text-amber-500' : 'text-green-500'"
                    />
                  </DeferredTooltip>
                  <BrowserBadge
                    v-for="name in row.original.browsers ?? []"
                    :key="name"
                    :browser="{ projectName: name }"
                    size="sm"
                  />
                </div>
              </template>
              <template #startTime-cell="{ row }">
                <ClientDate
                  relative
                  :date="row.original.startTime"
                  class="text-xs text-muted cursor-pointer"
                  @click="openRun(row.original.id)"
                />
              </template>
              <template #environment-cell="{ row }">
                <EnvironmentBadge
                  v-if="row.original.environment"
                  :name="environmentNameOf(row.original)"
                  :label="row.original.environment"
                  class="text-xs"
                />
              </template>
              <template #metadata-cell="{ row }">
                <div
                  v-if="runBranch(row.original) || row.original.metadata?.scm?.commit"
                  class="flex items-center gap-1.5 text-xs cursor-pointer"
                  @click="openRun(row.original.id)"
                >
                  <span v-if="runBranch(row.original)" class="flex min-w-0 max-w-24">
                    <BranchLabel :name="runBranch(row.original)" class="text-gray-600 dark:text-gray-300" />
                  </span>
                  <code v-if="row.original.metadata?.scm?.commit" class="text-gray-500 shrink-0">
                    {{ row.original.metadata.scm.commit.substring(0, 7) }}
                  </code>
                </div>
              </template>
              <template #duration-cell="{ row }">
                <RunLiveProgress
                  v-if="isLiveRun(row.original)"
                  :run="row.original"
                  class="cursor-pointer"
                  @click="openRun(row.original.id)"
                />
                <div v-else class="flex items-center gap-2 cursor-pointer" @click="openRun(row.original.id)">
                  <div class="flex-1">
                    <TestStatusBar
                      narrow
                      :passed="row.original.passedTests"
                      :failed="row.original.failedTests"
                      :skipped="row.original.skippedTests"
                      :fixme="row.original.fixmeTests ?? 0"
                      :flaky="row.original.flakyTests"
                      :did-not-run="row.original.didNotRunTests ?? 0"
                      :interrupted="row.original.interruptedTests ?? 0"
                      :total="row.original.totalTests"
                    />
                  </div>
                  <DurationValue :ms="row.original.duration" class="shrink-0 text-xs text-muted tabular-nums" />
                </div>
              </template>
              <template #actions-header>
                <span class="sr-only">Actions</span>
              </template>
              <template #actions-cell="{ row }">
                <div class="flex justify-end">
                  <RunActionsMenu
                    :label="`Run #${row.original.id} actions`"
                    :items="() => runMenuItems(row.original)"
                  />
                </div>
              </template>
            </UTable>

            <!-- Below md: one card per run, hydrated only where it shows. No `>` in this
                 tag: Nuxt's lazy-hydration transform reads it with a parser that stops there. -->
            <LazyProjectRunCards
              v-if="tableRuns.length"
              class="px-3 sm:px-4 pb-3"
              :class="{ 'pt-3': !waitingRowsShown }"
              hydrate-on-visible
              :runs="pagedRuns"
              :selected-run-ids="selectedRunIds"
              :menu-items="runMenuItems"
              :own-mark="ownMark"
              :environment-name="environmentNameOf"
              @toggle="toggleRunSelection"
            />

            <nav
              v-if="tableRuns.length > RUNS_PAGE_SIZE"
              class="shrink-0 flex items-center justify-end gap-1 border-t border-default px-3 py-1 sm:px-4"
              aria-label="Pages of runs"
              data-testid="runs-pagination"
            >
              <span class="me-1 text-xs text-muted tabular-nums" aria-live="polite" data-testid="runs-range">
                {{ runsRange }}
              </span>
              <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                icon="i-lucide-chevron-left"
                aria-label="Previous page"
                title="Previous page"
                :disabled="runsPage <= 1"
                @click="runsPage--"
              />
              <UButton
                size="xs"
                color="neutral"
                variant="ghost"
                icon="i-lucide-chevron-right"
                aria-label="Next page"
                title="Next page"
                :disabled="runsPage >= runsPageCount"
                @click="runsPage++"
              />
            </nav>

            <div v-if="tableRuns.length === 0 && recentRuns.length > 0" class="text-center py-8 text-gray-500">
              {{ keptOnly ? 'No kept runs match the current filters.' : 'No test runs match the current filters.' }}
            </div>

            <EmptyState
              v-else-if="recentRuns.length === 0"
              icon="i-lucide-rocket"
              text="No test runs yet for this project."
            >
              <p class="text-xs text-gray-400 max-w-sm">
                Point the reporter's <code class="bg-gray-100 dark:bg-gray-800 px-1 rounded">projectName</code> at
                <code class="bg-gray-100 dark:bg-gray-800 px-1 rounded">{{ project?.name }}</code> to send results here
                — <code class="bg-gray-100 dark:bg-gray-800 px-1 rounded">npx @piwitests/reporter init</code> wires a
                Playwright project in one command, or see the
                <DocLink to="guide/reporter" no-icon class="text-primary hover:underline">reporter docs</DocLink> for
                manual setup.
              </p>
            </EmptyState>
          </UCard>
        </div>

        <!-- TESTS TAB -->
        <div v-if="activeTab === 'tests'" data-tour="project-tests-tab">
          <ProjectTestCasesTable
            :project-id="projectId"
            :project-name="project?.name"
            :scope="runScope"
            sync-query
            @total="testCasesTotal = $event"
          />
        </div>

        <!-- FAILURES TAB -->
        <div v-if="activeTab === 'failures'" class="space-y-4" data-tour="project-failures-tab">
          <SegmentedSwitch v-model="failureSegment" :items="failureSegments" />

          <template v-if="failureSegment === 'clusters'">
            <ClusterMergeSuggestions
              :key="`sug-${clustersRefreshKey}`"
              :project-id="String(projectId)"
              @merged="
                clustersRefreshKey++;
                refreshClustersCount();
              "
            />
            <FailureClustersList
              :key="clustersRefreshKey"
              data-tour="failure-clusters-list"
              :project-id="String(projectId)"
              :initial-status="drill?.status ?? undefined"
              :scope="runScope"
              @count="clustersCount.total = $event"
            />
          </template>

          <FlakyTestsList
            v-else-if="failureSegment === 'flaky'"
            data-tour="flaky-tests-list"
            :project-id="String(projectId)"
            :scope="runScope"
            :project-name="project?.name"
            @count="flakyCount = $event"
            @quarantined="refreshQuarantineCount"
          />

          <FailureGrid
            v-else-if="failureSegment === 'by-run'"
            data-tour="failure-grid"
            :project-id="String(projectId)"
            :scope="runScope"
            @count="failureGridCount = $event"
          />

          <QuarantineTable
            v-else
            data-tour="quarantine-list"
            :project-id="String(projectId)"
            :project-name="project?.name"
            hide-candidates
            @count="quarantineCount = $event"
          />
        </div>

        <!-- FLAKE LAB TAB -->
        <div v-if="activeTab === 'flake-lab'" data-tour="project-flake-lab-tab">
          <FlakeLabPanel :project-id="Number(projectId)" :scope="runScope" :project-name="project?.name" />
        </div>

        <!-- COVERAGE TAB -->
        <div v-if="activeTab === 'coverage'" data-tour="project-coverage-tab">
          <ProjectCoverageTab :project-id="Number(projectId)" :scope="runScope" />
        </div>

        <!-- PERFORMANCE TAB -->
        <div v-if="activeTab === 'performance'" class="space-y-4" data-tour="project-performance-tab">
          <ChartCard
            title="Performance trend"
            subtitle="Duration metrics per run, newest on the right"
            help="project.performance"
            data-shot="performance-trend"
            data-tour="project-performance-trend"
          >
            <template #actions>
              <USelect
                v-model="perfRunsWindow"
                :items="RUNS_WINDOW_OPTIONS"
                size="xs"
                class="w-36"
                aria-label="Runs in the trend"
              />
            </template>
            <LoadingState v-if="performanceInitialLoading" text="Loading chart…" />
            <PerformanceTrendChart
              v-else
              :data="performanceData || []"
              :markers="visibleMarkers"
              @marker-click="handleMarkerClick"
            />
          </ChartCard>

          <UCard data-shot="slowest-tests">
            <template #header>
              <h2 class="text-xl font-semibold inline-flex items-center gap-1" data-tour="slowest-tests">
                Slowest tests <HelpHint topic="project.slowest-tests" />
              </h2>
              <p class="text-sm text-gray-600 mt-1">Top 20 slowest tests across recent runs</p>
            </template>

            <LoadingState v-if="slowTestsLoading && slowTests === null" text="Loading…" />

            <TableScroller v-else-if="slowTests && slowTests.length > 0" min-width="52rem" :bleed="false">
              <UTable
                v-model:sorting="slowTestsSorting"
                :data="slowTests"
                :columns="slowTestsColumns"
                :ui="{
                  base: 'table-fixed border-separate border-spacing-0',
                  thead: '[&>tr]:bg-elevated/50 [&>tr]:after:content-none',
                  tbody: '[&>tr]:last:[&>td]:border-b-0',
                  th: 'first:rounded-l-lg last:rounded-r-lg border-y border-default first:border-l last:border-r',
                  td: 'border-b border-default',
                }"
              >
                <template #title-cell="{ row }">
                  <NuxtLink :to="`/test-cases/${row.original.id}`" class="block hover:underline">
                    <div class="font-medium">{{ row.original.title }}</div>
                    <div class="mt-1">
                      <OpenInIdeLink
                        :file-path="row.original.filePath"
                        :project-key="projectId"
                        :project-name="project?.name"
                        class="text-xs"
                        @click.stop
                      />
                    </div>
                  </NuxtLink>
                </template>
                <template #avgDuration-cell="{ row }">
                  <DurationValue v-if="row.original.avgDuration" :ms="row.original.avgDuration" class="tabular-nums" />
                  <span v-else class="text-gray-400">—</span>
                </template>
                <template #maxDuration-cell="{ row }">
                  <DurationValue v-if="row.original.maxDuration" :ms="row.original.maxDuration" class="tabular-nums" />
                  <span v-else class="text-gray-400">—</span>
                </template>
                <template #minDuration-cell="{ row }">
                  <DurationValue v-if="row.original.minDuration" :ms="row.original.minDuration" class="tabular-nums" />
                  <span v-else class="text-gray-400">—</span>
                </template>
                <template #latestDuration-cell="{ row }">
                  <DurationValue
                    v-if="row.original.latestDuration"
                    :ms="row.original.latestDuration"
                    class="tabular-nums"
                  />
                  <span v-else class="text-gray-400">—</span>
                </template>
                <template #trend-cell="{ row }">
                  <span v-if="row.original.trend === 'slower'" class="text-red-600 font-medium">▲ Slower</span>
                  <span v-else-if="row.original.trend === 'faster'" class="text-green-600 font-medium">▼ Faster</span>
                  <span v-else class="text-gray-500">&mdash; Stable</span>
                </template>
              </UTable>
            </TableScroller>

            <div v-else-if="slowTestsError" class="text-center py-8 text-red-500">
              Couldn't load the slowest tests — try refreshing.
            </div>

            <div v-else class="text-center py-8 text-gray-500">No slow test data available yet.</div>
          </UCard>

          <TimeoutOpportunitiesTable :project-id="String(projectId)" :project-name="project?.name" :scope="runScope" />

          <ProjectSlowEndpoints
            v-model:run-id="slowEndpointsRunId"
            :runs="filteredRuns"
            :project-id="String(projectId)"
          />

          <AiStepCoverage v-if="hasAiSteps" :project-id="String(projectId)" />
        </div>

        <!-- SETTINGS TAB -->
        <ProjectSettingsPanel
          v-if="activeTab === 'settings' && project"
          :project="project"
          data-tour="project-settings-tab"
          @saved="refresh()"
        />
      </div>
    </template>
  </UDashboardPanel>

  <!-- Markers slide-over -->
  <ClientOnly>
    <USlideover v-model:open="markersOpen" title="Timeline markers" :ui="{ content: 'sm:max-w-xl' }">
      <template #body>
        <ProjectTimeline
          :project-id="Number(projectId)"
          :markers="markers"
          :focus-marker-ids="focusMarkerIds"
          @changed="refreshMarkers"
          @clear-focus="focusMarkerIds = null"
        />
      </template>
    </USlideover>
  </ClientOnly>

  <ClientOnly>
    <RunKeepModal v-model:open="isKeepOpen" :run-id="keepRunId" @kept="refreshAfterKeepChange" />
  </ClientOnly>

  <!-- Delete Project Modal -->
  <ClientOnly>
    <UModal
      :open="showDeleteProjectModal"
      :title="deletingProject ? 'Deleting project' : 'Delete project'"
      :dismissible="!deletingProject"
      :close="!deletingProject"
      @update:open="
        (val) => {
          if (!val) showDeleteProjectModal = false;
        }
      "
    >
      <template #body>
        <div v-if="deletingProject" class="space-y-4">
          <p class="text-sm text-highlighted leading-relaxed">
            Deleting <strong>{{ project?.label || project?.name }}</strong> and everything it holds. A project with a
            long history can take a few minutes.
          </p>
          <ProjectDeleteProgress :progress="deletionProgress" :elapsed-ms="deletionElapsedMs" />
        </div>
        <div v-else class="space-y-4">
          <p class="text-sm text-gray-600 dark:text-gray-400">
            This will permanently delete <strong>{{ project?.label || project?.name }}</strong> and all its test runs,
            reports, traces, and failure clusters. This action cannot be undone.
          </p>
          <div>
            <label class="block text-sm font-medium mb-1">
              Type the project key <code class="bg-gray-100 dark:bg-gray-800 px-1 rounded">{{ project?.name }}</code> to
              confirm:
            </label>
            <UInput
              v-model="deleteProjectConfirmInput"
              :placeholder="project?.name"
              autofocus
              @keydown.enter="handleDeleteProject"
            />
          </div>
        </div>
      </template>
      <template #footer>
        <UButton
          v-if="!deletingProject"
          color="neutral"
          variant="ghost"
          label="Cancel"
          @click="showDeleteProjectModal = false"
        />
        <UButton
          color="error"
          :label="deletingProject ? 'Deleting…' : 'Delete project'"
          icon="i-lucide-trash-2"
          :disabled="!deleteProjectConfirmValid"
          :loading="deletingProject"
          @click="handleDeleteProject"
        />
      </template>
    </UModal>
  </ClientOnly>

  <ClientOnly>
    <RunsDeleteModal v-model:open="isDeleteRunsOpen" :runs="runsToDelete" @deleted="onRunsDeleted" />
  </ClientOnly>
</template>
