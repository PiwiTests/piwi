<script setup lang="ts">
/**
 * Desktop shell only: a run's number on the instance it reports to and **Open**, once its own process named its page
 * (`HubSession.page`). A page on this app's own server opens in the window; one on a team instance (a run it asked
 * for) opens in the browser, as every link to another origin does in the shell, and comes with **Create issue**, which
 * opens the run's page there with its Create issue open (`runPageIssueUrl`): the instance files it, as the person
 * signed in there may.
 */
import type { RunPage } from '@piwitests/core/run-channel';
import { runPageIssueUrl } from '../utils/run-view';

const props = defineProps<{ page: RunPage }>();
const words = useRunUiWords();

/** The page as a path of this window when it is this app's own, else its whole address. */
const target = computed(() => {
  if (!import.meta.client) return { href: props.page.url };
  try {
    const url = new URL(props.page.url);
    return url.origin === window.location.origin ? { to: `${url.pathname}${url.search}` } : { href: props.page.url };
  } catch {
    return { href: props.page.url };
  }
});
/** Create issue on the run's page, for a run on a team instance. */
const issue = computed(() => ('href' in target.value ? runPageIssueUrl(props.page.url) : null));
</script>

<template>
  <p class="flex flex-wrap items-center gap-x-1.5 text-xs text-muted" data-testid="desktop-run-page">
    <span class="font-semibold text-highlighted">{{ words.say('runs_runNumber', { id: String(page.id) }) }}</span>
    <span aria-hidden="true">·</span>
    <ULink
      v-bind="target"
      :target="'href' in target ? '_blank' : undefined"
      class="underline decoration-dotted underline-offset-2 hover:decoration-solid"
      :aria-label="words.t('runui_pageOpenRun', { id: page.id })"
      >{{ words.say('runs_openRunPage') }}</ULink
    >
    <template v-if="issue">
      <span aria-hidden="true">·</span>
      <ULink
        :href="issue"
        target="_blank"
        class="underline decoration-dotted underline-offset-2 hover:decoration-solid"
        :aria-label="words.t('runui_pageCreateIssueLabel', { id: page.id })"
        data-testid="desktop-run-page-issue"
        >{{ words.t('runui_pageCreateIssue') }}</ULink
      >
    </template>
  </p>
</template>
