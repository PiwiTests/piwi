import type {
  RunRequestPromptView,
  RunTargetConnectionView,
  TestRequestPromptView,
} from '@piwitests/editor/run-target-view';

/**
 * Desktop shell: hear the connection to the team instance and the run requests and test requests it sends. A key the
 * device flow just gave goes to the shell, which keeps it in the OS keychain (the window never reads it); a key the
 * instance revoked leaves the keychain. A request the window has not seen yet brings it to the front, where the person
 * runs or declines it, or answers a test request; the same request sent again (a reconnect, a new plan) does not.
 * Activates only in the `main` window. What it says is in the host's words (`useRunUiWords`), read as it speaks.
 */
export default defineNuxtPlugin((nuxtApp) => {
  const core = tauriCore();
  if (!core || tauriWindowLabel() !== 'main') return;

  const { connection, add, addTest, remove } = useDesktopTeamRequests();
  const { keeping } = useDesktopTeamConnection();
  const seen = new Set<string>();
  subscribeDesktopEvents((message) => {
    if (message.type === 'run-target' && message.connection && typeof message.connection === 'object') {
      const next = message.connection as RunTargetConnectionView;
      const wasRevoked = connection.value.state === 'revoked';
      connection.value = next;
      if (next.keyToKeep && !keeping.value) {
        keeping.value = true;
        core
          .invoke('desktop_keep_run_target_key')
          .catch((error: unknown) => {
            // A key the keychain cannot keep would be lost at the next start: disconnect rather than take requests.
            const { t } = nuxtApp.vueApp.runWithContext(useRunUiWords);
            useToast().add({
              title: t('runui_connectionKeepKeyFailed'),
              description: errorMessage(error, t('runui_commonUnknownError')),
              color: 'error',
            });
            return core.invoke('desktop_forget_run_target').catch(() => {});
          })
          .finally(() => (keeping.value = false));
      }
      if (next.state === 'revoked' && !wasRevoked) core.invoke('desktop_forget_run_target').catch(() => {});
      return;
    }
    if (message.type === 'run-request' && message.request && typeof message.request === 'object') {
      const request = message.request as RunRequestPromptView;
      add(request);
      if (!seen.has(request.id)) {
        seen.add(request.id);
        core.invoke('desktop_bring_to_front').catch(() => {});
      }
      return;
    }
    if (message.type === 'test-request' && message.request && typeof message.request === 'object') {
      const request = message.request as TestRequestPromptView;
      addTest(request);
      if (!seen.has(request.id)) {
        seen.add(request.id);
        core.invoke('desktop_bring_to_front').catch(() => {});
      }
      return;
    }
    if (message.type === 'run-request-gone' && typeof message.id === 'string') remove(message.id);
  });
});
