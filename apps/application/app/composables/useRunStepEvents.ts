import { shallowRef, watch, type Ref } from 'vue';
import type { ExecutionStepEvents } from '#shared/handlers/test-runs';
import type { TestCaseResult, TestStepEvent } from '~~/types/api';

/**
 * The step events of a run's executions, for a page that reads the run without them (`?stepEvents=false`): read when
 * `wanted` holds, once for each read of the run (`run`), so an execution stored since the last one has its own.
 * `withStepEvents` gives each case the events read for it, unless it carries its own (an attempt a live run just
 * ended).
 */
export function useRunStepEvents(runId: number, wanted: Ref<boolean>, run: Ref<unknown>) {
  const byExecution = shallowRef<ReadonlyMap<number, TestStepEvent[]>>(new Map());
  let started = 0;
  /** The read of the run the events were last asked for. */
  let readFor: unknown;

  async function read(): Promise<void> {
    const id = ++started;
    try {
      const { executions } = await $fetch<{ executions: ExecutionStepEvents[] }>(`/api/test-runs/${runId}/step-events`);
      if (id === started) byExecution.value = new Map(executions.map((e) => [e.executionId, e.stepEvents]));
    } catch {
      // The events of the last read that answered stay, and the next time `wanted` holds asks again.
      if (id === started) readFor = undefined;
    }
  }

  watch(
    [wanted, run],
    ([want, current]) => {
      if (!want || !import.meta.client || current === readFor) return;
      readFor = current;
      void read();
    },
    { immediate: true },
  );

  function withStepEvents(cases: TestCaseResult[]): TestCaseResult[] {
    const known = byExecution.value;
    if (known.size === 0) return cases;
    return cases.map((tc) => {
      if (tc.stepEvents != null) return tc;
      const stepEvents = known.get(tc.executionId);
      return stepEvents ? { ...tc, stepEvents } : tc;
    });
  }

  return { withStepEvents };
}
