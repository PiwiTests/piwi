<script setup lang="ts">
/**
 * **Run on my machine**, the app taking run requests from one team instance. Connect starts the device flow there: the
 * person allows the app on the instance's page, and the shell keeps the key it gives in the OS keychain. While
 * connected, the folders linked to the instance's projects are listed here, each by the name the instance gives its
 * project (its id when it gives none); a request for a project with none asks for its folder in its confirmation.
 * Disconnecting removes the key from the keychain; it stays listed in the instance's Connected apps until it is revoked
 * there. Its parts are shared with each host's own views (`DesktopTeamSignIn`, `DesktopTeamConnectForm`,
 * `DesktopTeamFolders`), and what they do is `useDesktopTeamConnection`'s. A host that lists the folders in a view of
 * its own passes `folders: false`.
 */
withDefaults(
  defineProps<{
    /** The app's name, as the instance's page asks the person to allow it. */
    appName: string;
    /** List the linked folders here. */
    folders?: boolean;
    /** The address to fill in, unsubmitted: a `piwi://connect` link's instance. */
    suggestedAddress?: string | null;
  }>(),
  { folders: true, suggestedAddress: null },
);

const { connection, connected, busy, keeping, loadConnection, loadFolders, disconnect } = useDesktopTeamConnection();
const words = useRunUiWords();
const { t } = words;

onMounted(loadConnection);
watch(() => [connection.value.state, connection.value.linkedProjectIds.join(',')], loadFolders, { immediate: true });
</script>

<template>
  <div class="space-y-4 text-sm">
    <p class="text-muted">
      <RunUiText name="runui_connectionHowItWorks">
        <template #run>
          <strong>{{ t('runui_requestRun') }}</strong>
        </template>
      </RunUiText>
    </p>

    <div class="space-y-1">
      <div class="text-muted">{{ t('runui_connectionStatus') }}</div>
      <div class="flex items-start gap-2">
        <span
          aria-hidden="true"
          :class="['mt-1.5 size-2 shrink-0 rounded-full', CONNECTION_STATE_DOTS[connection.state]]"
          data-testid="team-instance-dot"
        />
        <div class="min-w-0 space-y-0.5">
          <div class="text-highlighted">{{ connectionStateWords(connection.state, words) }}</div>
          <code v-if="connection.instance && connection.state !== 'none'" class="block text-xs break-all">{{
            connection.instance
          }}</code>
        </div>
      </div>
      <p v-if="connection.error" class="text-xs text-error">{{ connectionErrorWords(connection, words) }}</p>
    </div>

    <DesktopTeamSignIn v-if="connection.state === 'signing-in'" :app-name="appName" />
    <DesktopTeamConnectForm v-else-if="!connected" :suggested="suggestedAddress" />
    <template v-else>
      <div v-if="folders" class="space-y-1">
        <div class="text-muted">{{ t('runui_connectionLinkedFolders') }}</div>
        <DesktopTeamFolders />
      </div>
      <UButton color="neutral" variant="outline" :loading="busy" :disabled="keeping" @click="disconnect">{{
        t('runui_connectionDisconnect')
      }}</UButton>
    </template>
  </div>
</template>
