<script setup lang="ts">
/**
 * Offers CI's time zone (`TZ`) or locale (`LANG`) as one of the project's run variables, with the value the runner of
 * its latest CI run on the default branch recorded, so every run Piwi starts for the project runs in CI's. Shown only
 * to a member who manages the project, and only while the run variables do not already hold that value. It never
 * saves: the dialog says what the variable does and opens the run variables setting with it filled in, and names the
 * Playwright config's `use.timezoneId` or `use.locale` for a browser on Windows, which may not follow the variable.
 */
import type { CiRunVariableName } from '#shared/ci-run-variables';
import { runVariableQuery } from '#shared/ci-run-variables';

const props = defineProps<{ projectId: number | null | undefined; name: CiRunVariableName }>();

const { answer, offer: offerOf } = useCiRunVariables(() => props.projectId);
const offer = computed(() => offerOf(props.name));
const open = ref(false);

const isTimeZone = computed(() => props.name === 'TZ');
const noun = computed(() => (isTimeZone.value ? 'time zone' : 'locale'));
const assignment = computed(() => (offer.value ? `${offer.value.name}=${offer.value.value}` : ''));
const configLine = computed(() =>
  offer.value ? `use: { ${offer.value.browserOption.key}: '${offer.value.browserOption.value}' },` : '',
);
const settingsLink = computed(() =>
  offer.value && props.projectId != null
    ? `/projects/${props.projectId}?tab=settings&section=run-variables&runVariable=${encodeURIComponent(
        runVariableQuery({ name: offer.value.name, value: offer.value.value }),
      )}`
    : null,
);

async function accept() {
  if (!settingsLink.value) return;
  open.value = false;
  await navigateTo(settingsLink.value);
}
</script>

<template>
  <template v-if="offer && answer?.run">
    <UButton
      size="xs"
      color="neutral"
      variant="outline"
      :title="`Add ${assignment} to the project’s run variables`"
      :data-ci-run-variable="offer.name"
      @click="open = true"
    >
      Use CI’s {{ noun }}
    </UButton>
    <UModal v-model:open="open" :title="`Run in CI’s ${noun}`" data-shot="ci-run-variable-dialog">
      <template #body>
        <div class="space-y-3 text-sm text-highlighted leading-relaxed">
          <p>
            The latest CI run on <BranchLabel :name="answer.run.branch" />,
            <NuxtLink :to="`/test-runs/${answer.run.id}`" :class="SENTENCE_LINK_CLASS"
              >run #{{ answer.run.id }}</NuxtLink
            >, ran in the {{ noun }} <code>{{ offer.browserOption.value }}</code
            >. Add <code>{{ assignment }}</code> to the project’s run variables, and every run Piwi starts for it gets
            it: Run on my machine, Piwi Runner, the desktop app’s and the editors’ runs.
            <template v-if="isTimeZone">
              <code>TZ</code> reaches the test code and the web server the config starts, not only the browser.
            </template>
          </p>
          <p v-if="offer.current">
            It replaces <code>{{ offer.name }}={{ offer.current }}</code
            >.
          </p>
          <p>
            <template v-if="isTimeZone">On Windows a browser may not follow <code>TZ</code></template>
            <template v-else
              >On Windows <code>LANG</code> changes the locale of neither Node.js nor the browser</template
            >: set it in the Playwright config too.
          </p>
          <CodeBlock :code="configLine" lang="typescript" filename="playwright.config.ts" />
          <p class="text-xs text-muted">Nothing is saved until you save the run variables.</p>
        </div>
      </template>
      <template #footer>
        <UButton color="neutral" variant="ghost" label="Cancel" @click="open = false" />
        <UButton label="Open run variables" data-testid="ci-run-variable-accept" @click="accept" />
      </template>
    </UModal>
  </template>
</template>
