<script setup lang="ts">
/**
 * Whether closing the window leaves Piwi Runner in the tray, and whether it starts on login: the tray menu's two
 * toggles, here too for a desktop that shows no tray icon (`useRunnerBackgroundSettings`). Hidden while the shell has
 * not answered.
 */
const { t } = useRunnerWords();
const { settings, saving, setRunInBackground, setStartOnLogin } = useRunnerBackgroundSettings();
</script>

<template>
  <RunnerSection
    v-if="settings"
    icon="i-lucide-app-window"
    :title="t('runner_backgroundHeading')"
    data-testid="runner-background"
  >
    <div class="space-y-4">
      <USwitch
        :model-value="settings.run_in_background"
        :disabled="saving"
        :label="t('runner_runInBackground')"
        :description="t('runner_runInBackgroundHint')"
        @update:model-value="setRunInBackground($event === true)"
      />
      <USwitch
        :model-value="settings.start_on_login"
        :disabled="saving"
        :label="t('runner_startOnLogin')"
        :description="t('runner_startOnLoginHint')"
        @update:model-value="setStartOnLogin($event === true)"
      />
    </div>
  </RunnerSection>
</template>
