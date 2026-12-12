/**
 * Desktop shell: **Run on my machine**, the app taking run requests from one team instance. The desktop event stream
 * gives the connection (`run-target`) and each request the window asks the person about (`run-request`, and
 * `test-request` for a test request, the ones still asked about again on every connection); the confirmation shows
 * the first, oldest first, and a test request waits while a run request is asked about.
 */
import type {
  RunRequestPromptView,
  RunTargetConnectionView,
  TestRequestPromptView,
} from '@piwitests/editor/run-target-view';

const NO_CONNECTION: RunTargetConnectionView = {
  state: 'none',
  instance: null,
  userCode: null,
  verificationUrl: null,
  error: null,
  errorCode: null,
  errorArgs: {},
  keyToKeep: false,
  linkedProjectIds: [],
  projectNames: {},
  compares: null,
};

export function useDesktopTeamRequests() {
  const connection = useState<RunTargetConnectionView>('desktop-team-connection', () => NO_CONNECTION);
  const queue = useState<RunRequestPromptView[]>('desktop-team-requests', () => []);
  const tests = useState<TestRequestPromptView[]>('desktop-team-test-requests', () => []);

  function add(request: RunRequestPromptView) {
    const others = queue.value.filter((r) => r.id !== request.id);
    const at = queue.value.findIndex((r) => r.id === request.id);
    queue.value = at < 0 ? [...queue.value, request] : [...others.slice(0, at), request, ...others.slice(at)];
  }

  function addTest(request: TestRequestPromptView) {
    if (!tests.value.some((r) => r.id === request.id)) tests.value = [...tests.value, request];
  }

  /** The request leaves the window, a run request or a test request. */
  function remove(id: string) {
    queue.value = queue.value.filter((r) => r.id !== id);
    tests.value = tests.value.filter((r) => r.id !== id);
  }

  const current = computed(() => queue.value[0] ?? null);
  /** The test request shown: the oldest, once no run request is asked about. */
  const currentTest = computed(() => (current.value ? null : (tests.value[0] ?? null)));

  return { connection, queue, current, add, remove, tests, currentTest, addTest };
}
