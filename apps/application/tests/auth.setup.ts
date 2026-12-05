import { test as setup, expect } from './fixtures';

/**
 * The `auth-setup` project: the first-admin form of the CI-only auth server (port 3099), which creates the
 * `admin` account every spec on that server signs in with. It needs the server's users table empty, so it runs in
 * every shard before any spec (the `chromium` project depends on it), whichever specs the shard holds.
 */

const AUTH_SERVER_URL = 'http://localhost:3099';

setup('first-admin setup form creates the admin from the browser', async ({ page }) => {
  setup.skip(!process.env.CI, 'Auth server tests only run in CI (see playwright.config.ts webServer)');
  // Opened from a setup link: the page takes the token out of the address. This server asks for none.
  await page.goto(`${AUTH_SERVER_URL}/login#setup=from-a-setup-link`);
  await expect(page.getByRole('heading', { name: 'Create the first admin account' })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('');

  await page.getByRole('textbox', { name: 'Username*' }).fill('admin');
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Administrator');
  await page.getByRole('textbox', { name: 'Email*' }).fill('admin@example.com');
  await page.getByRole('textbox', { name: 'Password*', exact: true }).fill('adminpassword123');
  await page.getByRole('textbox', { name: 'Confirm password*' }).fill('adminpassword123');
  await page.getByRole('button', { name: 'Create admin account' }).click();

  // Setup logs the new admin in and lands on the dashboard.
  await expect(page.getByText('Admin account created', { exact: true })).toBeVisible();
  await page.waitForURL(`${AUTH_SERVER_URL}/`);
  // The token stays out of the history the navigation wrote.
  await page.goBack();
  await expect(page).toHaveURL(`${AUTH_SERVER_URL}/login`);
});
