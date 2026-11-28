import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { waitForHydration } from './utils';
import { totpCode, totpStep } from '../server/utils/totp';

// Two-factor sign-in end to end: a member turns it on from their account, then signs in with a recovery code and
// trusts the browser, signs in again without a code, and an administrator resets it. Then the instance requires it of
// administrators, and an administrator without it is sent to turn it on.
//
// A requirement holds every administrator of its server, so the spec runs against a server of its own, on port 3093,
// which only CI starts (see playwright.config.ts); it is skipped elsewhere. To run it locally, start an auth-enabled
// server with PIWI_SECRET_KEY set and point PIWI_TWO_FACTOR_TEST_URL at it.

const AUTH_BASE = process.env.PIWI_TWO_FACTOR_TEST_URL ?? 'http://localhost:3093';
const ADMIN = { username: 'admin', password: 'adminpassword123' };
const MEMBER = { username: 'two-factor-spec-member', password: 'TwoFactorSpec123!', role: 'member' };
// The administrator the requirement sends to turn it on.
const NEWCOMER = { username: 'two-factor-spec-newcomer', password: 'TwoFactorSpec123!', role: 'administrator' };

/** Clicks Verify and answers the verify route's status and error code. */
async function verify(page: Page): Promise<{ status: number; errorCode?: string }> {
  const answer = page.waitForResponse((r) => r.url().endsWith('/api/auth/two-factor/verify'));
  await page.getByTestId('two-factor-step').getByRole('button', { name: 'Verify' }).click();
  const response = await answer;
  const body = (await response.json().catch(() => ({}))) as { data?: { errorCode?: string } };
  return { status: response.status(), errorCode: body.data?.errorCode };
}

async function signInWithPassword(page: Page, account: { username: string; password: string } = MEMBER) {
  await page.goto(`${AUTH_BASE}/login`);
  await waitForHydration(page);
  await page.getByLabel('Username or email').fill(account.username);
  await page.getByLabel('Password').fill(account.password);
  await page.getByRole('button', { name: 'Login' }).click();
}

/** Turns two-factor on in an account card or on the setup page, and answers its secret once the codes show. */
async function turnOn(page: Page): Promise<string> {
  const card = page.getByTestId('two-factor-settings');
  await card.getByRole('button', { name: 'Turn on' }).click();
  const secret = (await card.getByTestId('two-factor-secret').textContent())!.trim();
  await card.getByLabel('Code from the app').fill(totpCode(secret, totpStep()));
  await card.getByRole('button', { name: 'Turn on' }).click();
  await expect(card.getByTestId('two-factor-recovery-codes').getByRole('listitem')).toHaveCount(10);
  return secret;
}

test.describe.serial('Two-factor sign-in', () => {
  test.skip(
    !process.env.CI && !process.env.PIWI_TWO_FACTOR_TEST_URL,
    'The two-factor server only runs in CI (see playwright.config.ts webServer), or at PIWI_TWO_FACTOR_TEST_URL',
  );

  let memberId: number;
  let adminKey = '';
  let secret = '';
  let recoveryCodes: string[] = [];

  test.beforeAll(async ({ playwright }) => {
    // The setup is refused once the instance has a user, which is the case after the first run.
    await fetch(`${AUTH_BASE}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...ADMIN, name: 'Admin' }),
    });
    const api = await playwright.request.newContext({ baseURL: AUTH_BASE });
    expect((await api.post('/api/auth/login', { data: ADMIN })).ok()).toBeTruthy();
    const { items } = (await (await api.get('/api/users')).json()) as { items: { id: number; username: string }[] };
    const ours = [MEMBER, NEWCOMER].map((account) => account.username);
    for (const user of items) if (ours.includes(user.username)) await api.delete(`/api/users/${user.id}`);
    const ids: number[] = [];
    for (const account of [MEMBER, NEWCOMER]) {
      const created = await api.post('/api/users', { data: account });
      expect(created.ok(), await created.text()).toBeTruthy();
      ids.push(((await created.json()) as { user: { id: number } }).user.id);
    }
    memberId = ids[0]!;
    const adminId = items.find((user) => user.username === ADMIN.username)!.id;
    const key = await api.post(`/api/users/${adminId}/api-keys`, { data: { name: 'two-factor-spec' } });
    adminKey = ((await key.json()) as { key: string }).key;
    await api.dispose();
  });

  // The requirement is set and lifted with the administrator's API key, which it never holds back: lifted here too,
  // whatever ended the run, so a retry starts on an instance that requires nothing.
  const setRequirement = (request: APIRequestContext, requirement: string) =>
    request.put(`${AUTH_BASE}/api/settings/two-factor`, {
      data: { requirement },
      headers: { Authorization: `Bearer ${adminKey}` },
    });
  test.afterAll(async ({ playwright }) => {
    const api = await playwright.request.newContext();
    if (adminKey) expect((await setRequirement(api, 'optional')).ok()).toBeTruthy();
    await api.dispose();
  });

  test('a member turns it on from their account and gets ten recovery codes', async ({ page }) => {
    await signInWithPassword(page);
    await expect(page).not.toHaveURL(/\/login/);
    await page.goto(`${AUTH_BASE}/settings/account`);
    await waitForHydration(page);
    const card = page.getByTestId('two-factor-settings');
    secret = await turnOn(page);
    recoveryCodes = await card.getByTestId('two-factor-recovery-codes').getByRole('listitem').allTextContents();
    await card.getByRole('button', { name: 'Done' }).click();
    await expect(card).toContainText('10 recovery codes left');
  });

  test('a sign-in then asks for the code; a wrong one is refused, an authenticator code and a recovery code work', async ({
    page,
  }) => {
    await signInWithPassword(page);
    const step = page.getByTestId('two-factor-step');
    await expect(step).toBeVisible();
    // No session yet: the first step alone opens nothing.
    const before = (await (await page.request.get(`${AUTH_BASE}/api/auth/me`)).json()) as { authenticated: boolean };
    expect(before.authenticated).toBe(false);

    // The pending sign-in's cookie is sealed with a key of its own: sent as the session cookie, it signs nobody in.
    const pending = (await page.context().cookies(AUTH_BASE)).find((c) => c.name === '__Host-piwi_two_factor');
    expect(pending).toBeTruthy();
    const replayed = await page.request.get(`${AUTH_BASE}/api/auth/me`, {
      headers: { cookie: `__Host-piwi_session=${pending!.value}` },
    });
    expect(((await replayed.json()) as { authenticated: boolean }).authenticated).toBe(false);

    await step.getByLabel('Code').fill('000000');
    expect(await verify(page)).toEqual({ status: 401, errorCode: 'WRONG_CODE' });

    // The next step's code: the one that turned it on is spent.
    await step.getByLabel('Code').fill(totpCode(secret, totpStep() + 1));
    expect((await verify(page)).status).toBe(200);
    await expect(page).not.toHaveURL(/\/login/);

    // Without Remember, the next sign-in asks again; a recovery code works in place of a code.
    await page.request.post(`${AUTH_BASE}/api/auth/logout`);
    await signInWithPassword(page);
    await expect(step).toBeVisible();
    await step.getByLabel('Code').fill(recoveryCodes[0]!);
    await step.getByLabel('Remember this browser for 30 days').check();
    expect((await verify(page)).status).toBe(200);
    await expect(page).not.toHaveURL(/\/login/);
    const me = (await (await page.request.get(`${AUTH_BASE}/api/auth/me`)).json()) as {
      user: { username: string } | null;
    };
    expect(me.user?.username).toBe(MEMBER.username);
    const status = (await (await page.request.get(`${AUTH_BASE}/api/auth/two-factor`)).json()) as {
      recoveryCodesLeft: number;
    };
    expect(status.recoveryCodesLeft).toBe(9);

    // The trusted browser's cookie does not sign in on its own either.
    const trusted = (await page.context().cookies(AUTH_BASE)).find((c) => c.name === '__Host-piwi_trusted');
    expect(trusted).toBeTruthy();
    const asSession = await page.request.get(`${AUTH_BASE}/api/auth/me`, {
      headers: { cookie: `__Host-piwi_session=${trusted!.value}` },
    });
    expect(((await asSession.json()) as { authenticated: boolean }).authenticated).toBe(false);

    // The trusted browser skips the code at the next sign-in.
    await page.request.post(`${AUTH_BASE}/api/auth/logout`);
    await signInWithPassword(page);
    await expect(page).not.toHaveURL(/\/login/);
  });

  test('a spent recovery code is refused, and an administrator’s reset lets the member in without a code', async ({
    browser,
    playwright,
  }) => {
    const fresh = await browser.newContext();
    const page = await fresh.newPage();
    await signInWithPassword(page);
    await page.getByTestId('two-factor-step').getByLabel('Code').fill(recoveryCodes[0]!);
    expect(await verify(page)).toEqual({ status: 401, errorCode: 'WRONG_CODE' });
    await fresh.close();

    const api = await playwright.request.newContext({ baseURL: AUTH_BASE });
    expect((await api.post('/api/auth/login', { data: ADMIN })).ok()).toBeTruthy();
    const reset = await api.delete(`/api/users/${memberId}/two-factor`);
    expect(await reset.json()).toEqual({ reset: true });
    const { items } = (await (
      await api.get('/api/audit-events', { params: { subjectId: memberId, subjectType: 'user' } })
    ).json()) as {
      items: { action: string; details: Record<string, unknown> | null }[];
    };
    expect(items.map((item) => item.action)).toEqual(
      expect.arrayContaining(['auth.two-factor-reset', 'auth.two-factor-enabled', 'auth.sign-in-failed']),
    );
    expect(items.find((item) => item.details?.secondFactor === 'recovery-code')?.details).toMatchObject({
      method: 'password',
      recoveryCodesLeft: 9,
    });
    await api.dispose();

    const later = await browser.newContext();
    const again = await later.newPage();
    await signInWithPassword(again);
    await expect(again).not.toHaveURL(/\/login/);
    await later.close();
  });

  test('an instance requiring it of administrators sends one without it to turn it on, and lets them in once it is', async ({
    browser,
    playwright,
  }) => {
    const started = new Date(Date.now() - 1000).toISOString();
    const admin = await playwright.request.newContext({ baseURL: AUTH_BASE });
    expect((await admin.post('/api/auth/login', { data: ADMIN })).ok()).toBeTruthy();
    expect((await setRequirement(admin, 'administrators')).ok()).toBeTruthy();
    try {
      // An administrator without two-factor is refused everything but turning it on; their API key keeps working.
      const refused = await admin.get('/api/projects');
      expect(refused.status()).toBe(403);
      expect(((await refused.json()) as { data: { errorCode: string } }).data.errorCode).toBe(
        'TWO_FACTOR_SETUP_REQUIRED',
      );
      expect(
        ((await (await admin.get('/api/auth/me')).json()) as { twoFactorSetupRequired: boolean })
          .twoFactorSetupRequired,
      ).toBe(true);
      const withKey = await admin.get('/api/projects', { headers: { Authorization: `Bearer ${adminKey}` } });
      expect(withKey.status()).toBe(200);

      // A session the new administrator opened elsewhere with the password alone is held back too.
      const elsewhere = await playwright.request.newContext({ baseURL: AUTH_BASE });
      expect((await elsewhere.post('/api/auth/login', { data: NEWCOMER })).ok()).toBeTruthy();
      expect((await elsewhere.get('/api/projects')).status()).toBe(403);

      // A new administrator signs in, lands on the setup, and is kept there from any other page.
      const context = await browser.newContext();
      const page = await context.newPage();
      await signInWithPassword(page, NEWCOMER);
      await expect(page).toHaveURL(/\/two-factor-setup/);
      await page.goto(`${AUTH_BASE}/settings/users`);
      await expect(page).toHaveURL(/\/two-factor-setup\?redirect=/);
      await waitForHydration(page);
      await expect(page.getByTestId('two-factor-setup')).toContainText('This instance requires it of your account');

      // Once it is on, Done goes on to the page asked for, where the requirement and the mark show.
      await turnOn(page);
      await page.getByTestId('two-factor-settings').getByRole('button', { name: 'Done' }).click();
      await expect(page).toHaveURL(/\/settings\/users$/);
      // Turning it on signed out that other session, which no code opened.
      expect((await elsewhere.get('/api/projects')).status()).toBe(401);
      await elsewhere.dispose();
      await expect(page.getByTestId('two-factor-setup')).toHaveCount(0);
      await expect(page.locator('[data-tour="users-two-factor"]')).toContainText('Administrators');
      await expect(page.getByRole('row', { name: new RegExp(NEWCOMER.username) })).toContainText(
        'Two-factor sign-in on',
      );
      await expect(page.getByRole('row', { name: new RegExp(`@${ADMIN.username}\\b`) })).not.toContainText(
        'Two-factor sign-in on',
      );

      // While it is required of them, their account card has no Turn off.
      await page.goto(`${AUTH_BASE}/settings/account`);
      const card = page.getByTestId('two-factor-settings');
      await expect(card).toContainText('This instance requires it of you, so it stays on.');
      await expect(card.getByRole('button', { name: 'Turn off' })).toHaveCount(0);
      await context.close();
    } finally {
      expect((await setRequirement(admin, 'optional')).ok()).toBeTruthy();
    }
    // Lifted, the administrator without two-factor is served again, and the change is in the audit log.
    expect((await admin.get('/api/projects')).status()).toBe(200);
    const { items } = (await (
      await admin.get('/api/audit-events', { params: { action: 'settings.changed', from: started } })
    ).json()) as {
      items: { details: { area?: string } | null }[];
    };
    expect(items.filter((item) => item.details?.area === 'two-factor')).toHaveLength(2);
    await admin.dispose();
  });
});
