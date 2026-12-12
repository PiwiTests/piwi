import { test, expect } from '../../fixtures.mjs';

test('adds a mug and a cap', async ({ page }) => {
  await page.goto('app.html');
  await page.getByRole('button', { name: 'Add Mug' }).click();
  await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Add Cap' }).click();
  await expect(page.locator('#total')).toHaveText('€30');
  await page.waitForTimeout(1000);
});

test('adds three shirts', async ({ page }) => {
  await page.goto('app.html');
  for (let i = 0; i < 3; i++) {
    await page.getByRole('button', { name: 'Add Shirt' }).click();
    await page.waitForTimeout(400);
  }
  await expect(page.locator('#items')).toHaveText('3');
  await expect(page.locator('#total')).toHaveText('€75');
});

test.describe(() => {
  test.describe.configure({ retries: 1 });

  // Flaky on purpose: the first answer takes 1.5 s, past the 1 s the first attempt waits.
  test('applies the WELCOME code', async ({ page }, testInfo) => {
    await page.goto('app.html');
    await page.getByLabel('Discount code').pressSequentially('WELCOME', { delay: 120 });
    await page.getByRole('button', { name: 'Apply' }).click();
    await expect(page.getByRole('status', { name: 'discount' })).toHaveText('10% off', {
      timeout: testInfo.retry ? 5000 : 1000,
    });
    await page.waitForTimeout(800);
  });
});
