import type { ApiResponse } from '~~/types/api';
import type { RunRequestView } from '#shared/handlers/run-requests';
import { testRequestProgress, type TestRequestProgress } from '#shared/test-request-progress';

/** How often a test request still moving is read again. */
const READ_EVERY_MS = 2000;

/**
 * The test requests sent from **Connected apps**, one per app at most (by its target id): `send` stores one for the
 * app (`POST /api/run-requests/test`), and each is read again every 2 seconds until it moves no more, never while the
 * tab is hidden, so its row follows it without a reload. `progressOf` says where it stands (`testRequestProgress`).
 */
export function useConnectedAppTests() {
  const toast = useToast();
  const sent = ref<Record<number, RunRequestView>>({});
  const sending = ref<number | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const moving = () => Object.entries(sent.value).filter(([, view]) => !testRequestProgress(view).final);

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = !disposed && moving().length > 0 ? setTimeout(readAgain, READ_EVERY_MS) : null;
  }

  async function readAgain() {
    timer = null;
    if (disposed) return;
    if (!document.hidden) {
      await Promise.all(
        moving().map(async ([targetId, view]) => {
          try {
            const fresh = await $fetch<RunRequestView>(`/api/run-requests/${view.id}`);
            // Another test was sent to this app meanwhile.
            if (sent.value[Number(targetId)]?.id === view.id) sent.value = { ...sent.value, [targetId]: fresh };
          } catch (error) {
            // A failed read is tried again at the next turn; a request Piwi answers is gone, or no longer the caller's to
            // read (signed out, sign-in turned off), stops being followed.
            if (refetchFailure(error) !== 'failed' && sent.value[Number(targetId)]?.id === view.id) {
              const { [Number(targetId)]: _gone, ...rest } = sent.value;
              sent.value = rest;
            }
          }
        }),
      );
    }
    schedule();
  }

  async function send(targetId: number) {
    if (sending.value !== null || isMoving(targetId)) return;
    sending.value = targetId;
    try {
      const view = await $fetch<ApiResponse<typeof import('~~/server/api/run-requests/test.post').default>>(
        '/api/run-requests/test',
        { method: 'POST', body: { targetId } },
      );
      sent.value = { ...sent.value, [targetId]: view };
      schedule();
    } catch (error) {
      toast.add({ title: 'Failed to send the test request', description: errorMessage(error), color: 'error' });
    } finally {
      sending.value = null;
    }
  }

  function progressOf(targetId: number): TestRequestProgress | null {
    const view = sent.value[targetId];
    return view ? testRequestProgress(view) : null;
  }

  /** Whether the app's last test request still moves: another one waits until it is answered or ends. */
  function isMoving(targetId: number): boolean {
    const progress = progressOf(targetId);
    return !!progress && !progress.final;
  }

  onScopeDispose(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
  });

  return { send, sending, progressOf, isMoving };
}
