<script setup lang="ts">
/**
 * Settings → Users → Two-factor sign-in: who the instance requires to sign in with two-factor (nobody, its
 * administrators or everyone), saved as it is picked, or pinned by `PIWI_AUTH_TWO_FACTOR`.
 */
import type { ApiResponse } from '~~/types/api';
import { goToTwoFactorSetup } from '~/utils/two-factor-setup';
import {
  TWO_FACTOR_REQUIREMENT_LABELS,
  TWO_FACTOR_REQUIREMENTS,
  type TwoFactorRequirement,
} from '#shared/two-factor-requirement';

type Requirement = ApiResponse<typeof import('~~/server/api/settings/two-factor.get').default>;

const toast = useToast();
const config = useRuntimeConfig();
const { fetchUser } = useAuth();
const {
  data,
  status,
  error: fetchError,
  refresh,
} = useFetch<Requirement>('/api/settings/two-factor', { key: 'two-factor-requirement', server: false, lazy: true });
const saving = ref(false);

// Without PIWI_SECRET_KEY nobody could turn two-factor on, so only Nobody can be picked.
const items = computed(() =>
  TWO_FACTOR_REQUIREMENTS.map((value) => ({
    value,
    label: TWO_FACTOR_REQUIREMENT_LABELS[value],
    disabled: value !== 'optional' && data.value?.canStoreSecrets === false,
  })),
);

async function save(requirement: TwoFactorRequirement) {
  if (!data.value || requirement === data.value.requirement) return;
  saving.value = true;
  try {
    data.value = await $fetch<ApiResponse<typeof import('~~/server/api/settings/two-factor.put').default>>(
      '/api/settings/two-factor',
      { method: 'PUT', body: { requirement } },
    );
    toast.add({
      title:
        requirement === 'optional'
          ? 'Two-factor sign-in is optional'
          : `Two-factor sign-in is required of ${TWO_FACTOR_REQUIREMENT_LABELS[requirement].toLowerCase()}`,
      color: 'success',
    });
    // A requirement that names the administrator who saved it, while they have two-factor off, takes them to turn it on.
    if (config.public.authEnabled && !config.public.demoMode && (await fetchUser()).twoFactorSetupRequired) {
      await goToTwoFactorSetup();
    }
  } catch (e) {
    toast.add({
      title: 'The requirement did not change',
      description: errorMessage(e, 'Something went wrong'),
      color: 'error',
    });
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <SectionCard
    icon="i-lucide-shield-check"
    title="Two-factor sign-in"
    subtitle="Who must sign in with a code from an authenticator app as well as their password or provider."
    data-shot="users-two-factor"
    data-tour="users-two-factor"
  >
    <LoadingState v-if="!data && (status === 'idle' || status === 'pending')" />

    <ErrorState v-else-if="!data && fetchError" text="Could not read the two-factor requirement.">
      <template #action>
        <UButton size="sm" color="neutral" variant="outline" @click="() => refresh()">Try again</UButton>
      </template>
    </ErrorState>

    <div v-else-if="data" class="space-y-2">
      <SettingsField
        label="Required of"
        name="two-factor-requirement"
        help="settings.two-factor-requirement"
        :env-managed="data.envManaged"
      >
        <USelect
          :model-value="data.requirement"
          :items="items"
          value-key="value"
          :loading="saving"
          :disabled="saving || data.envManaged"
          class="w-full sm:w-56"
          @update:model-value="(value) => save(value as TwoFactorRequirement)"
        />
      </SettingsField>
      <p v-if="!data.canStoreSecrets" class="text-xs text-muted">
        Requiring it needs <code>PIWI_SECRET_KEY</code> set on the server, which keeps the authenticator keys encrypted.
      </p>
    </div>
  </SectionCard>
</template>
