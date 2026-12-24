<script setup lang="ts">
import type { TestRunDetails, ReportInfo, TestCaseResult } from '~~/types/api';
import { highlightCode } from '@piwitests/run-ui/highlight';
import { RUN_PAGE_ISSUE_QUERY } from '@piwitests/run-ui/run-view';
import { safeHttpUrl } from '#shared/utils/safe-url';
import { readIncidentReview, readRunIncident } from '#shared/run-incident';
import { describeIngestHealth, readIngestHealth } from '#shared/ingest-health';
import {
  MAX_TEST_TAGS,
  mergeExternalIdDuplicates,
  formatTagsTruncatedTests,
  readTagsTruncated,
  tagsTruncatedCount,
  type ExternalIdDuplicateTest,
} from '@piwitests/core/test-meta';
import { readShuffleSeed } from '#shared/utils/run-metadata';
import { runStartedFrom } from '#shared/run-started-from';
import { RUN_PHASE_LABELS, runPhaseDurations } from '#shared/run-phases';
import { readRunCoverageGaps } from '#shared/run-coverage-gaps';
import { coverageGapDetail } from '~/utils/combined-coverage';
import type { LocalRunSet } from '~/composables/useDesktopLocalRuns';
import type { RunWhat } from '~/composables/useRunPlace';
import { retryProjects as retryProjectsOf, type RetryCase } from '~/utils/retry-command';
import { RUN_REQUEST_LIMITS } from '@piwitests/core/run-request';
import { disagreeingFields, serverWarnings } from '#shared/environment-snapshots';
import { commitUrl, detectScmHost } from '#shared/scm-urls';
import { deployedCommitSource } from '#shared/deployed-words';
import { normalizeGitUrl } from '~~/server/utils/scm/git-url';

/**
 * The run page's detail header (the run variant of `DetailHeader`): status,
 * Run #N, the label editor, the kept mark and the marker chip on the first line with the
 * primary action, the branch, pull request and commit the run tested under it
 * when the reporter recorded any (`RunSourceLine`), one facts line with a Details popover for the rest, and one
 * count bar whose segments filter the Tests tab. The `notes` slot leads the lines
 * between the facts and the count bar, for what the page knows of the run while it goes on.
 */
const props = defineProps<{
  testRun: TestRunDetails;
  displayProgress: {
    totalTests: number;
    passedTests: number;
    failedTests: number;
    skippedTests: number;
    /** `test.fixme()` skips — a subset of `skippedTests`. */
    fixmeTests?: number;
    /** Tests ended at a stop (End the test) — a subset of `skippedTests`, marked beside the status. */
    endedAtStopTests?: number;
    didNotRunTests?: number;
    flakyTests?: number;
    /** Tests the run's interruption cut short: in no outcome, known from the loaded cases only. */
    interruptedTests?: number;
  } | null;
  allReports: ReportInfo[];
  totalWastedTime?: number;
  /** The active status filters: the count bar sets them and the Tests list applies them. */
  activeStatuses: string[];
  finalizing?: boolean;
  /** The run's tests as the page shows them while it is live, the streamed ones included. */
  liveCases?: TestCaseResult[] | null;
  /** The page can no longer read the run (deleted, signed out, no access): its status stands still. */
  stopped?: boolean;
}>();

const emit = defineEmits<{
  'toggle-status': [status: string];
  'label-updated': [];
}>();

const toast = useToast();
const config = useRuntimeConfig();
const { onOpenReport } = useDesktopReportLink();

// Create issue about the run: a person's comment, with its tests and clusters attached.
const { hasTracker } = useTrackerStatus();
const { can } = useAuth();
const canFileRunIssue = computed(
  () => hasTracker.value && !!props.testRun?.id && can('issue:create', props.testRun?.projectId),
);
const runIssueOpen = ref(false);
// A link with `?issue=new` (a requested run's progress in Piwi Runner or the desktop app) opens Create issue at once,
// or says why it cannot; the query then goes, so a reload does not open it again.
const route = useRoute();
onMounted(() => {
  const asked = Object.entries(RUN_PAGE_ISSUE_QUERY).every(([key, value]) => route.query[key] === value);
  if (!asked) return;
  if (canFileRunIssue.value) runIssueOpen.value = true;
  else {
    toast.add({
      title: 'Create issue is not available here',
      description: hasTracker.value
        ? 'You cannot create issues in this project.'
        : 'No issue tracker is connected: an administrator connects one in Settings → Integrations.',
      color: 'neutral',
    });
  }
  const query = { ...route.query };
  for (const key of Object.keys(RUN_PAGE_ISSUE_QUERY)) delete query[key];
  void navigateTo({ query, hash: route.hash }, { replace: true });
});

// The environment the page's copied commands and run requests are for: the run's, unless protected or archived.
const shownEnvironment = computed(() => shownEnvironmentOf(props.testRun));
const { environmentId: commandEnvironmentId } = useCommandEnvironment(
  () => props.testRun?.projectId,
  () => shownEnvironment.value,
  { listOnMount: false },
);
/** Why the run may not have tested its environment, one sentence each. */
const environmentWarnings = computed(() => props.testRun?.environmentWarnings ?? []);

const storageStats = computed(() => props.testRun?.storageStats);
const ci = computed(() => props.testRun?.metadata?.ci);

const environmentOpen = ref(false);
const reusedOpen = ref(false);
/** The runner's time zone, locale and OS in one line; null when the run recorded no environment. */
const environmentSummary = computed(() => {
  const env = props.testRun?.environments;
  if (!env) return null;
  const runner = env.runner[0];
  if (runner) {
    const parts = [
      runner.timeZone,
      runner.locale,
      runner.os,
      runner.nodeVersion ? `Node.js ${runner.nodeVersion}` : null,
    ];
    const text = parts.filter(Boolean).join(' · ');
    if (text) return text;
  }
  if (env.browser.length || env.server.length) return `${env.browser.length + env.server.length} recorded`;
  return null;
});
/** What warns about the run's environment: shards that disagree, a server that restarted or whose clock is off. */
const environmentWarning = computed(() => {
  const env = props.testRun?.environments;
  if (!env) return null;
  const differing = disagreeingFields(env.runner);
  if (differing.length) return `shards differ on ${differing.map((f) => f.label).join(', ')}`;
  const warned = env.server.filter((s) => serverWarnings(s).length > 0);
  if (warned.length) return `${warned.length} server${warned.length === 1 ? '' : 's'} to check`;
  return null;
});
const scm = computed(() => props.testRun?.metadata?.scm);
const testedBranch = computed(() => runBranch(props.testRun));
/** A text field of the SCM metadata, which the reporter's wire format does not type-check. */
function scmText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}
/** Whether the reporter recorded any of the code the run tested: a run with none keeps the header's room. */
const hasSource = computed(
  () =>
    !!testedBranch.value || !!scmText(scm.value?.commit) || !!scmText(scm.value?.author) || scm.value?.prNumber != null,
);
/** The repository the run's links point into: its own remote on a host Piwi links to, else the project's. */
const repositoryUrl = computed(() => {
  const remote = normalizeGitUrl(scmText(scm.value?.remoteUrl));
  if (remote && detectScmHost(remote)) return remote;
  return props.testRun?.project?.repositoryUrl ?? remote;
});
/** The application's commit a run of a deployed environment ran against, linked in the run's repository. */
const deployed = computed(() => {
  const found = props.testRun?.deployedCommit;
  if (!found) return null;
  const source = deployedCommitSource(found);
  return {
    short: found.commit.slice(0, 7),
    title: `The application's deployed commit ${found.commit}, ${source}`,
    href: commitUrl(normalizeGitUrl(scm.value?.remoteUrl ?? null), found.commit),
    source,
  };
});
/** A deployed environment whose deployed commit nothing named. */
const deployedUnknown = computed(
  () => props.testRun?.environmentAppFromCheckout === false && !props.testRun?.deployedCommit,
);
/** Where the run started and the editor that steers it (`runStartedFrom`). */
const startedFrom = computed(() => runStartedFrom(props.testRun?.metadata));
const tags = computed(() => props.testRun?.metadata?.tags as string[] | undefined);
const customData = computed(() => props.testRun?.metadata?.customData);
const incident = computed(() => readRunIncident(props.testRun?.metadata));
// The errors Playwright reported outside any test, which explain a failed run its tests do not.
const runErrors = computed(() => props.testRun?.runErrors ?? []);
// The seed of a run Playwright scheduled in random order (`--shuffle`).
const shuffleSeed = computed(() => readShuffleSeed(props.testRun?.metadata));
const { copy } = useCopy();
const incidentReview = computed(() => readIncidentReview(props.testRun?.metadata));
const incidentBadges = computed(() =>
  incident.value
    ? [{ label: 'Incident', color: 'warning' as const, title: 'An environment incident: this run is not counted' }]
    : [],
);
const customDataHtml = computed(() =>
  customData.value ? highlightCode(JSON.stringify(customData.value, null, 2), 'json').html : '',
);

// The run's commit, when it names one coverage can be read at.
const coverageCommit = computed(() => {
  const commit = scm.value?.commit;
  return typeof commit === 'string' && /^[0-9a-f]{7,64}$/i.test(commit) ? commit.toLowerCase() : null;
});
// The backends whose part of the run's server coverage is missing; empty for a run whose coverage is whole.
const coverageGaps = computed(() => readRunCoverageGaps(props.testRun?.serverCoverageGaps));

// What ingest left out or rebuilt, one sentence each; empty for a run stored whole.
const ingestNotes = computed(() => describeIngestHealth(readIngestHealth(props.testRun?.metadata)));
/** External IDs two tests of this run declared, each matched by file, describe path and title instead. */
const externalIdDuplicates = computed(() =>
  mergeExternalIdDuplicates((props.testRun?.metadata as Record<string, unknown> | null)?.externalIdDuplicates),
);
/** The tests whose tags were cut at the limit: how many, and the ones the run recorded. */
const tagsTruncated = computed(() =>
  readTagsTruncated((props.testRun?.metadata as Record<string, unknown> | null)?.tagsTruncated),
);
const tagsTruncatedFact = computed(
  () =>
    `Tags cut at ${MAX_TEST_TAGS} on ${tagsTruncated.value ? formatTagsTruncatedTests(tagsTruncated.value) : '0 tests'}`,
);
const tagsTruncatedHasMore = computed(() =>
  tagsTruncated.value ? tagsTruncatedCount(tagsTruncated.value).atLeast : false,
);
function runTestLabel(test: ExternalIdDuplicateTest): string {
  const where = test.line != null ? `${test.filePath}:${test.line}` : test.filePath;
  return `${where} · ${[...(test.suitePath ?? []), test.title].join(' › ')}`;
}

const showStorage = computed(() => !!(storageStats.value?.totalFiles || props.finalizing));

const passed = computed(() => props.displayProgress?.passedTests ?? props.testRun?.passedTests ?? 0);
const failed = computed(() => props.displayProgress?.failedTests ?? props.testRun?.failedTests ?? 0);
const skipped = computed(() => props.displayProgress?.skippedTests ?? props.testRun?.skippedTests ?? 0);
const fixme = computed(() => props.displayProgress?.fixmeTests ?? 0);
const endedAtStop = computed(() => props.displayProgress?.endedAtStopTests ?? 0);
const endedAtStopTitle = computed(() =>
  endedAtStop.value === 1
    ? 'A test of this run was ended at a stop with End the test: it counts as skipped, not passed'
    : `${endedAtStop.value} tests of this run were ended at a stop with End the test: they count as skipped, not passed`,
);
const total = computed(() => props.displayProgress?.totalTests ?? props.testRun?.totalTests ?? 0);
// Flaky and didn't-run track the live progress too (both are 0 on the persisted
// row until the run finishes), so the bar shows passed-on-retry and didn't-run
// segments while the run is still going instead of only at the end.
const flaky = computed(() => props.displayProgress?.flakyTests ?? props.testRun?.flakyTests ?? 0);
const didNotRun = computed(() => props.displayProgress?.didNotRunTests ?? props.testRun?.didNotRunTests ?? 0);
const interrupted = computed(() => props.displayProgress?.interruptedTests ?? 0);

// The first uploaded report is the run's headline artifact.
const primaryReport = computed(() => props.allReports[0] ?? null);

const {
  failedCases,
  flakyCases,
  allCases,
  everyCase,
  projects: retryProjects,
  copyCommand: copyRetryCommand,
  copied: retryCopied,
  title: retryTitle,
} = useRunRetryCommand(
  () => (runEnded.value ? props.testRun?.testCases : (props.liveCases ?? props.testRun?.testCases)),
  () => props.testRun?.projectId,
  () => commandEnvironmentId.value,
);

/**
 * Whether Copy retry command leads (a red run) or the report (a green one): decided once the run has ended, from its
 * failed tests, and kept for the page view, until the run goes on again. A run still going leads with neither: Copy
 * retry command stays a secondary action for the tests that failed so far.
 */
const retryIsPrimary = ref(false);
const runEnded = computed(
  () =>
    !!props.testRun && !['running', 'initializing', 'finalizing'].includes(props.testRun.status) && !props.finalizing,
);
/** The clock the header's "… ago" texts are measured against: it ticks, so they keep up while the page stays open. */
const clock = useTimestamp({ scheduler: (update) => useIntervalFn(update, 30_000) });
/** How long ago the run started, in words, measured against `clock`. */
const startedAgo = computed(() => formatRelativeTime(props.testRun?.startTime, clock.value));

/**
 * How long the global setup, the tests and the global teardown took, in the place of the run's duration, once a run
 * that names its setup or its teardown ended. The shards of a run go through theirs side by side: the longest is said.
 */
const phaseFacts = computed(() => {
  const run = props.testRun;
  if (!run || run.status === 'running') return [];
  const durations = runPhaseDurations(run.setupSteps);
  if (durations.setup === null && durations.teardown === null) return [];
  const sharded = (run.shardTotal ?? 0) > 1;
  const titles = {
    setup: 'The config’s global setup, before the tests: the run’s duration starts after it',
    tests: 'From the start of the workers to the end of the last test',
    teardown: 'The config’s global teardown, after the last test',
  };
  return (['setup', 'tests', 'teardown'] as const).flatMap((phase) => {
    const ms = durations[phase];
    if (ms === null) return [];
    const took = `${formatDuration(ms)}${sharded ? ', on the shard that took the longest' : ''}`;
    return [{ phase, ms, label: RUN_PHASE_LABELS[phase], title: `${took}. ${titles[phase]}` }];
  });
});
/** When the run ended, from its start and duration, for what the header reads again just after the end. */
const runEndedAt = computed(() => {
  const start = props.testRun?.startTime ? new Date(props.testRun.startTime).getTime() : Number.NaN;
  const duration = props.testRun?.duration;
  return Number.isNaN(start) || duration == null ? null : new Date(start + duration).toISOString();
});
let primaryDecided = false;
watch(
  runEnded,
  (ended) => {
    if (!ended) {
      primaryDecided = false;
      retryIsPrimary.value = false;
    } else if (!primaryDecided) {
      primaryDecided = true;
      retryIsPrimary.value = failedCases.value.length > 0;
    }
  },
  { immediate: true },
);
/** Whether Copy retry command shows: on a red run, and on a live one once a test failed. */
const retryShown = computed(() => retryIsPrimary.value || (!runEnded.value && failedCases.value.length > 0));

/** Past this many tests, a re-run of the whole run runs their files rather than naming every test. */
const MAX_TESTS_IN_A_WHOLE_RUN = 200;

const desktopBridge = ref(false);
onMounted(() => {
  desktopBridge.value = !!tauriCore();
});

/** What a run on this computer runs of the run's tests: by `file:line`, or past 200 tests by their files. */
const localSets = computed(() => {
  const runLabel = `run #${props.testRun?.id}`;
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  const set = (cases: RetryCase[], what: string): LocalRunSet | null =>
    cases.length
      ? { label: `Re-run ${count(cases.length, what)}`, cases, runTitle: `${count(cases.length, what)} of ${runLabel}` }
      : null;
  const files = new Set(allCases.value.map((c) => c.filePath)).size;
  const whole: LocalRunSet | null =
    allCases.value.length > MAX_TESTS_IN_A_WHOLE_RUN
      ? {
          label: `Re-run the ${count(files, 'file')} of the run`,
          cases: allCases.value,
          runTitle: `The ${count(files, 'file')} of ${runLabel}`,
          options: { mode: 'file' },
        }
      : allCases.value.length
        ? {
            label: `Re-run all ${count(allCases.value.length, 'test')}`,
            cases: allCases.value,
            runTitle: `All ${count(allCases.value.length, 'test')} of ${runLabel}`,
          }
        : null;
  return { failed: set(failedCases.value, 'failed test'), flaky: set(flakyCases.value, 'flaky test'), whole };
});

/**
 * What the run button runs from a run: its failed tests when it has some (a re-run, which picks CI's default action
 * first), and every test. An app runs the run's own tests, at most `RUN_REQUEST_LIMITS.tests.max`; CI runs the
 * action's whole suite on the run's branch. In the desktop window, this computer runs them too, and its flaky tests,
 * before every test.
 */
const runWhats = computed<RunWhat[]>(() => {
  const runId = props.testRun?.id;
  if (!runId) return [];
  const max = RUN_REQUEST_LIMITS.tests.max;
  const tooMany = { reason: `A request holds at most ${max} tests.` };
  const whats: RunWhat[] = [];
  const failed = failedCases.value;
  if (failed.length) {
    whats.push({
      key: 'failed',
      label: 'The failed tests',
      count: failed.length,
      tests: failed.map((c) => c.title),
      app: failed.length <= max ? { source: { runId, tests: 'failed' }, projects: retryProjects.value } : tooMany,
      ci: { source: { runId, tests: 'failed' } },
      local: localSets.value.failed,
    });
  }
  const flaky = localSets.value.flaky;
  if (flaky && desktopBridge.value) {
    whats.push({
      key: 'flaky',
      label: 'The flaky tests',
      count: flaky.cases.length,
      tests: flaky.cases.map((c) => c.title),
      app: { reason: 'A request to your app names a run’s failed tests or all of them.' },
      ci: null,
      local: flaky,
    });
  }
  const every = everyCase.value;
  if (every.length) {
    whats.push({
      key: 'all',
      label: 'Every test',
      count: every.length,
      app: every.length <= max ? { source: { runId, tests: 'all' }, projects: retryProjectsOf(every) } : tooMany,
      ci: {
        source: { runId },
        note: 'On CI, the action’s whole suite runs on the run’s branch: it differs from this run’s tests when the run ran some of them only.',
      },
      local: localSets.value.whole,
    });
  }
  return whats;
});
const runPlace = await useRunPlace({
  projectId: props.testRun.projectId,
  machine: await useRunOnMyMachine(props.testRun.projectId, props.testRun.machineRuns ?? false),
  whats: () => runWhats.value,
  prefersCi: () => failedCases.value.length > 0,
  shownEnvironment: () => shownEnvironment.value,
  thisComputer: {
    projectLabel: () => props.testRun?.project?.label ?? props.testRun?.project?.name,
    sourceRunId: () => props.testRun?.id,
    environmentId: () => props.testRun?.environmentId ?? null,
  },
});

// ── Label editor ──────────────────────────────────────────────────────────
const labelInput = ref('');
const editingLabel = ref(false);
const savingLabel = ref(false);
let labelCancelled = false;
const labelInputRef = ref<HTMLInputElement | null>(null);

function startEditLabel() {
  labelCancelled = false;
  labelInput.value = props.testRun?.label ?? '';
  editingLabel.value = true;
  nextTick(() => labelInputRef.value?.focus());
}

async function saveLabel() {
  if (savingLabel.value) return;
  if (labelCancelled) {
    labelCancelled = false;
    return;
  }
  const run = props.testRun;
  if (!run) return;
  savingLabel.value = true;
  try {
    await $fetch(`/api/test-runs/${run.id}`, { method: 'PATCH', body: { label: labelInput.value || null } });
    editingLabel.value = false;
    emit('label-updated');
  } catch (error: unknown) {
    const msg =
      error && typeof error === 'object' && 'data' in error
        ? (error.data as { message?: string })?.message
        : 'Failed to save label';
    toast.add({ title: 'Error', description: msg || 'Failed to save label', color: 'error' });
  } finally {
    savingLabel.value = false;
  }
}

function cancelEditLabel() {
  labelCancelled = true;
  editingLabel.value = false;
}

function onLabelKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') saveLabel();
  else if (e.key === 'Escape') cancelEditLabel();
}
</script>

<template>
  <DetailHeader
    :status="testRun?.status ?? ''"
    :status-still="stopped"
    :title="`Run #${testRun?.id}`"
    :badges="incidentBadges"
    data-shot="run-header"
    data-tour="run-header"
  >
    <template #badges-extra>
      <!-- The label editor sits right after the title. -->
      <template v-if="editingLabel">
        <input
          ref="labelInputRef"
          v-model="labelInput"
          type="text"
          placeholder="Add a label..."
          class="inline-block w-44 text-sm font-normal border-b border-dashed border-zinc-400 bg-transparent outline-none focus:border-primary px-0.5 py-0"
          @keydown="onLabelKeydown"
          @blur="saveLabel"
        />
        <UIcon v-if="savingLabel" name="i-lucide-loader-circle" class="size-3.5 text-zinc-400 animate-spin shrink-0" />
      </template>
      <template v-else>
        <span
          v-if="testRun?.label"
          role="button"
          tabindex="0"
          class="text-sm font-normal text-muted cursor-pointer hover:text-default border-b border-dashed border-transparent hover:border-zinc-400"
          @click="startEditLabel"
          @keydown.enter="startEditLabel"
          >{{ testRun.label }}</span
        >
        <button
          v-else
          class="text-xs text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 border-b border-dashed border-transparent hover:border-zinc-400"
          title="Add a label"
          @click="startEditLabel"
        >
          + label
        </button>
      </template>

      <!-- A mark on the run's outcome: its status stays as it is. -->
      <UTooltip v-if="endedAtStop > 0" :text="endedAtStopTitle">
        <span class="shrink-0 text-xs text-muted" data-shot="run-ended-at-stop">{{
          endedAtStopMark(endedAtStop)
        }}</span>
      </UTooltip>

      <UTooltip v-if="testRun?.keptAt" :text="describeKeep(testRun)">
        <span class="shrink-0 inline-flex items-center gap-1 text-xs text-muted" data-shot="run-kept">
          <UIcon name="i-lucide-lock" class="size-3.5" />
          Kept
        </span>
      </UTooltip>

      <UTooltip v-if="testRun?.precedingMarker" :text="`This run started after: ${testRun.precedingMarker.label}`">
        <NuxtLink :to="`/projects/${testRun.projectId}?tab=timeline`" class="shrink-0 inline-flex items-center gap-1">
          <span class="text-xs text-muted">After</span>
          <MarkerBadge :marker="testRun.precedingMarker" size="xs" />
        </NuxtLink>
      </UTooltip>
    </template>

    <template v-if="hasSource" #subtitle>
      <RunSourceLine
        :branch="testedBranch"
        :branch-pending="testRun.status === 'initializing'"
        :base-branch="scmText(scm?.baseBranch)"
        :pr-number="scm?.prNumber"
        :commit="scmText(scm?.commit)"
        :commit-message="scmText(scm?.commitMessage)"
        :author="scmText(scm?.author)"
        :repository-url="repositoryUrl"
      />
    </template>

    <template #primary>
      <!-- Copy retry command (with a mode picker) leads on a red run, the run button in the
           desktop app, which re-runs the failed tests there; the report leads on a green one,
           where the desktop app's run button re-runs the flaky tests, else all of them. -->
      <!-- The copy's fallback selects a hidden textarea: focus leaving the menu keeps it open. -->
      <UPopover v-if="retryShown && !desktopBridge" :content="KEEP_OPEN_ON_FOCUS_OUT">
        <UButton
          size="xs"
          :color="retryIsPrimary ? 'primary' : 'neutral'"
          :variant="retryIsPrimary ? 'solid' : 'outline'"
          :icon="retryCopied ? 'i-lucide-check' : 'i-lucide-clipboard'"
          :title="retryTitle"
          aria-label="Copy retry command"
          data-tour="run-retry-command"
          @click="copyRetryCommand()"
        >
          <span class="hidden sm:inline">Copy retry command</span>
        </UButton>
        <template #content>
          <RetryCommandOptions
            v-model:environment-id="commandEnvironmentId"
            :projects="retryProjects"
            :project-id="testRun?.projectId"
          />
        </template>
      </UPopover>

      <RunButton :place="runPlace" :primary="retryIsPrimary && desktopBridge" />
      <RunDialog :place="runPlace" />

      <UButton
        v-if="primaryReport"
        :href="fileApiUrl(primaryReport.path, null, config.app?.baseURL)"
        :icon="reportIcon(primaryReport.type)"
        target="_blank"
        size="xs"
        :color="retryIsPrimary ? 'neutral' : 'primary'"
        :variant="retryIsPrimary ? 'outline' : 'solid'"
        :aria-label="primaryReport.label"
        :title="
          primaryReport.size ? `${primaryReport.label} · ${formatBytes(primaryReport.size)}` : primaryReport.label
        "
        @click="onOpenReport($event, primaryReport)"
      >
        <span class="hidden sm:inline">{{ primaryReport.label }}</span>
      </UButton>

      <UButton
        v-if="canFileRunIssue"
        size="xs"
        color="neutral"
        variant="outline"
        icon="i-simple-icons-jira"
        aria-label="Create issue"
        data-tour="run-create-issue"
        @click="runIssueOpen = true"
      >
        <span class="hidden sm:inline">Create issue</span>
      </UButton>
      <CreateIssueModal
        v-if="canFileRunIssue && testRun"
        v-model:open="runIssueOpen"
        entity-type="test_run"
        :entity-id="testRun.id"
        @created="emit('label-updated')"
        @queued="emit('label-updated')"
      />
    </template>

    <template #facts>
      <ClientOnly>
        <span :title="prettyDateFormat(testRun?.startTime)">Started {{ startedAgo }}</span>
      </ClientOnly>
      <span v-if="startedFrom" data-testid="run-started-from">from {{ startedFrom }}</span>
      <template v-if="phaseFacts.length > 0">
        <template v-for="fact in phaseFacts" :key="fact.phase">
          <span class="text-dimmed">·</span>
          <span :title="fact.title" class="whitespace-nowrap" :data-testid="`run-phase-${fact.phase}`">
            {{ fact.label }} <DurationValue :ms="fact.ms" no-title />
          </span>
        </template>
      </template>
      <template v-else-if="testRun?.duration">
        <span class="text-dimmed">·</span>
        <DurationValue :ms="testRun.duration" />
      </template>
      <ClientOnly>
        <RunCoverageFact
          v-if="testRun?.projectId && (coverageCommit || coverageGaps.length)"
          :project-id="testRun.projectId"
          :commit="coverageCommit"
          :gaps="coverageGaps"
        />
      </ClientOnly>
      <template v-if="testRun?.environment">
        <span class="text-dimmed">·</span>
        <EnvironmentBadge :name="testRun.environmentName ?? testRun.environment" :label="testRun.environment" />
        <template v-if="deployed">
          <a
            v-if="deployed.href"
            :href="deployed.href"
            target="_blank"
            rel="noopener"
            class="hover:underline decoration-dotted underline-offset-2"
            :title="deployed.title"
            data-testid="run-deployed-commit"
            >app <code class="font-mono">{{ deployed.short }}</code></a
          >
          <span v-else :title="deployed.title" data-testid="run-deployed-commit"
            >app <code class="font-mono">{{ deployed.short }}</code></span
          >
        </template>
      </template>
      <template v-if="(testRun?.reusedCount ?? 0) > 0">
        <span class="text-dimmed">·</span>
        <button
          type="button"
          class="hover:underline decoration-dotted underline-offset-2 cursor-pointer"
          title="The tests this run skipped because an earlier pass ran their unchanged code"
          data-reused-open
          @click="reusedOpen = true"
        >
          {{ testRun.reusedCount }} reused
        </button>
        <UModal v-model:open="reusedOpen" title="Reused tests" :ui="{ content: 'max-w-3xl' }">
          <template #body>
            <RunReusedTests
              :run-id="testRun.id"
              :project-key="testRun.projectId"
              :project-name="testRun.project?.name"
            />
          </template>
        </UModal>
      </template>
      <template v-if="ingestNotes.length">
        <span class="text-dimmed">·</span>
        <span :title="ingestNotes.join('\n')" data-shot="run-ingest-fact">{{
          ingestNotes.length === 1 ? '1 ingest note' : `${ingestNotes.length} ingest notes`
        }}</span>
      </template>
      <template v-if="externalIdDuplicates.length">
        <span class="text-dimmed">·</span>
        <span
          class="text-warning"
          :title="externalIdDuplicates.map((d) => `${d.externalId}: ${d.tests.length} tests`).join('\n')"
          data-testid="run-external-id-duplicates-fact"
          >{{
            externalIdDuplicates.length === 1
              ? '1 duplicate test ID'
              : `${externalIdDuplicates.length} duplicate test IDs`
          }}</span
        >
      </template>
      <template v-if="tagsTruncated">
        <span class="text-dimmed">·</span>
        <span
          class="text-warning"
          :title="tagsTruncated.examples.map(runTestLabel).join('\n')"
          data-testid="run-tags-truncated-fact"
          data-shot="run-tags-truncated-fact"
          >{{ tagsTruncatedFact }}</span
        >
      </template>
      <template v-if="ci?.buildNumber || ci?.buildUrl">
        <span class="text-dimmed">·</span>
        <a
          v-if="safeHttpUrl(ci?.buildUrl)"
          :href="safeHttpUrl(ci?.buildUrl) ?? undefined"
          target="_blank"
          class="text-primary hover:underline"
          >{{ ci?.buildNumber ? `Build #${ci.buildNumber}` : 'View build' }}</a
        >
        <span v-else>Build #{{ ci.buildNumber }}</span>
      </template>
    </template>

    <template #details>
      <div
        v-if="testRun?.shardTotal && testRun.shardTotal > 1"
        class="flex items-center gap-1.5"
        data-tour="run-shards"
      >
        <span class="text-muted">Shards</span>
        <span class="font-medium">{{ testRun.shardsFinished ?? 0 }}/{{ testRun.shardTotal }}</span>
        <HelpHint topic="run.partial" />
      </div>
      <div v-if="testRun?.playwrightVersion || testRun?.reporterVersion" class="flex items-center gap-1.5">
        <span class="text-muted">Versions</span>
        <span class="font-medium">
          <template v-if="testRun?.playwrightVersion">Playwright v{{ testRun.playwrightVersion }}</template>
          <template v-if="testRun?.playwrightVersion && testRun?.reporterVersion"> · </template>
          <template v-if="testRun?.reporterVersion">Piwi v{{ testRun.reporterVersion }}</template>
        </span>
      </div>
      <div v-if="environmentSummary" class="flex items-start gap-1.5 min-w-0" data-tour="run-environment">
        <span class="text-muted shrink-0 inline-flex items-center gap-1"
          >Environment <HelpHint topic="run-environment"
        /></span>
        <span class="min-w-0">
          <button
            type="button"
            class="text-left break-words hover:underline decoration-dotted underline-offset-2 cursor-pointer"
            title="Where this run executed"
            data-environment-open
            @click="environmentOpen = true"
          >
            {{ environmentSummary }}
          </button>
          <span v-if="environmentWarning" class="text-highlighted" data-environment-warning>
            · {{ environmentWarning }}</span
          >
        </span>
      </div>
      <div
        v-if="deployed || deployedUnknown || testRun?.environmentAppFromCheckout"
        class="flex items-start gap-1.5 min-w-0"
        data-testid="run-application"
        data-tour="run-deployed-commit"
      >
        <span class="text-muted shrink-0 inline-flex items-center gap-1"
          >Application <HelpHint topic="run.deployedCommit"
        /></span>
        <span v-if="deployed" class="min-w-0 break-words"
          >Deployed <code class="font-mono" :title="deployed.title">{{ deployed.short }}</code
          >, {{ deployed.source }}</span
        >
        <span v-else-if="deployedUnknown" class="min-w-0 break-words"
          >Deployed, at a commit nothing reported: it may differ from the run's commit</span
        >
        <span v-else>Built from the run's checkout</span>
      </div>
      <UModal v-model:open="environmentOpen" title="Run environment" :ui="{ content: 'max-w-3xl' }">
        <template #body>
          <RunEnvironmentDetails v-if="testRun?.environments" :environments="testRun.environments" />
        </template>
      </UModal>
      <div v-if="shuffleSeed" class="flex items-center gap-1.5">
        <span class="text-muted inline-flex items-center gap-1">Order <HelpHint topic="run.shuffle" /></span>
        <span>Shuffled, seed</span>
        <button
          type="button"
          class="font-mono hover:underline decoration-dotted underline-offset-2 cursor-pointer"
          :title="`Copy --shuffle ${shuffleSeed}`"
          @click="copy(`--shuffle ${shuffleSeed}`, { toast: `Copied --shuffle ${shuffleSeed}` })"
        >
          {{ shuffleSeed }}
        </button>
      </div>
      <div class="flex items-center gap-x-3 gap-y-1 flex-wrap">
        <span
          v-if="phaseFacts.length > 0 && testRun?.duration"
          class="inline-flex items-center gap-1"
          title="From the start of the tests to the end of the run, its teardown included"
          data-testid="run-total-duration"
        >
          <span class="text-muted">Duration</span><DurationValue :ms="testRun.duration" class="font-medium" no-title />
        </span>
        <span v-if="testRun?.avgTestDuration" class="inline-flex items-center gap-1">
          <span class="text-muted">Avg</span><DurationValue :ms="testRun.avgTestDuration" class="font-medium" />
        </span>
        <span v-if="testRun?.p90TestDuration" class="inline-flex items-center gap-1">
          <span class="text-muted">P90</span><DurationValue :ms="testRun.p90TestDuration" class="font-medium" />
        </span>
        <span v-if="totalWastedTime && totalWastedTime > 0" class="inline-flex items-center gap-1">
          <span class="text-muted">Wasted</span>
          <DurationValue :ms="totalWastedTime" class="font-medium text-amber-600 dark:text-amber-400" />
        </span>
      </div>
      <div class="flex items-start gap-1.5" data-tour="run-retention">
        <span class="text-muted shrink-0 inline-flex items-center gap-1">Retention <HelpHint topic="run.keep" /></span>
        <span v-if="testRun?.keptAt">
          {{ describeKeep(testRun) }}
          <ClientOnly>
            <span class="text-muted"> · <ClientDate :date="testRun.keptAt" :now="clock" relative /></span>
          </ClientOnly>
        </span>
        <span v-else>Not kept — retention deletes it once it is old enough</span>
      </div>
      <div
        v-if="ingestNotes.length"
        class="flex items-start gap-1.5"
        data-shot="run-ingest-health"
        data-tour="run-ingest"
      >
        <span class="text-muted shrink-0 inline-flex items-center gap-1"
          >Ingest <HelpHint topic="run.ingestHealth"
        /></span>
        <ul class="space-y-1">
          <li v-for="note in ingestNotes" :key="note">{{ note }}</li>
        </ul>
      </div>
      <div v-if="externalIdDuplicates.length" class="flex items-start gap-1.5" data-testid="run-external-id-duplicates">
        <span class="text-muted shrink-0 inline-flex items-center gap-1"
          >Duplicate IDs <HelpHint topic="run.externalIdDuplicates"
        /></span>
        <ul class="space-y-1 min-w-0">
          <li v-for="duplicate in externalIdDuplicates" :key="duplicate.externalId">
            <TestIdChip :external-id="duplicate.externalId" class="mr-1.5" />
            <span class="text-muted">declared by {{ duplicate.tests.length }} tests:</span>
            <ul class="ml-4 break-words">
              <li v-for="test in duplicate.tests" :key="runTestLabel(test)" class="text-xs text-muted">
                {{ runTestLabel(test) }}
              </li>
            </ul>
          </li>
        </ul>
      </div>
      <div
        v-if="tagsTruncated"
        class="flex items-start gap-1.5"
        data-testid="run-tags-truncated"
        data-shot="run-tags-truncated"
        data-tour="run-tags-truncated"
      >
        <span class="text-muted shrink-0 inline-flex items-center gap-1"
          >Tags cut <HelpHint topic="run.tagsTruncated"
        /></span>
        <ul class="space-y-1 min-w-0 break-words">
          <li v-for="test in tagsTruncated.examples" :key="runTestLabel(test)" class="text-xs text-muted">
            {{ runTestLabel(test) }}
            ({{ test.dropped === 1 ? '1 tag' : `${test.dropped} tags` }} dropped)
          </li>
          <li v-if="tagsTruncatedHasMore" class="text-xs text-muted">and possibly more</li>
        </ul>
      </div>
      <div
        v-if="coverageGaps.length"
        class="flex items-start gap-1.5"
        data-shot="run-coverage-gaps"
        data-tour="run-coverage-gaps"
      >
        <span class="text-muted shrink-0 inline-flex items-center gap-1"
          >Coverage <HelpHint topic="run.coverageIncomplete"
        /></span>
        <ClientOnly>
          <ul class="space-y-1">
            <li v-for="gap in coverageGaps" :key="`${gap.origin}-${gap.reason}`">
              {{ coverageGapDetail(gap, prettyDateFormat) }}
            </li>
          </ul>
        </ClientOnly>
      </div>
      <div v-if="showStorage" class="flex items-center gap-1.5">
        <span class="text-muted">Storage</span>
        <RunStorageChip :storage-stats="storageStats" :reports="allReports" :finalizing="finalizing" />
      </div>
      <div v-if="tags?.length" class="flex items-start gap-1.5">
        <span class="text-muted mt-0.5">Tags</span>
        <div class="flex flex-wrap gap-1">
          <UBadge v-for="tag in tags" :key="tag" color="neutral" variant="soft" size="xs">{{ tag }}</UBadge>
        </div>
      </div>
      <div class="flex items-start gap-1.5" data-tour="run-links">
        <span class="text-muted mt-0.5 inline-flex items-center gap-1">Links <HelpHint topic="run.metadata" /></span>
        <EntityLinks
          entity-type="test_run"
          :entity-id="testRun.id"
          :links="testRun.links ?? null"
          @updated="emit('label-updated')"
        />
      </div>
      <RunIncidentLine
        v-if="testRun?.id && !incident"
        variant="action"
        :run-id="testRun.id"
        :project-id="testRun.projectId"
        :incident="null"
        :review="incidentReview"
        @changed="emit('label-updated')"
      />
      <div v-if="customData">
        <span class="text-muted">Custom data</span>
        <pre
          class="mt-1 bg-zinc-50 dark:bg-zinc-900 p-2 rounded text-xs font-mono overflow-x-auto max-h-48 overflow-y-auto"
        ><code v-html="customDataHtml" /></pre>
      </div>
    </template>

    <template #below>
      <div class="space-y-3 empty:hidden">
        <slot name="notes" />
        <div
          v-if="environmentWarnings.length"
          class="flex items-start gap-2 text-sm"
          data-testid="run-environment-warnings"
          data-shot="run-environment-warnings"
        >
          <UIcon name="i-lucide-triangle-alert" class="size-4 shrink-0 mt-0.5 text-warning" aria-hidden="true" />
          <ul class="space-y-0.5 text-highlighted leading-relaxed">
            <li v-for="warning in environmentWarnings" :key="warning">{{ warning }}</li>
          </ul>
        </div>
        <RunErrors
          v-if="runErrors.length"
          :errors="runErrors"
          :project-key="testRun.projectId"
          :project-name="testRun.project?.name"
        />
        <RunIncidentLine
          v-if="incident"
          variant="line"
          :run-id="testRun.id"
          :project-id="testRun.projectId"
          :incident="incident"
          :review="incidentReview"
          @changed="emit('label-updated')"
        />
        <RunTestManagementSync
          v-if="testRun?.id && runEnded"
          :run-id="testRun.id"
          :project-id="testRun.projectId"
          :ended-at="runEndedAt"
          @changed="emit('label-updated')"
        />
      </div>
    </template>

    <template #count-bar>
      <RunCountBar
        :passed="passed"
        :failed="failed"
        :flaky="flaky"
        :skipped="skipped"
        :fixme="fixme"
        :did-not-run="didNotRun"
        :interrupted="interrupted"
        :total="total"
        :active-statuses="activeStatuses"
        @toggle-status="emit('toggle-status', $event)"
      />
    </template>
  </DetailHeader>
</template>
