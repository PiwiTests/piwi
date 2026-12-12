import { test, expect } from '../../fixtures.mjs';

// These two wait for a person in the run window, a minute at most.
test.describe(() => {
  test.describe.configure({ timeout: 70_000 });

  test('waits for you to add three items', async ({ page }) => {
    await page.goto('app.html?you=add');
    await expect(page.getByTestId('count')).toHaveText('3', { timeout: 60_000 });
  });

  test('waits for you to choose Japan', async ({ page }) => {
    await page.goto('app.html?you=pick');
    await expect(page.getByLabel('Country')).toHaveValue('Japan', { timeout: 60_000 });
  });
});
