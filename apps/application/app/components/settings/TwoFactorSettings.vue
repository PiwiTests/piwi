<script setup lang="ts">
/**
 * Settings → Account → Two-factor sign-in, and the setup page of a person the instance requires it of: turning it on
 * (a QR code for the authenticator app, then a code from it, then ten recovery codes shown once), new recovery codes
 * and turning it off, each of which asks for a current code. `done` is emitted once the recovery codes are put away.
 */
import { renderSVG } from 'uqr';
import type { ApiResponse } from '~~/types/api';

type Status = ApiResponse<typeof import('~~/server/api/auth/two-factor/index.get').default>;
type Setup = ApiResponse<typeof import('~~/server/api/auth/two-factor/setup.post').default>;

const emit = defineEmits<{ done: [] }>();

const toast = useToast();
const { copy } = useCopy();
const { saveBlob } = useDesktopDownload();

const {
  data: status,
  status: fetchStatus,
  error: fetchError,
  refresh,
} = useFetch<Status>('/api/auth/two-factor', { key: 'two-factor-status', server: false, lazy: true });

const busy = ref(false);
const setup = ref<Setup | null>(null);
const setupCode = ref('');
const recoveryCodes = ref<string[] | null>(null);
// The change a current code confirms: new recovery codes, or turning it off. It outlives the modal's closing, so the
// modal keeps its words while it fades out.
const confirming = ref<'recovery-codes' | 'disable'>('recovery-codes');
const confirmOpen = ref(false);
const confirmCode = ref('');

const qrSvg = computed(() => (setup.value ? renderSVG(setup.value.otpauthUrl, { border: 1 }) : ''));

function failed(e: unknown, title: string) {
  toast.add({ title, description: errorMessage(e, 'Something went wrong'), color: 'error' });
}

async function startSetup() {
  busy.value = true;
  try {
    setup.value = await $fetch<Setup>('/api/auth/two-factor/setup', { method: 'POST' });
    setupCode.value = '';
  } catch (e) {
    failed(e, 'Could not start two-factor sign-in');
  } finally {
    busy.value = false;
  }
}

async function finishSetup() {
  busy.value = true;
  try {
    const answer = await $fetch<ApiResponse<typeof import('~~/server/api/auth/two-factor/enable.post').default>>(
      '/api/auth/two-factor/enable',
      { method: 'POST', body: { code: setupCode.value.trim() } },
    );
    setup.value = null;
    recoveryCodes.value = answer.recoveryCodes;
    toast.add({ title: 'Two-factor sign-in is on', color: 'success' });
    await refresh();
  } catch (e) {
    failed(e, 'Two-factor sign-in is still off');
  } finally {
    busy.value = false;
  }
}

function openConfirm(change: 'recovery-codes' | 'disable') {
  confirming.value = change;
  confirmCode.value = '';
  confirmOpen.value = true;
}

async function confirmChange() {
  const change = confirming.value;
  busy.value = true;
  try {
    const code = confirmCode.value.trim();
    if (change === 'recovery-codes') {
      const answer = await $fetch<
        ApiResponse<typeof import('~~/server/api/auth/two-factor/recovery-codes.post').default>
      >('/api/auth/two-factor/recovery-codes', { method: 'POST', body: { code } });
      recoveryCodes.value = answer.recoveryCodes;
      toast.add({ title: 'New recovery codes made', description: 'The old ones no longer work.', color: 'success' });
    } else {
      await $fetch<ApiResponse<typeof import('~~/server/api/auth/two-factor/disable.post').default>>(
        '/api/auth/two-factor/disable',
        { method: 'POST', body: { code } },
      );
      recoveryCodes.value = null;
      toast.add({ title: 'Two-factor sign-in is off', color: 'success' });
    }
    confirmOpen.value = false;
    await refresh();
  } catch (e) {
    failed(e, change === 'disable' ? 'Two-factor sign-in is still on' : 'The recovery codes did not change');
  } finally {
    busy.value = false;
  }
}

function codesSaved() {
  recoveryCodes.value = null;
  emit('done');
}

async function downloadCodes() {
  if (!recoveryCodes.value) return;
  const text = `Piwi recovery codes for ${window.location.host}\nEach one signs in once in place of a code.\n\n${recoveryCodes.value.join('\n')}\n`;
  await saveBlob(new Blob([text], { type: 'text/plain' }), 'piwi-recovery-codes.txt');
}
</script>

<template>
  <div class="space-y-4" data-testid="two-factor-settings">
    <LoadingState v-if="!status && (fetchStatus === 'idle' || fetchStatus === 'pending')" />

    <ErrorState v-else-if="!status && fetchError" text="Could not read your two-factor sign-in.">
      <template #action>
        <UButton size="sm" color="neutral" variant="outline" @click="() => refresh()">Try again</UButton>
      </template>
    </ErrorState>

    <!-- The recovery codes, shown once after turning it on or making new ones. -->
    <div v-else-if="recoveryCodes" class="space-y-3" data-testid="two-factor-recovery-codes">
      <p class="text-sm text-highlighted leading-relaxed">
        Keep these recovery codes somewhere safe, apart from your authenticator: each one signs you in once if you lose
        it. They are shown this once.
      </p>
      <ul class="grid grid-cols-2 gap-2 font-mono text-sm text-highlighted">
        <li v-for="code in recoveryCodes" :key="code">{{ code }}</li>
      </ul>
      <div class="flex flex-wrap gap-2">
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-copy"
          @click="copy(recoveryCodes.join('\n'), { toast: 'Recovery codes copied' })"
        >
          Copy
        </UButton>
        <UButton color="neutral" variant="outline" icon="i-lucide-download" @click="downloadCodes">Download</UButton>
        <UButton @click="codesSaved">Done</UButton>
      </div>
    </div>

    <!-- Turning it on: the QR code, the secret, and a code from the app. -->
    <form v-else-if="setup" class="space-y-3" method="post" @submit.prevent="finishSetup">
      <p class="text-sm text-highlighted leading-relaxed">
        Scan this QR code with your authenticator app, or type the key it shows below, then type the six-digit code the
        app shows.
      </p>
      <!-- eslint-disable-next-line vue/no-v-html -- an SVG drawn here from the otpauth address -->
      <div
        class="w-48 rounded-md bg-white p-2"
        role="img"
        aria-label="QR code for your authenticator app"
        v-html="qrSvg"
      />
      <div class="flex items-center gap-2">
        <code class="font-mono text-sm text-highlighted break-all" data-testid="two-factor-secret">{{
          setup.secret
        }}</code>
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-copy"
          aria-label="Copy the key"
          title="Copy the key"
          @click="copy(setup.secret, { toast: 'Key copied' })"
        />
      </div>
      <UFormField label="Code from the app" name="two-factor-setup-code" required>
        <UInput
          v-model="setupCode"
          autocomplete="one-time-code"
          inputmode="numeric"
          placeholder="123456"
          :disabled="busy"
          class="w-full sm:w-48"
        />
      </UFormField>
      <div class="flex gap-2">
        <UButton type="submit" :loading="busy" :disabled="busy || !setupCode.trim()">Turn on</UButton>
        <UButton color="neutral" variant="outline" :disabled="busy" @click="setup = null">Cancel</UButton>
      </div>
    </form>

    <div v-else-if="status?.enabled" class="space-y-3">
      <div>
        <p class="text-sm text-highlighted leading-relaxed">
          Every sign-in asks for a code from your authenticator app.
        </p>
        <p class="text-xs text-muted">
          {{ status.recoveryCodesLeft }} recovery code{{ status.recoveryCodesLeft === 1 ? '' : 's' }} left.
        </p>
        <p v-if="status.required" class="text-xs text-muted">This instance requires it of you, so it stays on.</p>
      </div>
      <div class="flex flex-wrap gap-2">
        <UButton color="neutral" variant="outline" @click="openConfirm('recovery-codes')">New recovery codes</UButton>
        <UButton v-if="!status.required" color="neutral" variant="outline" @click="openConfirm('disable')">
          Turn off
        </UButton>
      </div>
    </div>

    <div v-else class="space-y-3">
      <p class="text-sm text-highlighted leading-relaxed">
        Off. Turn it on to sign in with a code from an authenticator app as well as your password or provider.
      </p>
      <p v-if="status && !status.canStoreSecrets" class="text-xs text-muted">
        It needs <code>PIWI_SECRET_KEY</code> set on the server, which keeps the authenticator's key encrypted.
      </p>
      <UButton :loading="busy" :disabled="busy || (status ? !status.canStoreSecrets : false)" @click="startSetup">
        Turn on
      </UButton>
    </div>

    <UModal
      v-model:open="confirmOpen"
      :title="confirming === 'disable' ? 'Turn two-factor sign-in off' : 'Make new recovery codes'"
    >
      <template #body>
        <form id="two-factor-confirm" class="space-y-3" method="post" @submit.prevent="confirmChange">
          <p class="text-sm text-highlighted leading-relaxed">
            Type the code your authenticator app shows, or one of your recovery codes.
          </p>
          <UFormField label="Code" name="two-factor-confirm-code" required>
            <UInput v-model="confirmCode" autocomplete="one-time-code" :disabled="busy" autofocus class="w-full" />
          </UFormField>
        </form>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton color="neutral" variant="outline" :disabled="busy" @click="confirmOpen = false">Cancel</UButton>
          <UButton type="submit" form="two-factor-confirm" :loading="busy" :disabled="busy || !confirmCode.trim()">
            {{ confirming === 'disable' ? 'Turn off' : 'Make new codes' }}
          </UButton>
        </div>
      </template>
    </UModal>
  </div>
</template>
