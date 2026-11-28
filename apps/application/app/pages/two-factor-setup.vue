<script setup lang="ts">
/**
 * Turning two-factor sign-in on, for a person the instance requires it of who has not: their session serves nothing
 * else until they have, so the page stands alone, outside the dashboard's layout. The auth middleware sends them here
 * from any page, and on once it is on.
 */
import { safeReturnPath } from '#shared/return-path';

definePageMeta({ layout: false });

const { authState, logout } = useAuth();
const route = useRoute();

async function finished() {
  authState.value = { ...authState.value, twoFactorSetupRequired: false };
  await navigateTo(safeReturnPath(route.query.redirect) ?? '/');
}
</script>

<template>
  <div class="min-h-screen flex flex-col items-center justify-center bg-elevated/50 gap-6 px-4 py-8">
    <BrandLogo class="h-16" />

    <UCard class="w-full max-w-md" data-testid="two-factor-setup" data-shot="two-factor-setup">
      <template #header>
        <h1 class="text-xl font-semibold">Turn on two-factor sign-in</h1>
        <p class="text-sm text-muted mt-1">
          This instance requires it of your account. Until it is on, Piwi shows nothing else.
        </p>
      </template>

      <TwoFactorSettings @done="finished" />

      <div class="mt-4 text-center">
        <UButton variant="link" color="neutral" size="sm" @click="logout">Sign out</UButton>
      </div>
    </UCard>
  </div>
</template>
