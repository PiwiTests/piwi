import type { TraceModel } from '~~/types/api';
import type { TraceSource } from '~/utils/trace-source';

/** How often the trace view of a running test reads its trace again while the test runs. */
export const RUNNING_TRACE_EVERY_MS = 2000;

/** A read that has not answered for this long no longer holds the next one back. */
const READ_GIVEN_UP_MS = 20_000;

/**
 * What the trace view of a running test shows: the attempt it last read, its title, its model, and the source its
 * panes read, a new one each time the trace grew, its call log too, or the source changed, so the details and the
 * requests of a call that went on are read again.
 */
export interface RunningTraceShown {
  attempt: string;
  title: string | null;
  model: TraceModel;
  source: TraceSource;
  /** The source it was read from, which a new connection replaces. */
  from: TraceSource;
  /** What grew of the trace when it was read (`grown`). */
  grown: string;
}

/** The HTTP status of a failed read, when it has one. */
function statusOf(error: unknown): number | null {
  const status =
    (error as { statusCode?: unknown; status?: unknown } | null)?.statusCode ??
    (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

/** What changes as a trace grows: its actions, those that ended, its events, its errors and its call log's lines. */
function grown(model: TraceModel, logLines: number | undefined): string {
  const ended = model.actions.filter((action) => action.end !== undefined).length;
  return `${model.actions.length}:${ended}:${model.events.length}:${model.errors.length}:${logLines ?? 0}`;
}

/**
 * The trace view of a running test, read again every `RUNNING_TRACE_EVERY_MS` from `source` while the page shows:
 * `attempt` names the test it runs now (null between tests), `title` its name. The view keeps what it last read once
 * the test ends; the next test opens afresh, its own selection and filters (`query`, the page's own query, is what its
 * address keeps). A 409, Inspect not yet open where the source reads, is said only when the next read answers it too;
 * the model's `note`, why no more of the trace comes, is said above the view. The desktop app's trace view of a lane
 * and the run page's of a worker read it alike.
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
  /** When the read in flight started; null with none. */
  let readingSince: number | null = null;
  /** Whether the last read was refused with a 409. */
  let refusedBefore = false;

  async function read(): Promise<void> {
    const now = options.attempt();
    const source = options.source();
    if (!source || !now) return;
    if (readingSince !== null && Date.now() - readingSince < READ_GIVEN_UP_MS) return;
    const started = Date.now();
    readingSince = started;
    try {
      const answer = await source.model();
      // A read given up on, a newer one begun since, or another test or connection: its answer is dropped.
      if (readingSince !== started || options.attempt() !== now || options.source() !== source) return;
      refusedBefore = false;
      if (answer.status === 'ok' && answer.model) {
        const before = shown.value?.attempt === now ? shown.value : null;
        const grew = grown(answer.model, answer.logLines);
        if (!before || before.from !== source || before.grown !== grew) {
          shown.value = {
            attempt: now,
            title: options.title(),
            model: answer.model,
            source: { ...source },
            from: source,
            grown: grew,
          };
        }
        said.value = answer.note ?? null;
      }
    } catch (error) {
      if (readingSince !== started || options.attempt() !== now) return;
      const refused = statusOf(error) === 409;
      if (!refused || refusedBefore) said.value = errorMessage(error);
      refusedBefore = refused;
    } finally {
      if (readingSince === started) readingSince = null;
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
    said.value = null;
    refusedBefore = false;
    if (next && shown.value && shown.value.attempt !== next) {
      shown.value = null;
      await router.replace({ query: options.query() });
      clearViewState(route.path);
    }
    if (next) void read();
  });
  // The source opened, or a new connection replaced it: read at once.
  watch(options.source, (open) => {
    if (open) void read();
  });

  const failed = computed(() => !!shown.value?.model.actions.some((a) => a.error));
  return { shown, said, failed, read };
}
