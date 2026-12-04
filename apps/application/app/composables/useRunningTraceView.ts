import type { TraceModel } from '~~/types/api';
import type { TraceSource } from '~/utils/trace-source';

/** How often the trace view of a running test reads its trace again while the test runs. */
export const RUNNING_TRACE_EVERY_MS = 2000;

/**
 * What the trace view of a running test shows: the attempt it last read, its title, its model, and the source its
 * panes read, a new one each time the trace grew, so the details and the requests of a call that went on are read
 * again.
 */
export interface RunningTraceShown {
  attempt: string;
  title: string | null;
  model: TraceModel;
  source: TraceSource;
}

/** What changes as a trace grows: its actions, those that ended, its events and its errors. */
function grown(model: TraceModel): string {
  const ended = model.actions.filter((action) => action.end !== undefined).length;
  return `${model.actions.length}:${ended}:${model.events.length}:${model.errors.length}`;
}

/**
 * The trace view of a running test, read again every `RUNNING_TRACE_EVERY_MS` from `source` while the page shows:
 * `attempt` names the test it runs now (null between tests), `title` its name. The view keeps what it last read once
 * the test ends; the next test opens afresh, its own selection and filters (`query`, the page's own query, is what its
 * address keeps). The desktop app's trace view of a lane and the run page's of a worker read it alike.
 */
export function useRunningTraceView(options: {
  source: () => TraceSource | null;
  attempt: () => string | null;
  title: () => string | null;
  query: () => Record<string, string>;
}) {
  const route = useRoute();
  const router = useRouter();
  const shown = shallowRef<RunningTraceShown | null>(null);
  /** Why the trace does not show now, in the server's words; null while it reads. */
  const said = ref<string | null>(null);
  let reading = false;

  async function read(): Promise<void> {
    const now = options.attempt();
    const source = options.source();
    if (reading || !source || !now) return;
    reading = true;
    try {
      const answer = await source.model();
      if (options.attempt() !== now) return;
      if (answer.status === 'ok' && answer.model) {
        const before = shown.value?.attempt === now ? shown.value : null;
        if (!before || grown(before.model) !== grown(answer.model)) {
          shown.value = { attempt: now, title: options.title(), model: answer.model, source: { ...source } };
        }
        said.value = null;
      }
    } catch (error) {
      if (options.attempt() === now) said.value = errorMessage(error);
    } finally {
      reading = false;
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  onMounted(() => {
    void read();
    timer = setInterval(() => void read(), RUNNING_TRACE_EVERY_MS);
  });
  onBeforeUnmount(() => {
    if (timer) clearInterval(timer);
  });
  // The next test opens afresh: its own selection, and nothing said of the test before.
  watch(options.attempt, async (next) => {
    if (next && shown.value && shown.value.attempt !== next) {
      shown.value = null;
      said.value = null;
      await router.replace({ query: options.query() });
      clearViewState(route.path);
    }
    if (next) void read();
  });
  // The source opened (the connection its routes are read through): read at once.
  watch(
    () => !!options.source(),
    (open) => {
      if (open) void read();
    },
  );

  const failed = computed(() => !!shown.value?.model.actions.some((a) => a.error));
  return { shown, said, failed, read };
}
