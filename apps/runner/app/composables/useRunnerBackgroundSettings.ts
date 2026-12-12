/** The shell's two background settings, as `desktop_get_service_settings` answers them. */
export interface RunnerBackgroundSettings {
  run_in_background: boolean;
  start_on_login: boolean;
}

/**
 * Whether closing the window leaves Piwi Runner in the tray, and whether it starts on login: the tray menu's two
 * toggles, read and written through the shell, which keeps the tray's checks in step and sends
 * `piwi:background-settings` when either side changes them. `settings` stays null outside the shell, or when the shell
 * cannot read them; a failed save says so in a toast.
 */
export function useRunnerBackgroundSettings() {
  const toast = useToast();
  const { t } = useRunnerWords();
  const settings = ref<RunnerBackgroundSettings | null>(null);
  const saving = ref(false);

  let unlisten: (() => void) | null = null;

  onMounted(async () => {
    const core = tauriCore();
    if (!core) return;
    unlisten =
      (await tauriEvent()?.listen<RunnerBackgroundSettings>('piwi:background-settings', ({ payload }) => {
        settings.value = payload;
      })) ?? null;
    try {
      settings.value = await core.invoke<RunnerBackgroundSettings>('desktop_get_service_settings');
    } catch {
      // Leaves the settings unread: the tray menu holds the same toggles.
    }
  });

  onScopeDispose(() => unlisten?.());

  async function save(command: string, field: keyof RunnerBackgroundSettings, enabled: boolean) {
    const core = tauriCore();
    if (!core || !settings.value) return;
    saving.value = true;
    try {
      await core.invoke(command, { enabled });
      settings.value[field] = enabled;
    } catch (error) {
      toast.add({
        title: t('runner_saveFailed'),
        description: error instanceof Error ? error.message : String(error),
        color: 'error',
      });
    } finally {
      saving.value = false;
    }
  }

  const setRunInBackground = (enabled: boolean) => save('desktop_set_run_in_background', 'run_in_background', enabled);
  const setStartOnLogin = (enabled: boolean) => save('desktop_set_start_on_login', 'start_on_login', enabled);

  return { settings, saving, setRunInBackground, setStartOnLogin };
}
