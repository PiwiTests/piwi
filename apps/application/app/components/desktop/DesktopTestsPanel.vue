<script setup lang="ts">
/**
 * Desktop shell only: the Runs window's Tests panel. The tests of a project's linked folder, as Playwright lists them
 * (`GET /api/desktop/tests`), as a tree (`desktopTestsTree`): searched as the test lists are (`TestSearchInput`, with
 * `tag:` and `browser:`), and shown by their last result in the runs the hub holds, or by what the team instance's
 * results say of them (`GET /api/desktop/tests/team`). **Run** on a node starts it in
 * the main window, in the projects the panel shows of it, holding its failures (`POST /api/desktop/tests/run`);
 * **Run on change** keeps the same cases in watch mode, which runs
 * it again once a file its spec imports changes (`PUT /api/desktop/tests/watch`), a change during its run queued or
 * stopping that run as **During a run** says. The project shown is kept per window (local storage).
 */
import { compileTestSearch, parseTestSearch } from '#shared/test-search';
import {
  desktopRunCaseKey,
  type DesktopRunCase,
  type DesktopTestsAnswer,
  type DesktopTestsWatch,
  type DesktopWatchBusy,
} from '#shared/desktop-tests';
import { statusPalette } from '@piwitests/run-ui/status-palette';
import {
  DESKTOP_TESTS_SEARCH_FIELDS,
  desktopLastResults,
  desktopTeamResults,
  desktopTestRows,
  desktopTestsSearchValues,
  desktopTestsTree,
  isWatchedNode,
  type DesktopTestNode,
  type DesktopTestsShown,
} from '~/utils/desktop-tests-tree';
import type { ApiResponse } from '~~/types/api';

const emit = defineEmits<{ announce: [text: string] }>();

const hub = useDesktopRunHub();

type Projects = ApiResponse<typeof import('~~/server/api/desktop/tests/projects.get').default>;
type TeamHistory = ApiResponse<typeof import('~~/server/api/desktop/tests/team.get').default>;

const projects = ref<Projects['projects']>([]);
const projectId = useLocalStorage<number | null>('piwi-runs-window-tests-project', null, { initOnMounted: true });
const answer = ref<DesktopTestsAnswer | null>(null);
const loading = ref(false);
const watched = ref<DesktopTestsWatch | null>(null);
const teamHistory = ref<TeamHistory | null>(null);
const query = ref('');
const shown = ref<DesktopTestsShown>('all');
const open = ref(new Set<string>());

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
const SHOWN_ITEMS: Array<{ label: string; value: DesktopTestsShown }> = [
  { label: 'Every result', value: 'all' },
  { label: 'Failed here', value: 'failed' },
  { label: 'Passed here', value: 'passed' },
  { label: 'Not run here', value: 'notRun' },
];
const TEAM_ITEMS: Array<{ label: string; value: DesktopTestsShown }> = [
  { label: 'Failed last on the team instance', value: 'teamFailed' },
  { label: 'Flaky on the team instance', value: 'teamFlaky' },
];
/** The tests the team instance's results name, once it answered for the project. */
const teamTests = computed(() => (teamHistory.value?.status === 'ok' ? teamHistory.value.history.tests : null));
const shownItems = computed(() => (teamTests.value ? [...SHOWN_ITEMS, ...TEAM_ITEMS] : SHOWN_ITEMS));
watch(teamTests, (tests) => {
  if (!tests && (shown.value === 'teamFailed' || shown.value === 'teamFlaky')) shown.value = 'all';
});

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
      answer.value = { projectId: id, tests: [], errors: [], error: errorMessage(error), listedAt: null };
    }
  } finally {
    if (projectId.value === id) loading.value = false;
  }
}

/** What the team instance's results say of the project's tests; nothing when it cannot say. */
async function loadTeam() {
  const id = projectId.value;
  if (id === null) return;
  try {
    const history = await $fetch<TeamHistory>('/api/desktop/tests/team', { query: { projectId: id } });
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
    () => {
      answer.value = null;
      watched.value = null;
      teamHistory.value = null;
      open.value = new Set();
      void loadTests();
      void loadWatch();
      void loadTeam();
    },
    { immediate: true },
  );
});

const results = computed(() => desktopLastResults(hub.state.attempts));
const matches = computed(() => compileTestSearch(parseTestSearch(query.value, DESKTOP_TESTS_SEARCH_FIELDS)));
const filtering = computed(() => query.value.trim() !== '' || shown.value !== 'all');
const teamOf = computed(() => desktopTeamResults(teamTests.value ?? []));
const tree = computed(() =>
  desktopTestsTree(answer.value?.tests ?? [], {
    matches: matches.value,
    shown: shown.value,
    results: results.value,
    team: teamOf.value,
  }),
);
const rows = computed(() => desktopTestRows(tree.value, open.value, filtering.value));
const searchValues = computed(() => desktopTestsSearchValues(answer.value?.tests ?? []));
const watchedKeys = computed(() => new Set((watched.value?.cases ?? []).map(desktopRunCaseKey)));

function toggleOpen(node: DesktopTestNode) {
  const next = new Set(open.value);
  if (next.has(node.key)) next.delete(node.key);
  else next.add(node.key);
  open.value = next;
}

const running = ref<string | null>(null);
async function run(node: DesktopTestNode) {
  if (projectId.value === null || running.value) return;
  running.value = node.key;
  try {
    const started = await $fetch<{ ref: string } | { refused: string }>('/api/desktop/tests/run', {
      method: 'POST',
      body: { projectId: projectId.value, cases: node.cases },
    });
    emit('announce', 'refused' in started ? started.refused : `${node.label} runs.`);
  } catch (error) {
    emit('announce', errorMessage(error));
  } finally {
    running.value = null;
  }
}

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
  const cases = watched.value?.cases ?? [];
  const keys = new Set(node.cases.map(desktopRunCaseKey));
  const on = isWatchedNode(node, watchedKeys.value);
  void setWatched(
    on
      ? cases.filter((c) => !keys.has(desktopRunCaseKey(c)))
      : [...cases, ...node.cases.filter((c) => !watchedKeys.value.has(desktopRunCaseKey(c)))],
  );
  emit(
    'announce',
    on ? `${node.label} no longer runs on change.` : `${node.label} runs again when a file it imports changes.`,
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

const RESULT_WORDS = { passed: 'Passed here', failed: 'Failed here', skipped: 'Skipped here' } as const;
const TEAM_WORDS = { failed: 'Failed last on the team instance', flaky: 'Flaky on the team instance' } as const;

/** List the tests again, and ask the team instance again. */
function refresh() {
  void loadTests(true);
  void loadTeam();
}
</script>

<template>
  <aside
    class="flex min-h-0 shrink-0 flex-col border-default max-lg:max-h-80 max-lg:border-b lg:w-80 lg:border-r"
    aria-label="Tests"
    data-testid="runs-window-tests"
  >
    <div class="flex items-center gap-2 px-3 pt-2">
      <h2 class="text-sm font-semibold text-highlighted">Tests</h2>
      <span class="flex-1" />
      <UButton
        v-if="projectId !== null"
        size="xs"
        color="neutral"
        variant="ghost"
        icon="i-lucide-refresh-cw"
        :loading="loading"
        title="List the tests again"
        aria-label="List the tests again"
        @click="refresh"
      />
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
        <USelect v-model="shown" size="sm" :items="shownItems" aria-label="Last result" />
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
      <div class="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        <p v-if="loading && !answer" class="px-2 text-sm text-muted">Listing the tests…</p>
        <p v-else-if="answer && !rows.length && !answer.error" class="px-2 text-sm text-muted">
          {{ answer.tests.length ? 'No test matches.' : 'Playwright lists no test in this folder.' }}
        </p>
        <ul v-else role="tree" aria-label="Tests">
          <li
            v-for="{ node, depth, open: isOpen } in rows"
            :key="node.key"
            role="treeitem"
            :aria-expanded="node.children.length ? isOpen : undefined"
            :aria-level="depth + 1"
            class="group flex items-center gap-1 rounded px-1 py-0.5 hover:bg-elevated"
            :style="{ paddingLeft: `${depth * 12 + 4}px` }"
            data-testid="runs-window-test-row"
          >
            <UButton
              v-if="node.children.length"
              size="xs"
              color="neutral"
              variant="ghost"
              :icon="isOpen ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
              :aria-label="isOpen ? `Fold ${node.label}` : `Open ${node.label}`"
              :disabled="filtering"
              @click="toggleOpen(node)"
            />
            <span v-else class="w-6 shrink-0" />
            <span
              v-if="node.result"
              class="size-2 shrink-0 rounded-full"
              :class="statusPalette(node.result).bg"
              :title="RESULT_WORDS[node.result]"
              role="img"
              :aria-label="RESULT_WORDS[node.result]"
            />
            <span
              v-if="node.team"
              class="size-2 shrink-0 rounded-full ring-[1.5px] ring-inset"
              :class="statusPalette(node.team).ring"
              :title="TEAM_WORDS[node.team]"
              role="img"
              :aria-label="TEAM_WORDS[node.team]"
              data-testid="runs-window-test-team"
            />
            <span
              class="min-w-0 flex-1 truncate text-sm"
              :class="node.kind === 'file' ? 'font-mono text-xs text-highlighted' : 'text-highlighted'"
              :title="node.line ? `${node.label} · line ${node.line}` : node.label"
            >
              {{ node.label }}
            </span>
            <span v-if="node.kind === 'file' || node.kind === 'describe'" class="shrink-0 text-xs text-muted">
              {{ node.tests }}
            </span>
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-repeat"
              :class="isWatchedNode(node, watchedKeys) ? PRESSED_TOGGLE_CLASS : 'opacity-60 group-hover:opacity-100'"
              :aria-pressed="isWatchedNode(node, watchedKeys)"
              :aria-label="`Run ${node.label} on change`"
              title="Run on change: run it again when a file it imports changes"
              data-testid="runs-window-test-watch"
              @click="toggleWatch(node)"
            />
            <UButton
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-lucide-play"
              :loading="running === node.key"
              :aria-label="`Run ${node.label}`"
              title="Run"
              data-testid="runs-window-test-run"
              @click="run(node)"
            />
          </li>
        </ul>
      </div>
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
  </aside>
</template>
