<script setup lang="ts">
/**
 * The run dialog of one spec file of a run, which its group in the run's test list opens (`open`): a request to one of
 * the person's apps names the file (`{ runId, filePath }`), and the instance resolves the file's tests of the run, at
 * most `RUN_REQUEST_LIMITS.tests.max`. CI and This computer do not run a file from here. The list offers it only where
 * the person's apps take requests for the project.
 */
import { RUN_REQUEST_LIMITS } from '@piwitests/core/run-request';
import { retryProjects, type RetryCase } from '~/utils/retry-command';
import type { RunWhat } from '~/composables/useRunPlace';
import type { ShownEnvironment } from '~/composables/useCommandEnvironment';

const props = defineProps<{
  projectId: number;
  runId: number;
  machineRuns: boolean;
  /** The environment the list shows, which the request starts in as the list's commands do. */
  shownEnvironment?: number | ShownEnvironment | null;
}>();
defineExpose({ open });

const place = await useRunPlace({
  projectId: props.projectId,
  machine: await useRunOnMyMachine(props.projectId, props.machineRuns),
  whats: () => [],
  prefersCi: () => false,
  shownEnvironment: () => props.shownEnvironment,
});

/** Opens the dialog on one spec file, with its tests of the run. */
function open(filePath: string, cases: RetryCase[]) {
  const max = RUN_REQUEST_LIMITS.tests.max;
  const what: RunWhat = {
    key: 'file',
    label: filePath,
    count: cases.length,
    tests: cases.map((c) => c.title),
    app:
      cases.length > max
        ? { reason: `A request holds at most ${max} tests: run a test or a selection of this file.` }
        : { source: { runId: props.runId, filePath }, projects: retryProjects(cases) },
    ci: null,
  };
  void place.openDialog({ whats: [what] });
}
</script>

<template>
  <RunDialog :place="place" />
</template>
