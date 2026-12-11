<script setup lang="ts">
/**
 * Desktop shell only: a test request from the team instance this app is connected to, which the app claimed. It names
 * the instance and the person who sent it and says that nothing runs: the app reads no folder and starts no process
 * for it. **It works** tells the instance the request was answered, which the dashboard shows; **Not now** and closing
 * the dialog decline it, each only once `useAnswerArming` armed it, so a click or a key that brings the window to the
 * front, or lands as this dialog takes the place of another, answers nothing. It shows once no run request is asked
 * about (`useDesktopTeamRequests`).
 */
const { currentTest, remove } = useDesktopTeamRequests();
const toast = useToast();
const words = useRunUiWords();
const { t } = words;
const answering = ref(false);
const { armed } = useAnswerArming(computed(() => currentTest.value?.id ?? null));

const open = computed({
  get: () => !!currentTest.value,
  // Escape or the close button declines, once armed; before that the dialog stays.
  set: (value) => {
    if (!value && currentTest.value && armed.value) void answer('not-now');
  },
});

const host = computed(() => teamInstanceHost(currentTest.value?.instance, words));
const answerBy = computed(() => (currentTest.value ? words.time(new Date(currentTest.value.answerBy)) : ''));

async function answer(decision: 'works' | 'not-now', shownId = currentTest.value?.id) {
  const request = currentTest.value;
  if (!request || request.id !== shownId || answering.value || !armed.value) return;
  answering.value = true;
  try {
    await $fetch(`/api/desktop/run-target/requests/${request.id}/answer`, { method: 'POST', body: { decision } });
    remove(request.id);
  } catch (error) {
    remove(request.id);
    if (decision === 'works') {
      toast.add({
        title: t('runui_testRequestAnswerFailed'),
        description: errorMessage(error, t('runui_commonUnknownError')),
        color: 'error',
      });
    }
  } finally {
    answering.value = false;
  }
}
</script>

<template>
  <UModal v-model:open="open" :title="t('runui_testRequestTitle')">
    <template #body>
      <p v-if="currentTest" :key="currentTest.id" class="text-sm text-muted" data-shot="desktop-team-test-request">
        <RunUiText name="runui_testRequestIntro" :args="{ time: answerBy }">
          <template #person>
            <span class="font-medium text-highlighted">{{ currentTest.sentBy }}</span>
          </template>
          <template #host>
            <span class="font-medium text-highlighted">{{ host }}</span>
          </template>
        </RunUiText>
      </p>
    </template>

    <template #footer>
      <div class="flex justify-end gap-2 w-full">
        <UButton
          color="neutral"
          variant="ghost"
          :disabled="answering || !armed"
          @click="answer('not-now', currentTest?.id)"
        >
          {{ t('runui_requestNotNow') }}
        </UButton>
        <UButton
          icon="i-lucide-check"
          :loading="answering"
          :disabled="!armed"
          data-testid="team-test-request-works"
          @click="answer('works', currentTest?.id)"
          >{{ t('runui_testRequestWorks') }}</UButton
        >
      </div>
    </template>
  </UModal>
</template>
