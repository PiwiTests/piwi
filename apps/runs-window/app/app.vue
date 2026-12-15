<script setup lang="ts">
/**
 * The Runs window as the editors and Piwi Picker host it: every worker of the hub's runs live, with its timeline and
 * its controls, as the layer draws it (`DesktopRunsWindow`). `?ref=` names a run to show first. The window holds the
 * hub's stream while it is open, present on the runs while it is not hidden.
 */
const hub = useDesktopRunHub();

/** The run the address names. */
const chosen = ref<string | null>(null);

/** What the live region reads out: what a command answered. */
const announcement = ref('');
function announce(text: string) {
  announcement.value = '';
  requestAnimationFrame(() => {
    announcement.value = text;
  });
}

const visibility = useDocumentVisibility();
onMounted(() => {
  chosen.value = new URLSearchParams(window.location.search).get('ref') || null;
  hub.want(true);
  watch(visibility, (shown) => hub.present(shown === 'visible'), { immediate: true });
});
onBeforeUnmount(() => {
  hub.present(false);
  hub.want(false);
});
</script>

<template>
  <UApp>
    <main class="h-dvh bg-default">
      <DesktopRunsWindow :chosen="chosen" @announce="announce" />
      <p role="status" aria-live="polite" class="sr-only">{{ announcement }}</p>
    </main>
  </UApp>
</template>
