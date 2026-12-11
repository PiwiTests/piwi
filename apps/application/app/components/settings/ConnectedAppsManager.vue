<script setup lang="ts">
import type { ConnectedApp, ConnectedAppsResponse } from '~~/types/api';
import { runTargetPresence, type RunTargetPresence } from '#shared/run-target-presence';
import type { TestRequestProgress } from '#shared/test-request-progress';

/**
 * The apps a user connected through the device flow (Piwi Picker, an editor, the desktop app, Piwi Runner), each with
 * when it last connected and, for an app that runs tests, how it stands with a dot of its tone (`runTargetPresence`:
 * online, online without its live connection, or unreachable, with why and what to do) and whether it may compare a
 * test with the team's CI; **Revoke** disconnects one. Keyed
 * by `userId`, as `ApiKeysManager` is, so it serves the Account page and the administrator's Users page alike. On the
 * person's own list, an app that runs tests and is not unreachable offers **Send a test request**, and its row follows
 * the test until the app answers it (`useConnectedAppTests`).
 */
const props = defineProps<{ userId: number }>();

const toast = useToast();
const { authState } = useAuth();
const tests = useConnectedAppTests();
/** Whether the list is the signed-in person's own: a test request goes to one's own apps alone. */
const ownList = computed(() => authState.value.user?.id === props.userId);

const KIND_ICONS: Record<ConnectedApp['kind'], string> = {
  picker: 'i-lucide-mouse-pointer-click',
  editor: 'i-lucide-code',
  desktop: 'i-lucide-monitor',
  runner: 'i-lucide-server',
};

const apps = ref<ConnectedApp[]>([]);

const PRESENCE_DOTS: Record<RunTargetPresence['tone'], string> = {
  online: 'bg-success',
  polling: 'bg-warning',
  unreachable: 'bg-error',
};

const TEST_DOTS: Record<TestRequestProgress['tone'], string> = {
  pending: 'bg-warning',
  success: 'bg-success',
  error: 'bg-error',
};

/** Whether the row offers **Send a test request**: one of the person's own apps that runs tests and can be reached. */
function canSendTest(app: ConnectedApp): boolean {
  const presence = presenceOf(app);
  return ownList.value && !!app.target && !!presence && presence.tone !== 'unreachable';
}

/** How an app that runs tests stands, shown in the browser alone, as of its clock; null for any other app. */
function presenceOf(app: ConnectedApp): RunTargetPresence | null {
  if (!app.target || (app.kind !== 'desktop' && app.kind !== 'runner')) return null;
  return runTargetPresence(app.kind, app.target);
}

async function loadApps() {
  try {
    apps.value = (await $fetch<ConnectedAppsResponse>(`/api/users/${props.userId}/connected-apps`)).items;
  } catch {
    apps.value = [];
  }
}

watch(() => props.userId, loadApps, { immediate: true });

const isRevokeOpen = ref(false);
const appToRevoke = ref<ConnectedApp | null>(null);

function confirmRevoke(app: ConnectedApp) {
  appToRevoke.value = app;
  isRevokeOpen.value = true;
}

async function revoke() {
  const app = appToRevoke.value;
  if (!app) return;
  // appToRevoke stays set: the closing modal still renders its text.
  isRevokeOpen.value = false;
  try {
    await $fetch(`/api/users/${props.userId}/api-keys/${app.id}`, { method: 'DELETE' });
    toast.add({ title: 'App disconnected', description: `"${app.name}" has to connect again`, color: 'success' });
    await loadApps();
  } catch (error: unknown) {
    const message =
      error && typeof error === 'object' && 'data' in error ? (error.data as { message?: string })?.message : undefined;
    toast.add({ title: 'Failed to disconnect the app', description: message || 'An error occurred', color: 'error' });
  }
}
</script>

<template>
  <div class="space-y-4">
    <p class="text-sm text-muted">
      The apps connected to this instance from their own window: Piwi Picker, an editor, the desktop app, Piwi Runner.
      Each holds a key of its own; revoke one to disconnect it.
    </p>

    <div v-if="apps.length > 0" class="space-y-2" data-shot="connected-apps">
      <div
        v-for="app in apps"
        :key="app.id"
        class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-lg border border-default px-4 py-3"
      >
        <div class="flex-1 min-w-0">
          <div class="flex items-start gap-2">
            <UIcon :name="KIND_ICONS[app.kind] ?? 'i-lucide-plug'" class="text-muted shrink-0 mt-1" />
            <span class="font-medium min-w-0 break-words">{{ app.name }}</span>
          </div>
          <div class="text-xs text-muted mt-1 flex flex-wrap gap-x-4">
            <span>Connected: <ClientDate :date="app.createdAt" date-only /></span>
            <ClientOnly v-if="presenceOf(app)">
              <span class="inline-flex items-center gap-1.5" data-testid="connected-app-presence">
                <span aria-hidden="true" :class="['size-2 rounded-full', PRESENCE_DOTS[presenceOf(app)!.tone]]" />
                {{ presenceOf(app)!.label }}
              </span>
            </ClientOnly>
            <ClientOnly v-if="app.target && !app.target.online && app.target.lastSeenAt">
              <span>Last seen <ClientDate :date="app.target.lastSeenAt" relative /></span>
            </ClientOnly>
            <span v-else-if="!app.target && app.lastUsedAt"
              >Last used: <ClientDate :date="app.lastUsedAt" date-only
            /></span>
            <span v-if="app.target?.version">Version {{ app.target.version }}</span>
            <span v-if="app.target?.compares">Compares with the team instance</span>
          </div>
          <ClientOnly>
            <p v-if="presenceOf(app)?.reason" class="text-xs text-muted mt-1" data-testid="connected-app-reason">
              {{ presenceOf(app)!.reason }}
            </p>
            <!-- Rendered empty first, so a screen reader announces the first words that come in. -->
            <p
              v-if="app.target"
              :class="['text-xs text-muted flex items-start gap-1.5', { 'mt-1': tests.progressOf(app.target.id) }]"
              data-testid="connected-app-test-request"
              aria-live="polite"
            >
              <template v-if="tests.progressOf(app.target.id)">
                <span
                  aria-hidden="true"
                  :class="['size-2 rounded-full shrink-0 mt-1', TEST_DOTS[tests.progressOf(app.target.id)!.tone]]"
                />
                <span>{{ tests.progressOf(app.target.id)!.sentence }}</span>
              </template>
            </p>
          </ClientOnly>
        </div>
        <div class="flex flex-wrap items-center gap-2 sm:justify-end sm:shrink-0">
          <ClientOnly>
            <UButton
              v-if="canSendTest(app)"
              label="Send a test request"
              color="neutral"
              variant="outline"
              size="sm"
              :loading="tests.sending.value === app.target!.id"
              :disabled="tests.sending.value !== null || tests.isMoving(app.target!.id)"
              data-testid="connected-app-send-test"
              @click="tests.send(app.target!.id)"
            />
          </ClientOnly>
          <UButton
            label="Revoke"
            icon="i-lucide-unplug"
            color="error"
            variant="ghost"
            size="sm"
            @click="confirmRevoke(app)"
          />
        </div>
      </div>
    </div>

    <div v-else class="text-center text-muted py-6 text-sm">
      No connected apps. Connect Piwi Picker, an editor or the desktop app from its own window.
    </div>

    <ClientOnly>
      <UModal :open="isRevokeOpen" title="Disconnect app" @update:open="isRevokeOpen = $event">
        <template #body>
          <p>
            Disconnect <strong>"{{ appToRevoke?.name }}"</strong>? It loses access at once and has to connect again.
          </p>
        </template>
        <template #footer>
          <UButton color="neutral" variant="ghost" label="Cancel" @click="isRevokeOpen = false" />
          <UButton color="error" label="Revoke" icon="i-lucide-unplug" @click="revoke" />
        </template>
      </UModal>
    </ClientOnly>
  </div>
</template>
