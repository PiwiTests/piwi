<script setup lang="ts">
/**
 * The Runs window of the desktop shell (`desktop_open_runs_window`, opened as each run of the Local runs tray begins
 * while its setting is on, and from the tray's **Runs window**), every worker of a run live with its timeline, as the
 * layer draws it (`DesktopRunsWindow`), beside the Tests panel of the linked folders (`DesktopTestsPanel`), which starts
 * its runs through the shell and so shows only there: `piwi runs` opens the page in a Chromium window, with no shell.
 * `?ref=` names a run to show first. The window holds the runs' hub stream itself
 * (`useDesktopRunHub`) while it is open, present on the runs while it is not hidden; the hub plugin leaves it alone. A
 * window of its own: no layout.
 */
import { DESKTOP_APP_NAME } from '#shared/piwi-ecosystem';

definePageMeta({ layout: false });

const route = useRoute();
const chosen = computed(() => (typeof route.query.ref === 'string' && route.query.ref ? route.query.ref : null));

const hub = useDesktopRunHub();
const { t } = useRunUiWords();

useHead({ title: `${t('runui_runsWindowTitle')} · ${DESKTOP_APP_NAME}` });

/** What the live region reads out: what a command answered. */
const announcement = ref('');
function announce(text: string) {
  announcement.value = '';
  requestAnimationFrame(() => {
    announcement.value = text;
  });
}

/** Whether the desktop shell hosts the window, which starts the Tests panel's runs. */
const inShell = ref(false);

const visibility = useDocumentVisibility();
onMounted(() => {
  inShell.value = tauriCore() !== null;
  hub.want(true);
  watch(visibility, (shown) => hub.present(shown === 'visible'), { immediate: true });
});
onBeforeUnmount(() => {
  hub.present(false);
  hub.want(false);
});
</script>

<template>
  <main class="h-dvh bg-default">
    <DesktopRunsWindow :chosen="chosen" opens-on-run @announce="announce">
      <template v-if="inShell" #aside>
        <DesktopTestsPanel @announce="announce" />
      </template>
    </DesktopRunsWindow>
    <p role="status" aria-live="polite" class="sr-only">{{ announcement }}</p>
  </main>
</template>
