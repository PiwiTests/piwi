<script setup lang="ts">
/**
 * Offers CI's time zone (`TZ`) or locale (`LANG`) as one of the project's run variables, with the value the runner of
 * its latest CI run on the default branch recorded, so every run Piwi starts for the project runs in CI's. Shown only
 * to a member who manages the project, only while the run variables do not already hold that value, and, with
 * `matching` (a flake suspect's time zone or locale), only when CI's runner ran in that one. It never
 * saves: the dialog says what the variable does and opens the run variables setting with it filled in, and names the
 * Playwright config's `use.timezoneId` or `use.locale` for a browser on Windows, which may not follow the variable.
 */
import type { CiRunVariableName } from '#shared/ci-run-variables';
import { offerMatchesSuspect, runVariableQuery } from '#shared/ci-run-variables';
import { listInWords } from '~/utils/assistant/replies';

const props = defineProps<{
  projectId: number | null | undefined;
  name: CiRunVariableName;
  /** The time zone or locale CI's runner must have run in for the button to show: a suspect's value. */
  matching?: string;
}>();

const { answer, offer: offerOf } = useCiRunVariables(() => props.projectId);
const offer = computed(() => {
  const found = offerOf(props.name);
  return found && (props.matching === undefined || offerMatchesSuspect(found, props.matching)) ? found : null;
});
/** The runner's own variable the value comes from (`TZ=UTC`), when it set one. */
const fromVariable = computed(() =>
  offer.value && (offer.value.source === 'TZ' || offer.value.source === 'LC_ALL' || offer.value.source === 'LANG')
    ? `${offer.value.source}=${offer.value.value}`
    : null,
);
const open = ref(false);

const isTimeZone = computed(() => props.name === 'TZ');
const setByList = computed(() => listInWords(offer.value?.setBy ?? []));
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
    <UModal v-model:open="open" :title="`Run in CI’s ${noun}`">
      <template #body>
        <div class="space-y-3 text-sm text-highlighted leading-relaxed" data-shot="ci-run-variable-dialog">
          <p>
            The latest CI run on <BranchLabel :name="answer.run.branch" />,
            <NuxtLink :to="`/test-runs/${answer.run.id}`" :class="SENTENCE_LINK_CLASS"
              >run #{{ answer.run.id }}</NuxtLink
            >, ran in the {{ noun }} <code>{{ offer.browserOption.value }}</code
            ><template v-if="fromVariable"
              >, its runner setting <code>{{ fromVariable }}</code></template
            >. Add <code>{{ assignment }}</code> to the project’s run variables, and every run Piwi starts for it gets
            it: Run on my machine, Piwi Runner, the desktop app’s and the editors’ runs.
            <template v-if="isTimeZone">
              <code>TZ</code> reaches the test code and the web server the config starts, not only the browser.
            </template>
            <template v-else>
              <code>LANG</code> sets the locale on Linux and macOS where the machine sets no <code>LC_ALL</code>, and
              each part no <code>LC_*</code> variable sets.
            </template>
          </p>
          <p v-if="offer.current">
            It replaces <code>{{ offer.name }}={{ offer.current }}</code
            >.
          </p>
          <p v-if="offer.setBy.length" data-ci-run-variable-set-by>
            Runs on {{ setByList }} keep the {{ noun }} {{ offer.setBy.length === 1 ? 'its' : 'their' }} own run
            variables set: an environment’s are set over the project’s.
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
