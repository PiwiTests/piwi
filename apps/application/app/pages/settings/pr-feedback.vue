<script setup lang="ts">
import type { PrCommentWhen, PrFeedbackSettings } from '#shared/pr-feedback';

interface PrFeedbackResponse {
  settings: PrFeedbackSettings;
  defaults: PrFeedbackSettings;
  /** Without PIWI_SITE_URL the links in a comment would point nowhere. */
  siteUrlConfigured: boolean;
  /** Whether a GitHub App is configured, which alone publishes check runs. */
  githubApp: { configured: boolean; host: string | null; unlistedHost: string | null };
}

const toast = useToast();
const { data: response, refresh } = await useFetch<PrFeedbackResponse>('/api/settings/pr-feedback');

const saving = ref(false);
const values = reactive<PrFeedbackSettings>({
  enabled: false,
  comment: true,
  commentWhen: 'always',
  status: true,
  statusContext: 'piwi/tests',
  checkRun: true,
  checkName: 'Piwi',
  checkNeutral: false,
  flakyAnnotations: true,
  maxAnnotations: 50,
});

watchEffect(() => {
  if (response.value) Object.assign(values, response.value.settings);
});

const commentWhenItems: Array<{ value: PrCommentWhen; label: string }> = [
  { value: 'always', label: 'On every run' },
  { value: 'failure', label: 'When a run fails' },
  { value: 'change', label: 'When the verdict changes' },
];

const commentWhenDescription = computed(() => {
  if (values.commentWhen === 'failure')
    return 'Green runs add no comment, unless they fixed a failure cluster, left or closed a leak, or their change left a file no test reached.';
  if (values.commentWhen === 'change')
    return 'A run comments when its verdict differs from the last one its project and suite posted on the pull request: the first failure, then the fix.';
  return 'Every run updates the comment.';
});

async function save() {
  saving.value = true;
  try {
    const updated = await $fetch<PrFeedbackResponse>('/api/settings/pr-feedback', {
      method: 'PUT',
      body: { settings: { ...values } },
    });
    response.value = updated;
    Object.assign(values, updated.settings);
    toast.add({ title: 'Saved', color: 'success' });
    await refresh();
  } catch {
    toast.add({ title: 'Save failed', color: 'error' });
  } finally {
    saving.value = false;
  }
}

async function resetToDefaults() {
  saving.value = true;
  try {
    const updated = await $fetch<PrFeedbackResponse>('/api/settings/pr-feedback', {
      method: 'PUT',
      body: { settings: null },
    });
    response.value = updated;
    Object.assign(values, updated.settings);
    toast.add({ title: 'Reset to defaults', color: 'success' });
    await refresh();
  } catch {
    toast.add({ title: 'Reset failed', color: 'error' });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <CapabilityDeclinedGuard capability="pr-feedback" label="Pull-request feedback">
    <div class="space-y-6" data-tour="pr-feedback-page">
      <SectionCard
        icon="i-lucide-git-pull-request"
        title="Pull-request feedback"
        help="settings.pr-feedback"
        data-tour="pr-feedback-settings"
      >
        <template #subtitle>
          When a run finishes on a branch with an open pull request, post the result back to it — new failures separated
          from pre-existing ones, the failure clusters behind them, and the locator to use instead of the one that
          broke.
        </template>

        <UAlert
          v-if="response && !response.siteUrlConfigured"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          title="PIWI_SITE_URL is not set"
          description="Nothing is posted until it is — every link in the comment is built from it, and a comment full of unreachable links is worse than no comment."
          class="mb-4"
        />

        <div class="space-y-4">
          <USwitch v-model="values.enabled" label="Post feedback to pull requests" />

          <div class="space-y-4 pl-1" :class="!values.enabled && 'opacity-50 pointer-events-none'">
            <UFormField
              label="Post a summary comment"
              description="Creates one comment on the pull request per project and suite, and edits it on every later run, so a busy branch gets one comment rather than one per push."
            >
              <USwitch v-model="values.comment" />
            </UFormField>

            <UFormField label="When to comment" :description="commentWhenDescription">
              <USelect
                v-model="values.commentWhen"
                :items="commentWhenItems"
                value-key="value"
                :disabled="!values.comment"
                class="w-full max-w-sm"
              />
            </UFormField>

            <UFormField
              label="Set a commit status"
              description="Marks the pull request’s head commit passed or failed, so the pull request shows the result in its checks list, whatever the comment rule says."
            >
              <USwitch v-model="values.status" />
            </UFormField>

            <UFormField
              label="Commit status context"
              description="The name shown next to the status in the pull request’s checks list. Projects that pin one repository add their name (piwi/tests / web), and a run of a suite its suite (piwi/tests / smoke)."
              :hint="`default ${response?.defaults.statusContext ?? ''}`"
            >
              <UInput
                v-model="values.statusContext"
                :placeholder="response?.defaults.statusContext"
                class="w-full max-w-sm"
              />
            </UFormField>

            <FormFieldGroup
              label="Check run"
              description="Through a GitHub App only: a check with the run’s summary and an annotation on each failing test’s line."
              help="settings.pr-feedback-check-run"
              data-tour="pr-feedback-check-run"
            >
              <UAlert
                v-if="response?.githubApp.unlistedHost"
                color="neutral"
                variant="soft"
                icon="i-lucide-info"
                title="The GitHub App’s host is not listed"
                :description="`PIWI_GITHUB_APP_HOST names ${response.githubApp.unlistedHost}, which PIWI_SCM_GITHUB_HOSTS does not list: add it there to publish check runs and post as the App.`"
                class="mb-3"
              />
              <UAlert
                v-else-if="response && !response.githubApp.configured"
                color="neutral"
                variant="soft"
                icon="i-lucide-info"
                title="No GitHub App is configured"
                description="Set PIWI_GITHUB_APP_ID and PIWI_GITHUB_APP_PRIVATE_KEY, and install the App on the repository, to publish check runs and post as the App."
                class="mb-3"
              />
              <div class="space-y-3">
                <USwitch v-model="values.checkRun" label="Publish a check run" />
                <div class="space-y-3" :class="!values.checkRun && 'opacity-50 pointer-events-none'">
                  <UInput
                    v-model="values.checkName"
                    :placeholder="response?.defaults.checkName"
                    aria-label="Check run name"
                    class="w-full max-w-sm"
                  />
                  <USwitch
                    v-model="values.checkNeutral"
                    label="Report a failing run as neutral"
                    description="The check reports the failures without blocking a merge."
                  />
                  <USwitch v-model="values.flakyAnnotations" label="Annotate flaky tests as warnings" />
                  <div class="flex items-center gap-2">
                    <UInput
                      v-model.number="values.maxAnnotations"
                      type="number"
                      :min="0"
                      :max="1000"
                      aria-label="Most annotations per check run"
                      class="w-28"
                    />
                    <span class="text-sm text-muted">annotations at most, failures first</span>
                  </div>
                </div>
              </div>
            </FormFieldGroup>
          </div>
        </div>

        <template #footer>
          <div class="flex items-center justify-between gap-2">
            <p class="text-xs text-muted">
              Posts as the GitHub App when one is installed on the repository; otherwise needs an SCM credential with
              write access to it — pick it in
              <NuxtLink to="/settings/source-control" :class="SENTENCE_LINK_CLASS">Source control</NuxtLink>, or per
              project in the project’s Source control settings.
            </p>
            <div class="flex items-center gap-2 shrink-0">
              <UButton
                variant="ghost"
                color="neutral"
                :disabled="saving"
                label="Reset to defaults"
                @click="resetToDefaults"
              />
              <UButton color="primary" :loading="saving" icon="i-lucide-save" data-tour="save-pr-feedback" @click="save"
                >Save</UButton
              >
            </div>
          </div>
        </template>
      </SectionCard>
    </div>
  </CapabilityDeclinedGuard>
</template>
