import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { waitForHydration } from './utils';
import { totpCode, totpStep } from '../server/utils/totp';

// Two-factor sign-in end to end, on the auth-enabled server: a member turns it on from their account, then signs in
// with a recovery code and trusts the browser, signs in again without a code, and an administrator resets it.

const AUTH_BASE = 'http://localhost:3097';
const ADMIN = { username: 'admin', password: 'adminpassword123' };
const MEMBER = { username: 'two-factor-spec-member', password: 'TwoFactorSpec123!', role: 'member' };

/** Clicks Verify and answers the verify route's status and error code. */
async function verify(page: Page): Promise<{ status: number; errorCode?: string }> {
  const answer = page.waitForResponse((r) => r.url().endsWith('/api/auth/two-factor/verify'));
  await page.getByTestId('two-factor-step').getByRole('button', { name: 'Verify' }).click();
  const response = await answer;
  const body = (await response.json().catch(() => ({}))) as { data?: { errorCode?: string } };
  return { status: response.status(), errorCode: body.data?.errorCode };
}

async function signInWithPassword(page: Page) {
  await page.goto(`${AUTH_BASE}/login`);
  await waitForHydration(page);
  await page.getByLabel('Username or email').fill(MEMBER.username);
  await page.getByLabel('Password').fill(MEMBER.password);
  await page.getByRole('button', { name: 'Login' }).click();
}

test.describe.serial('Two-factor sign-in', () => {
  test.skip(!process.env.CI, 'The auth-enabled server runs in CI only (see playwright.config.ts webServer)');

  let memberId: number;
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
    for (const user of items) if (user.username === MEMBER.username) await api.delete(`/api/users/${user.id}`);
    const created = await api.post('/api/users', { data: MEMBER });
    expect(created.ok(), await created.text()).toBeTruthy();
    memberId = ((await created.json()) as { user: { id: number } }).user.id;
    await api.dispose();
  });

  test('a member turns it on from their account and gets ten recovery codes', async ({ page }) => {
    await signInWithPassword(page);
    await expect(page).not.toHaveURL(/\/login/);
    await page.goto(`${AUTH_BASE}/settings/account`);
    await waitForHydration(page);
    const card = page.getByTestId('two-factor-settings');
    await card.getByRole('button', { name: 'Turn on' }).click();
    secret = (await card.getByTestId('two-factor-secret').textContent())!.trim();
    await card.getByLabel('Code from the app').fill(totpCode(secret, totpStep()));
    await card.getByRole('button', { name: 'Turn on' }).click();
    const list = card.getByTestId('two-factor-recovery-codes');
    await expect(list.getByRole('listitem')).toHaveCount(10);
    recoveryCodes = await list.getByRole('listitem').allTextContents();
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
});
