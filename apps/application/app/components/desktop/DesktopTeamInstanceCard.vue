<script setup lang="ts">
/**
 * Settings → Team instance: the connection to a team instance, which takes run requests (Run on my machine) and
 * compares a test that fails here with the instance's CI (Compare with team instance), and a note when its key was made
 * before it could compare: connecting again gives one that can. A `piwi://connect` link opens it with the instance's
 * address in `?connect=`, which fills in the address and says where it came from: nothing connects before **Connect**.
 */
const { connection } = useDesktopTeamRequests();
const route = useRoute();
const linked = computed(() => connectLinkInstance(route.query.connect));
const linkedHost = computed(() => (linked.value ? new URL(linked.value).host : ''));
const connectedOrigin = computed(() => {
  try {
    return connection.value.instance ? new URL(connection.value.instance).origin : null;
  } catch {
    return null;
  }
});
/** The address form shows: no connection, and no sign-in under way. */
const asksAddress = computed(
  () => !teamInstanceConnected(connection.value.state) && connection.value.state !== 'signing-in',
);
/** Connected, or connecting, to another instance than the link's. */
const linkedElsewhere = computed(
  () => !!linked.value && teamInstanceConnected(connection.value.state) && connectedOrigin.value !== linked.value,
);
</script>

<template>
  <SectionCard icon="i-lucide-server" title="Connection" data-shot="desktop-team-instance-card">
    <template #subtitle>
      Connect this app to your team's Piwi instance: it takes the runs you ask for there (Run on my machine), and shows
      how a test that fails here does in the team's CI (Compare with team instance).
    </template>
    <div class="space-y-4">
      <UAlert
        v-if="linkedElsewhere"
        color="warning"
        variant="subtle"
        icon="i-lucide-link"
        data-testid="team-instance-link-elsewhere"
        :description="`A link asks to connect this app to ${linkedHost}. This app is connected to another instance: disconnect first to connect to ${linkedHost}.`"
      />
      <UAlert
        v-else-if="linked && asksAddress"
        color="info"
        variant="subtle"
        icon="i-lucide-link"
        data-testid="team-instance-link"
        :description="`A link asks to connect this app to ${linkedHost}. Check that it is your team's instance, then select Connect: you sign in and allow this app on its page.`"
      />
      <DesktopTeamInstance app-name="Piwi Desktop" :folders="false" :suggested-address="linked" />
      <p
        v-if="connection.compares === true && connection.state !== 'none'"
        class="text-xs text-muted"
        data-testid="team-instance-compares"
      >
        This connection also compares a test that fails here with the team instance's CI.
      </p>
      <p
        v-else-if="connection.compares === false && connection.state !== 'none'"
        class="text-xs text-muted"
        data-testid="team-instance-reconnect-to-compare"
      >
        This connection was made before the app could compare a test with the team instance's CI. Disconnect, then
        connect again to compare.
      </p>
    </div>
  </SectionCard>
</template>
