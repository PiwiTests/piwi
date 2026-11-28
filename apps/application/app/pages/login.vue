<script setup lang="ts">
import { safeReturnPath } from '#shared/return-path';
import { accountEmailSchema } from '#shared/account-email';
import { USERNAME_MAX_LENGTH } from '#shared/project-access';
import { READ_ONLY_MESSAGE } from '#shared/operator-limits';

const { login, verifyTwoFactor } = useAuth();
const router = useRouter();
const route = useRoute();
const toast = useToast();
const config = useRuntimeConfig();

const state = reactive({
  username: '',
  password: '',
});

const loading = ref(false);
const error = ref('');

// The second step of a sign-in for an account with two-factor on: after the password, or back from GitHub or Google.
const codeStep = ref(route.query.step === 'code');
const codeState = reactive({ code: '', remember: false });

// The account a password was just set for: `/reset-password` hands its username over in the history entry's state.
onMounted(() => {
  const handedOver = (window.history.state as { username?: unknown } | null)?.username;
  if (typeof handedOver === 'string' && !state.username) state.username = handedOver;
});

// Where to land after signing in: a same-origin path handed over by a link
// that needed a session first (the reporter's per-failure links), else home.
function redirectTarget(): string {
  return safeReturnPath(route.query.redirect) ?? '/';
}

// Auth enabled and no administrator yet (a fresh instance, or only OAuth
// members): show a first-admin setup form instead (mirrors the documented
// `POST /api/auth/setup` curl flow, but reachable from the UI).
const needsSetup = ref<boolean | null>(null);
// With PIWI_SETUP_TOKEN set, only someone who can read the server's settings may create the first admin.
const setupTokenRequired = ref(false);
const setupState = reactive({
  username: '',
  password: '',
  confirmPassword: '',
  name: '',
  email: '',
  setupToken: '',
});
const setupLoading = ref(false);
const setupError = ref('');
// The token the setup link (`/login#setup=…`) filled in, so the form says where it came from while it is unchanged.
const linkedSetupToken = ref<string | null>(null);

onMounted(async () => {
  const linked = setupLinkToken(window.location.hash);
  if (linked !== undefined) {
    // Through the router, so neither the address nor the router's own record of it keeps the token.
    void router.replace({ path: route.path, query: route.query, hash: '' });
    if (linked) setupState.setupToken = linkedSetupToken.value = linked;
  }
  if (config.public.demoMode) {
    needsSetup.value = false;
    return;
  }
  try {
    const status = await $fetch<{ needsSetup: boolean; setupTokenRequired?: boolean }>('/api/auth/setup');
    needsSetup.value = status.needsSetup;
    setupTokenRequired.value = Boolean(status.setupTokenRequired);
  } catch {
    needsSetup.value = false;
  }
});

async function handleSetup() {
  if (!setupState.username || !setupState.password) {
    setupError.value = 'Please choose a username and password';
    return;
  }
  // Mirror the server's validation rules so their violations read as field
  // hints instead of a generic "Invalid request body" error.
  if (setupState.username.length < 3) {
    setupError.value = 'Username must be at least 3 characters';
    return;
  }
  if (setupState.username.length > USERNAME_MAX_LENGTH) {
    setupError.value = `Username must be at most ${USERNAME_MAX_LENGTH} characters`;
    return;
  }
  if (setupState.password.length < 8) {
    setupError.value = 'Password must be at least 8 characters';
    return;
  }
  if (setupState.password !== setupState.confirmPassword) {
    setupError.value = 'Passwords do not match';
    return;
  }
  if (!accountEmailSchema.safeParse(setupState.email).success) {
    setupError.value = setupState.email.trim()
      ? 'Enter a full email address, such as you@example.com'
      : 'Enter your email address, so you can reset a forgotten password';
    return;
  }
  if (setupTokenRequired.value && !setupState.setupToken.trim()) {
    setupError.value = 'Enter the setup token (PIWI_SETUP_TOKEN on the server)';
    return;
  }

  setupLoading.value = true;
  setupError.value = '';

  try {
    await $fetch('/api/auth/setup', {
      method: 'POST',
      body: {
        username: setupState.username,
        password: setupState.password,
        name: setupState.name || undefined,
        email: setupState.email.trim(),
        setupToken: setupTokenRequired.value ? setupState.setupToken.trim() : undefined,
      },
    });
    await login(setupState.username, setupState.password);
    toast.add({ title: 'Admin account created', description: "You're signed in.", color: 'success' });
    router.push('/');
  } catch (err: unknown) {
    const errorMessage =
      err && typeof err === 'object' && 'data' in err ? (err.data as { message?: string })?.message : undefined;
    setupError.value = errorMessage || 'Failed to create the admin account';
    toast.add({ title: 'Setup failed', description: setupError.value, color: 'error' });
  } finally {
    setupLoading.value = false;
  }
}

const oauthProviders = computed(() => {
  if (config.public.demoMode) return [];
  return (config.public.oauthProviders as string[]) || [];
});

// Check for OAuth error from callback redirect
onMounted(() => {
  const oauthError = route.query.error as string | undefined;
  if (oauthError) {
    const messages: Record<string, string> = {
      'access-denied': 'Access was denied',
      'invalid-state': 'Authentication failed (invalid state)',
      'missing-code': 'Authentication failed (missing code)',
      'oauth-failed': 'OAuth authentication failed',
      'account-exists': 'This email is already linked to a different sign-in method. Sign in with that method instead.',
      'email-unverified':
        'An account with this email has not verified it yet, so it was not linked. Sign in with its password (or accept your invite first), then connect this provider from Account settings.',
      'domain-not-allowed': 'Your email domain is not allowed to sign in here.',
      'org-not-allowed': 'You are not a member of an allowed organization.',
      'link-requires-login': 'Please sign in before connecting a provider.',
      'auth-disabled': 'Authentication is not enabled',
      'invalid-provider': 'Invalid OAuth provider',
      'read-only': READ_ONLY_MESSAGE,
    };
    error.value = messages[oauthError] || 'Authentication failed';
  }
});

async function handleLogin() {
  if (!state.username || !state.password) {
    error.value = 'Please enter your username or email and password';
    return;
  }

  loading.value = true;
  error.value = '';

  try {
    const answer = await login(state.username, state.password);
    if (answer.twoFactor) {
      codeStep.value = true;
      // In the address too, so a reload stays on the code step while the sign-in waits for it.
      void router.replace({ query: { ...route.query, step: 'code' } });
      return;
    }
    toast.add({
      title: 'Login successful',
      color: 'success',
    });
    router.push(redirectTarget());
  } catch (err: unknown) {
    const errorMessage =
      err && typeof err === 'object' && 'data' in err ? (err.data as { message?: string })?.message : undefined;
    error.value = errorMessage || 'Invalid username or password';
    toast.add({
      title: 'Login failed',
      description: error.value,
      color: 'error',
    });
  } finally {
    loading.value = false;
  }
}

async function handleCode() {
  if (!codeState.code.trim()) {
    error.value = 'Type the code your authenticator app shows, or a recovery code';
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    await verifyTwoFactor(codeState.code.trim(), codeState.remember);
    toast.add({ title: 'Login successful', color: 'success' });
    router.push(redirectTarget());
  } catch (err: unknown) {
    const data =
      err && typeof err === 'object' && 'data' in err ? (err.data as { message?: string; errorCode?: string }) : {};
    if (data?.errorCode === 'TWO_FACTOR_EXPIRED') backToPassword();
    error.value = data?.message || 'The code could not be checked. Try again.';
    toast.add({ title: 'Login failed', description: error.value, color: 'error' });
  } finally {
    loading.value = false;
  }
}

/** Leaves the code step for the password form, as an expired sign-in must. */
function backToPassword() {
  codeStep.value = false;
  codeState.code = '';
  error.value = '';
  state.password = '';
  if (route.query.step) void router.replace({ query: { ...route.query, step: undefined } });
}

function startOAuth(provider: string) {
  const target = redirectTarget();
  const query = target === '/' ? '' : `?redirect=${encodeURIComponent(target)}`;
  window.location.href = `/api/auth/oauth/${provider}/login${query}`;
}

definePageMeta({
  layout: false,
});
</script>

<template>
  <div class="min-h-screen flex flex-col items-center justify-center bg-elevated/50 gap-6 px-4">
    <BrandLogo class="h-16" />

    <UCard v-if="needsSetup === null" class="w-full max-w-md">
      <LoadingState text="Loading…" />
    </UCard>

    <UCard v-else-if="needsSetup" class="w-full max-w-md">
      <template #header>
        <h1 class="text-xl font-semibold">Create the first admin account</h1>
        <p class="text-sm text-muted mt-1">
          Authentication is enabled and no administrator exists yet. Create the administrator account to sign in.
        </p>
      </template>

      <UAlert v-if="setupError" color="error" :title="setupError" variant="subtle" class="mb-4" />

      <form class="space-y-4" method="post" @submit.prevent="handleSetup">
        <UFormField
          v-if="setupTokenRequired"
          label="Setup token"
          name="setupToken"
          :help="
            linkedSetupToken && setupState.setupToken === linkedSetupToken
              ? 'Filled in from your setup link.'
              : 'The value of PIWI_SETUP_TOKEN in the server\'s settings.'
          "
          required
        >
          <UInput
            v-model="setupState.setupToken"
            type="password"
            placeholder="Paste the setup token"
            autocomplete="off"
            :disabled="setupLoading"
            class="w-full"
          />
        </UFormField>

        <UFormField label="Username" name="username" required>
          <UInput
            v-model="setupState.username"
            type="text"
            placeholder="Choose a username"
            autocomplete="username"
            :disabled="setupLoading"
            class="w-full"
          />
        </UFormField>

        <UFormField label="Name" name="name">
          <UInput
            v-model="setupState.name"
            type="text"
            placeholder="Administrator (optional)"
            autocomplete="name"
            :disabled="setupLoading"
            class="w-full"
          />
        </UFormField>

        <UFormField
          label="Email"
          name="email"
          help="Where a password reset link goes, once the server can send email."
          required
        >
          <UInput
            v-model="setupState.email"
            type="email"
            placeholder="you@example.com"
            autocomplete="email"
            :disabled="setupLoading"
            class="w-full"
          />
        </UFormField>

        <UFormField label="Password" name="password" required>
          <UInput
            v-model="setupState.password"
            type="password"
            placeholder="Choose a password (min. 8 characters)"
            autocomplete="new-password"
            :disabled="setupLoading"
            class="w-full"
          />
        </UFormField>

        <UFormField label="Confirm password" name="confirmPassword" required>
          <UInput
            v-model="setupState.confirmPassword"
            type="password"
            placeholder="Re-enter the password"
            autocomplete="new-password"
            :disabled="setupLoading"
            class="w-full"
          />
        </UFormField>

        <UButton type="submit" block :loading="setupLoading" :disabled="setupLoading"> Create admin account </UButton>
      </form>
    </UCard>

    <UCard v-else-if="codeStep" class="w-full max-w-md" data-testid="two-factor-step" data-shot="two-factor-step">
      <template #header>
        <h1 class="text-xl font-semibold">Two-factor sign-in</h1>
      </template>

      <UAlert v-if="error" color="error" :title="error" variant="subtle" class="mb-4" />

      <form class="space-y-4" method="post" @submit.prevent="handleCode">
        <UFormField
          label="Code"
          name="code"
          description="The six digits your authenticator app shows, or one of your recovery codes."
          required
        >
          <UInput
            v-model="codeState.code"
            type="text"
            autocomplete="one-time-code"
            placeholder="123456"
            :disabled="loading"
            autofocus
            class="w-full"
          />
        </UFormField>
        <UCheckbox v-model="codeState.remember" label="Remember this browser for 30 days" :disabled="loading" />
        <UButton type="submit" block :loading="loading" :disabled="loading"> Verify </UButton>
      </form>

      <div class="mt-4 text-center">
        <UButton variant="link" color="neutral" size="sm" @click="backToPassword"> Back to sign in </UButton>
      </div>
    </UCard>

    <UCard v-else class="w-full max-w-md">
      <template #header>
        <h1 class="text-xl font-semibold">Sign in to your account</h1>
      </template>

      <UAlert v-if="error" color="error" :title="error" variant="subtle" class="mb-4" />

      <!-- OAuth buttons -->
      <div v-if="oauthProviders.length > 0" class="space-y-2 mb-4">
        <UButton
          v-if="oauthProviders.includes('google')"
          block
          color="neutral"
          variant="outline"
          @click="startOAuth('google')"
        >
          <template #leading>
            <UIcon name="i-lucide-chrome" class="size-5" />
          </template>
          Sign in with Google
        </UButton>

        <UButton
          v-if="oauthProviders.includes('github')"
          block
          color="neutral"
          variant="outline"
          @click="startOAuth('github')"
        >
          <template #leading>
            <UIcon name="i-lucide-github" class="size-5" />
          </template>
          Sign in with GitHub
        </UButton>

        <USeparator v-if="oauthProviders.length > 0" label="or continue with password" class="my-4" />
      </div>

      <!-- Password login form -->
      <form class="space-y-4" method="post" @submit.prevent="handleLogin">
        <UFormField label="Username or email" name="username" required>
          <UInput
            v-model="state.username"
            type="text"
            placeholder="Enter your username or email"
            autocomplete="username"
            :disabled="loading"
            class="w-full"
          />
        </UFormField>

        <UFormField label="Password" name="password" required>
          <UInput
            v-model="state.password"
            type="password"
            placeholder="Enter your password"
            autocomplete="current-password"
            :disabled="loading"
            class="w-full"
          />
        </UFormField>

        <UButton type="submit" block :loading="loading" :disabled="loading"> Login </UButton>
      </form>

      <div class="mt-4 text-center">
        <NuxtLink to="/forgot-password" class="text-sm text-muted hover:text-default"> Forgot password? </NuxtLink>
      </div>
    </UCard>

    <div class="flex items-center gap-4 text-sm text-muted">
      <a
        href="https://github.com/PiwiTests/piwi"
        target="_blank"
        rel="noopener"
        class="flex items-center gap-1.5 hover:text-default transition-colors"
      >
        <UIcon name="i-lucide-github" class="size-4" />
        GitHub
      </a>
      <span>·</span>
      <NuxtLink to="/settings/api" class="flex items-center gap-1.5 hover:text-default transition-colors">
        <UIcon name="i-lucide-book-open" class="size-4" />
        API Docs
      </NuxtLink>
    </div>
  </div>
</template>
