<script setup lang="ts">
/**
 * The run button of the tests selected in a run's test list. A request to one of the person's apps names the selected
 * executions of the run (`{ runId, executionIds }`), at most `RUN_REQUEST_LIMITS.tests.max` of them, and the instance
 * resolves their tests; a CI dispatch cannot name a selection. In the desktop window its one Where is **This
 * computer** (`useThisComputer`): its face re-runs the selection there, and its menu and dialog are This computer's,
 * for the environment of the run. Hidden when neither takes it.
 */
import { RUN_REQUEST_LIMITS } from '@piwitests/core/run-request';
import { retryProjects, type RetryCase } from '~/utils/retry-command';
import type { RunWhat } from '~/composables/useRunPlace';
import type { ShownEnvironment } from '~/composables/useCommandEnvironment';

const props = defineProps<{
  projectId: number;
  projectLabel?: string | null;
  cases: RetryCase[];
  /** The selected executions of the run, which a request to an app names. */
  executionIds: number[];
  runId?: number | null;
  environmentId?: number | null;
  /** The environment the list shows, which a request starts in as the list's commands do. */
  shownEnvironment?: number | ShownEnvironment | null;
  /** Run on my machine is on for the run's project (the run's `machineRuns`). */
  machineRuns?: boolean;
}>();

const selectionWhat = computed<RunWhat>(() => {
  const selected = `${props.cases.length} selected test${props.cases.length === 1 ? '' : 's'}`;
  const max = RUN_REQUEST_LIMITS.tests.max;
  const runId = props.runId;
  return {
    key: 'selection',
    label: 'The selected tests',
    count: props.cases.length,
    tests: props.cases.map((c) => c.title),
    app:
      runId == null
        ? null
        : props.executionIds.length > max
          ? { reason: `A request holds at most ${max} tests: select fewer.` }
          : { source: { runId, executionIds: props.executionIds }, projects: retryProjects(props.cases) },
    ci: null,
    local: { label: `Re-run ${selected}`, cases: props.cases, runTitle: `${selected} of run #${runId}` },
  };
});

const place = await useRunPlace({
  projectId: props.projectId,
  machine: await useRunOnMyMachine(props.projectId, props.machineRuns ?? false),
  whats: () => [selectionWhat.value],
  prefersCi: () => false,
  shownEnvironment: () => props.shownEnvironment,
  thisComputer: {
    projectLabel: () => props.projectLabel,
    sourceRunId: () => props.runId,
    environmentId: () => props.environmentId ?? null,
  },
});
</script>

<template>
  <RunButton :place="place" />
  <RunDialog :place="place" />
</template>
