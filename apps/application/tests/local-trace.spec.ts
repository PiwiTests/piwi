import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * A trace file opened from this machine (`/trace`): read in the browser, never uploaded, and shown in the trace view a
 * stored trace opens in. **Import into a project** hands the same file to the project's import page.
 */
const TRACE = fileURLToPath(new URL('./fixtures/trace-evidence-1.65.zip', import.meta.url));
const HARD = `Expect "toBeEnabled" getByRole('button', { name: 'Pay now' })`;

test.describe('A local trace file', () => {
  test('opens in the trace view with nothing uploaded, and is handed to a project to keep', async ({
    page,
    request,
  }) => {
    const created = await request.post('/api/projects', { data: { name: PROJECT.LOCAL_TRACE } });
    expect([200, 201, 409]).toContain(created.status());

    const sent: string[] = [];
    page.on('request', (r) => {
      if (r.method() !== 'GET') sent.push(`${r.method()} ${r.url()}`);
    });
    await page.goto('/trace');
    await waitForHydration(page);
    await page
      .getByTestId('local-trace-input')
      .setInputFiles({ name: 'trace.zip', mimeType: 'application/zip', buffer: Buffer.alloc(8) });
    await expect(page.getByTestId('local-trace-failure')).toContainText('could not be read as a Playwright trace');

    await page.getByTestId('local-trace-input').setInputFiles(TRACE);
    // It opens on the first failed action, as a stored trace does.
    await expect(page.getByTestId('trace-failure-place')).toHaveText('Failure 1 of 2');
    await page.getByRole('button', { name: 'Next failed action' }).click();
    await expect(page.getByTestId('trace-call-title')).toHaveText(HARD);

    // The page, rendered inline from the file.
    await page.getByRole('textbox', { name: 'Filter actions' }).fill('Confirm');
    await page.getByRole('treeitem', { name: /getByRole\('button', \{ name: 'Confirm' \}\)/ }).click();
    const pane = page.locator('[data-shot="trace-action-page"]');
    await pane.getByRole('button', { name: 'DOM' }).click();
    await pane.getByRole('button', { name: 'After', exact: true }).click();
    await expect(pane.frameLocator('iframe').locator('body')).toContainText('confirmed');
    await pane.getByRole('button', { name: 'Screenshot' }).click();
    await expect(pane.getByRole('img', { name: /^The screenshot/ })).toHaveAttribute('src', /^blob:/);

    // The requests, with a body read from the file.
    const details = page.locator('[data-shot="trace-action-details"]');
    await details.getByRole('tab', { name: /^Network/ }).click();
    await details.getByRole('tab', { name: /^All/ }).click();
    await expect(details.getByTestId('trace-network-row').filter({ hasText: '/api/price' })).toContainText(
      'route fulfilled',
    );
    expect(sent.filter((r) => !r.includes('/__nuxt') && !r.includes('/_nuxt'))).toEqual([]);

    // Another file opens on its own first failure, not on the action chosen in the one before.
    await expect(page).toHaveURL(/[?&]action=/);
    await page.getByTestId('local-trace-input').setInputFiles(TRACE);
    await expect(page.getByTestId('trace-failure-place')).toHaveText('Failure 1 of 2');

    await page.getByTestId('local-trace-import').click();
    await page.getByRole('menuitem', { name: PROJECT.LOCAL_TRACE }).click();
    await expect(page).toHaveURL(/\/projects\/\d+\/import$/);
    await expect(page.getByText('trace-evidence-1.65.zip').first()).toBeVisible();
  });
});
