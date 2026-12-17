<script setup lang="ts">
/**
 * Desktop shell only: the Runs window's Tests panel. The tests of a project's linked folder, as Playwright lists them
 * (`GET /api/desktop/tests`), as a tree under their folders (`desktopTestsTree`, `desktopTestsByFolder`, drawn by
 * `DesktopTestsTree`): searched as the test lists are (`TestSearchInput`, with `tag:` and `browser:`), and shown by
 * their last result in the runs the hub holds, or by what the team instance's results say of them
 * (`GET /api/desktop/tests/team`), each result chip counting its tests. A test a live run runs spins. **Run** on a
 * node, or **Run all**, starts it in the main window, in the projects the panel shows of it, holding its failures
 * (`POST /api/desktop/tests/run`); **Run on change** keeps the same cases in watch mode, which runs it again once a
 * file its spec imports changes (`PUT /api/desktop/tests/watch`), a change during its run queued or stopping that run
 * as **During a run** says. The project shown, the panel's size and the nodes left open in each project are kept per
 * window (local storage); while a filter is on, every node is open but those folded since.
 */
import { compileTestSearch, parseTestSearch, testSearchHighlights } from '#shared/test-search';
import {
  MAX_RUN_CASES,
  desktopRunCaseKey,
  type DesktopRunCase,
  type DesktopTestsAnswer,
  type DesktopTestsWatch,
  type DesktopWatchBusy,
} from '#shared/desktop-tests';
import type { StatusPaletteKey } from '@piwitests/run-ui/status-palette';
import {
  DESKTOP_TESTS_SEARCH_FIELDS,
  desktopContainerKeys,
  desktopLastResults,
  desktopRunAllCases,
  desktopRunningTests,
  desktopShownCounts,
  desktopTeamResults,
  desktopTestCounts,
  desktopTestRows,
  desktopTestsByFolder,
  desktopTestsSearchValues,
  desktopTestsTree,
  toggledWatch,
  type DesktopTestNode,
  type DesktopTestsShown,
} from '~/utils/desktop-tests-tree';
import type { ApiResponse } from '~~/types/api';

const emit = defineEmits<{ announce: [text: string] }>();

const hub = useDesktopRunHub();

type Projects = ApiResponse<typeof import('~~/server/api/desktop/tests/projects.get').default>;
type TeamHistory = ApiResponse<typeof import('~~/server/api/desktop/tests/team.get').default>;

/** The panel's width beside the runs, and its height above them in a narrow window, in rem. */
const WIDTH = { min: 16, max: 40, initial: 20 };
const HEIGHT = { min: 10, max: 48, initial: 20 };
/** The open nodes kept for each project, at most. */
const MAX_KEPT_OPEN = 2000;
/** The key of Run all while it starts. */
const RUN_ALL = '\x1fall';

const projects = ref<Projects['projects']>([]);
const projectId = useLocalStorage<number | null>('piwi-runs-window-tests-project', null, { initOnMounted: true });
const width = useLocalStorage('piwi-runs-window-tests-width', WIDTH.initial, { initOnMounted: true });
const height = useLocalStorage('piwi-runs-window-tests-height', HEIGHT.initial, { initOnMounted: true });
/** The open nodes of each project, by project id. */
const keptOpen = useLocalStorage<Record<string, string[]>>('piwi-runs-window-tests-open', {}, { initOnMounted: true });
const answer = ref<DesktopTestsAnswer | null>(null);
const loading = ref(false);
const watched = ref<DesktopTestsWatch | null>(null);
const teamHistory = ref<TeamHistory | null>(null);
const query = ref('');
const shown = ref<DesktopTestsShown>('all');
/** The open nodes while no filter is on. */
const open = ref(new Set<string>());
/** The nodes folded while a filter is on; every other one is open. */
const folded = ref(new Set<string>());

/** The project picked, as the select reads it. */
const projectModel = computed({
  get: () => projectId.value ?? undefined,
  set: (value: number | undefined) => {
    projectId.value = value ?? null;
  },
});
const projectItems = computed(() =>
  projects.value.map((p) => ({ label: `${p.name} · ${p.folderName}`, value: p.projectId })),
);
const projectName = computed(() => projects.value.find((p) => p.projectId === projectId.value)?.name ?? null);

interface Chip {
  value: DesktopTestsShown;
  label: string;
  status: StatusPaletteKey;
  title: string;
  ring?: boolean;
}
const CHIPS: Chip[] = [
  { value: 'failed', label: 'Failed', status: 'failed', title: 'The tests whose last run here failed' },
  { value: 'passed', label: 'Passed', status: 'passed', title: 'The tests whose last run here passed' },
  { value: 'notRun', label: 'Not run', status: 'didnotrun', title: 'The tests not run here since the window opened' },
];
const TEAM_CHIPS: Chip[] = [
  {
    value: 'teamFailed',
    label: 'Failed on team',
    status: 'failed',
    title: 'The tests that failed last on the team instance',
    ring: true,
  },
  {
    value: 'teamFlaky',
    label: 'Flaky on team',
    status: 'flaky',
    title: 'The tests the team instance finds flaky',
    ring: true,
  },
];
/** The tests the team instance's results name, once it answered for the project. */
const teamTests = computed(() => (teamHistory.value?.status === 'ok' ? teamHistory.value.history.tests : null));
const chips = computed(() => (teamTests.value ? [...CHIPS, ...TEAM_CHIPS] : CHIPS));
watch(teamTests, (tests) => {
  if (!tests && (shown.value === 'teamFailed' || shown.value === 'teamFlaky')) shown.value = 'all';
});

/** A chip shows its tests, or all of them once pressed again. */
function pick(value: DesktopTestsShown) {
  shown.value = shown.value === value ? 'all' : value;
}

async function loadProjects() {
  try {
    const listed = await $fetch<Projects>('/api/desktop/tests/projects');
    projects.value = listed.projects;
    if (!listed.projects.some((p) => p.projectId === projectId.value)) {
      projectId.value = listed.projects[0]?.projectId ?? null;
    }
  } catch {
    projects.value = [];
  }
}

async function loadTests(refresh = false) {
  const id = projectId.value;
  if (id === null) return;
  loading.value = true;
  try {
    const listed = await $fetch<DesktopTestsAnswer>('/api/desktop/tests', {
      query: { projectId: id, ...(refresh ? { refresh: '1' } : {}) },
    });
    if (projectId.value === id) answer.value = listed;
  } catch (error) {
    if (projectId.value === id) {
      answer.value = {
        projectId: id,
        folder: null,
        tests: [],
        errors: [],
        error: errorMessage(error),
        listedAt: null,
      };
    }
  } finally {
    if (projectId.value === id) loading.value = false;
  }
}

/** What the team instance's results say of the project's tests, asked again on `refresh`; nothing when it cannot say. */
async function loadTeam(refresh = false) {
  const id = projectId.value;
  if (id === null) return;
  try {
    const history = await $fetch<TeamHistory>('/api/desktop/tests/team', {
      query: { projectId: id, ...(refresh ? { refresh: '1' } : {}) },
    });
    if (projectId.value === id) teamHistory.value = history;
  } catch {
    if (projectId.value === id) teamHistory.value = null;
  }
}

async function loadWatch() {
  const id = projectId.value;
  if (id === null) return;
  try {
    const watch = await $fetch<DesktopTestsWatch>('/api/desktop/tests/watch', { query: { projectId: id } });
    if (projectId.value === id) watched.value = watch;
  } catch {
    watched.value = null;
  }
}

function errorMessage(error: unknown): string {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string' ? data.message : 'The desktop app did not answer.';
}

onMounted(async () => {
  await loadProjects();
  watch(
    projectId,
    (id) => {
      answer.value = null;
      watched.value = null;
      teamHistory.value = null;
      open.value = new Set(id === null ? [] : (keptOpen.value[id] ?? []));
      folded.value = new Set();
      void loadTests();
      void loadWatch();
      void loadTeam();
    },
    { immediate: true },
  );
});

const runFolders = computed(() => ({ folder: answer.value?.folder ?? null, roots: hub.state.roots }));
const results = computed(() => desktopLastResults(hub.state.attempts, runFolders.value));
const running = computed(() =>
  desktopRunningTests(hub.state.attempts, (ref) => hub.state.sessions[ref]?.ended === false, runFolders.value),
);
const parsedQuery = computed(() => parseTestSearch(query.value, DESKTOP_TESTS_SEARCH_FIELDS));
const matches = computed(() => compileTestSearch(parsedQuery.value));
const highlights = computed(() => testSearchHighlights(parsedQuery.value));
const filtering = computed(() => query.value.trim() !== '' || shown.value !== 'all');
const teamOf = computed(() =>
  desktopTeamResults(teamHistory.value?.status === 'ok' ? teamHistory.value.history : { tests: [], files: [] }),
);
const tests = computed(() => answer.value?.tests ?? []);
const tree = computed(() =>
  desktopTestsByFolder(
    desktopTestsTree(tests.value, {
      matches: matches.value,
      shown: shown.value,
      results: results.value,
      team: teamOf.value,
      running: running.value,
    }),
  ),
);
const counts = computed(() =>
  desktopShownCounts(tests.value, { matches: matches.value, results: results.value, team: teamOf.value }),
);
const shownTests = computed(() => tree.value.reduce((sum, node) => sum + node.tests, 0));
const isOpen = (node: DesktopTestNode) => (filtering.value ? !folded.value.has(node.key) : open.value.has(node.key));
const rows = computed(() => desktopTestRows(tree.value, isOpen));
const searchValues = computed(() => desktopTestsSearchValues(tests.value));
const watchedKeys = computed(() => new Set((watched.value?.cases ?? []).map(desktopRunCaseKey)));

/** A project with no open nodes kept opens on its folders, its specs folded, once no filter is on. */
watch(tree, (nodes) => {
  const id = projectId.value;
  if (id === null || !answer.value || filtering.value || keptOpen.value[id] || !nodes.length) return;
  setOpen(new Set(desktopContainerKeys(nodes, (node) => node.kind === 'folder')));
});

/** A new filter shows every node it keeps again. */
watch([query, shown], () => {
  folded.value = new Set();
});

/** Keeps the open nodes, and those of the project the tree still holds. */
function setOpen(next: Set<string>) {
  open.value = next;
  const id = projectId.value;
  if (id === null) return;
  const held = new Set(desktopContainerKeys(tree.value));
  const kept = [...next].filter((key) => held.has(key)).slice(-MAX_KEPT_OPEN);
  keptOpen.value = { ...keptOpen.value, [id]: kept };
}

/** Opens or folds the nodes, in the set the filters read. */
function setNodes(keys: readonly string[], opened: boolean) {
  if (filtering.value) {
    const next = new Set(folded.value);
    for (const key of keys) {
      if (opened) next.delete(key);
      else next.add(key);
    }
    folded.value = next;
    return;
  }
  const next = new Set(open.value);
  for (const key of keys) {
    if (opened) next.add(key);
    else next.delete(key);
  }
  setOpen(next);
}

const toggle = (node: DesktopTestNode, opened: boolean) => setNodes([node.key], opened);
const unfoldUnder = (node: DesktopTestNode) => setNodes(desktopContainerKeys([node]), true);
const foldUnder = (node: DesktopTestNode) => setNodes(desktopContainerKeys([node]), false);
const unfoldAll = () => setNodes(desktopContainerKeys(tree.value), true);
const foldAll = () => setNodes(desktopContainerKeys(tree.value), false);

/** The key of the run starting: one at a time. */
const starting = ref<string | null>(null);

async function start(key: string, cases: DesktopRunCase[], started: string) {
  if (projectId.value === null || starting.value || !cases.length) return;
  starting.value = key;
  try {
    const answered = await $fetch<{ ref: string } | { refused: string }>('/api/desktop/tests/run', {
      method: 'POST',
      body: { projectId: projectId.value, cases },
    });
    emit('announce', 'refused' in answered ? answered.refused : started);
  } catch (error) {
    emit('announce', errorMessage(error));
  } finally {
    starting.value = null;
  }
}

const run = (node: DesktopTestNode) => void start(node.key, node.cases, `${node.label} runs.`);

/** The tests each node holds without filters, while one is on. */
const wholeCounts = computed(() =>
  filtering.value ? desktopTestCounts(desktopTestsByFolder(desktopTestsTree(tests.value))) : null,
);
const runAllCases = computed(() => desktopRunAllCases(tree.value, wholeCounts.value));
const runAllLabel = computed(() => (filtering.value ? 'Run shown' : 'Run all'));
const runAllTitle = computed(() => {
  if (runAllCases.value.length > MAX_RUN_CASES) {
    return `More than ${MAX_RUN_CASES} cases at once: search, filter, or run a folder`;
  }
  return filtering.value ? 'Run the tests shown, in the projects shown' : 'Run every test of the folder';
});
function runAll() {
  const words = filtering.value ? `The ${shownTests.value} tests shown run.` : 'Every test runs.';
  void start(RUN_ALL, runAllCases.value, words);
}

function openInEditor(node: DesktopTestNode) {
  if (!node.file || projectId.value === null) return;
  void openInIde({ filePath: node.file, line: node.line, projectKey: projectId.value, projectName: projectName.value });
}
const { openInIde } = useOpenInIde();

async function setWatched(cases: DesktopRunCase[], busy?: DesktopWatchBusy) {
  if (projectId.value === null) return;
  try {
    watched.value = await $fetch<DesktopTestsWatch>('/api/desktop/tests/watch', {
      method: 'PUT',
      body: { projectId: projectId.value, cases, ...(busy ? { busy } : {}) },
    });
  } catch (error) {
    emit('announce', errorMessage(error));
  }
}

function toggleWatch(node: DesktopTestNode) {
  const { on, cases } = toggledWatch(node, watched.value?.cases ?? []);
  void setWatched(cases);
  emit(
    'announce',
    on ? `${node.label} runs again when a file it imports changes.` : `${node.label} no longer runs on change.`,
  );
}

const BUSY_ITEMS: Array<{ label: string; value: DesktopWatchBusy }> = [
  { label: 'Queue changes during a run', value: 'queue' },
  { label: 'Stop the run on a change', value: 'stop' },
];

/** What a change during a run of Run on change does, as the project's watch says. */
const busy = computed({
  get: () => watched.value?.busy ?? 'queue',
  set: (value: DesktopWatchBusy) => void setWatched(watched.value?.cases ?? [], value),
});

/** List the tests again, and ask the team instance again. */
function refresh() {
  void loadTests(true);
  void loadTeam(true);
}

/** The widths of the placeholder rows while the tests are listed, with their depth. */
const SKELETON = [
  [0, 40],
  [1, 55],
  [1, 70],
  [2, 60],
  [2, 80],
  [1, 50],
  [2, 75],
  [2, 65],
] as const;
</script>

<template>
  <aside
    class="relative flex min-h-0 shrink-0 flex-col border-default max-lg:max-h-(--tests-height) max-lg:border-b lg:w-(--tests-width) lg:border-r"
    :style="{ '--tests-width': `${width}rem`, '--tests-height': `${height}rem` }"
    aria-label="Tests"
    data-testid="runs-window-tests"
  >
    <div class="flex items-center gap-1 px-3 pt-2">
      <h2 class="text-sm font-semibold text-highlighted">Tests</h2>
      <span v-if="answer?.tests.length" class="text-xs text-muted tabular-nums" data-testid="runs-window-tests-count">
        {{ filtering ? `${shownTests} of ${tests.length}` : tests.length }}
      </span>
      <span class="flex-1" />
      <template v-if="projectId !== null">
        <UButton
          v-if="tree.length"
          size="xs"
          color="neutral"
          variant="outline"
          class="mr-1"
          :loading="starting === RUN_ALL"
          :disabled="!runAllCases.length || runAllCases.length > MAX_RUN_CASES || starting !== null"
          :title="runAllTitle"
          data-testid="runs-window-tests-run-all"
          @click="runAll"
        >
          {{ runAllLabel }}
        </UButton>
        <UButton
          v-if="tree.length"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-chevrons-up-down"
          title="Unfold every folder, spec and block"
          aria-label="Unfold all"
          @click="unfoldAll"
        />
        <UButton
          v-if="tree.length"
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-chevrons-down-up"
          title="Fold every folder, spec and block"
          aria-label="Fold all"
          @click="foldAll"
        />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-refresh-cw"
          :loading="loading"
          title="List the tests again"
          aria-label="List the tests again"
          @click="refresh"
        />
      </template>
    </div>
    <p v-if="!projects.length" class="px-3 py-2 text-sm text-muted">
      Link a project to its folder on this computer to list its tests here.
    </p>
    <template v-else>
      <div class="flex flex-col gap-2 px-3 py-2">
        <USelect
          v-if="projects.length > 1"
          v-model="projectModel"
          size="sm"
          :items="projectItems"
          aria-label="Project"
        />
        <TestSearchInput
          v-model="query"
          :fields="DESKTOP_TESTS_SEARCH_FIELDS"
          :values="searchValues"
          :find-shortcut="false"
        />
        <div class="flex flex-wrap gap-1" role="group" aria-label="Last result" data-testid="runs-window-tests-shown">
          <StatusFilterChip
            v-for="chip in chips"
            :key="chip.value"
            :status="chip.status"
            :label="`${chip.label} ${counts[chip.value]}`"
            :pressed="shown === chip.value"
            :ring="chip.ring"
            :title="chip.title"
            @click="pick(chip.value)"
          />
        </div>
      </div>
      <p
        v-if="answer?.error"
        role="status"
        class="px-3 pb-2 text-sm text-highlighted"
        data-testid="runs-window-tests-error"
      >
        <ErrorText :text="answer.error" />
      </p>
      <ul v-if="answer?.errors.length" class="px-3 pb-2 text-xs text-muted">
        <li v-for="line in answer.errors" :key="line" class="truncate" :title="line">{{ line }}</li>
      </ul>
      <p v-if="watched?.error" role="status" class="px-3 pb-2 text-xs text-muted">{{ watched.error }}</p>
      <div
        v-if="loading && !answer"
        class="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden px-3 py-1"
        aria-busy="true"
        aria-label="Listing the tests"
      >
        <USkeleton
          v-for="([depth, size], i) in SKELETON"
          :key="i"
          class="h-3.5"
          :style="{ marginLeft: `${depth * 14}px`, width: `${size}%` }"
        />
      </div>
      <p v-else-if="answer && !rows.length && !answer.error" class="flex-1 px-3 text-sm text-muted">
        {{ answer.tests.length ? 'No test matches.' : 'Playwright lists no test in this folder.' }}
      </p>
      <DesktopTestsTree
        v-else-if="rows.length"
        :rows="rows"
        :watched-keys="watchedKeys"
        :starting="starting"
        :highlights="highlights"
        @toggle="toggle"
        @run="run"
        @watch="toggleWatch"
        @open="openInEditor"
        @unfold-under="unfoldUnder"
        @fold-under="foldUnder"
      />
      <div v-if="watched?.cases.length" class="flex flex-col gap-2 border-t border-default px-3 py-2">
        <div class="flex items-center gap-2">
          <span class="min-w-0 flex-1 truncate text-xs text-muted" data-testid="runs-window-tests-watching">
            Run on change: {{ watched.cases.length }}
          </span>
          <UButton size="xs" color="neutral" variant="outline" @click="setWatched([])">Stop all</UButton>
        </div>
        <USelect
          v-model="busy"
          size="xs"
          :items="BUSY_ITEMS"
          class="w-full"
          aria-label="During a run"
          title="What a change does while a run of Run on change goes on"
          data-testid="runs-window-tests-busy"
        />
      </div>
    </template>
    <ResizeHandle
      v-model:size="width"
      :min="WIDTH.min"
      :max="WIDTH.max"
      :initial="WIDTH.initial"
      label="Resize the tests"
      axis="x"
      measure="parent"
      class="absolute inset-y-0 -right-1 w-2 max-lg:hidden"
      data-testid="runs-window-tests-resize"
    />
    <ResizeHandle
      v-model:size="height"
      :min="HEIGHT.min"
      :max="HEIGHT.max"
      :initial="HEIGHT.initial"
      label="Resize the tests"
      axis="y"
      measure="parent"
      class="absolute inset-x-0 -bottom-1 h-2 lg:hidden"
    />
  </aside>
</template>
