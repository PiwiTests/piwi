import { test, expect } from '@playwright/test';

// Tests whose worker has more than one page: the tile lists them all and shows the newest; ⧉ opens one in a window.

test('prints the receipt in a popup', async ({ page }) => {
  await page.goto('app.html');
  await page.getByRole('button', { name: 'Add Mug' }).click();
  await page.getByLabel('Name').pressSequentially('Ada', { delay: 120 });
  await page.getByRole('button', { name: 'Pay now' }).click();
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Print receipt' }).click();
  const receipt = await popup;
  await expect(receipt.getByTestId('paid')).toHaveText('Ada, paid from France');
  await expect(receipt.locator('#total')).toHaveText('€12');
  await receipt.waitForTimeout(1500);
  // Once the popup closes, the tile shows the shop again.
  await receipt.close();
  await expect(page.getByRole('status', { name: 'payment' })).toHaveText('Thanks Ada, paid from France');
  await page.waitForTimeout(1500);
});

test('opens the size chart in a new tab', async ({ page }) => {
  await page.goto('app.html');
  const tab = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Size chart' }).click();
  const chart = await tab;
  await expect(chart.getByRole('cell', { name: '104 cm' })).toBeVisible();
  await chart.waitForTimeout(1500);
  await chart.close();
  await page.getByRole('button', { name: 'Add Shirt' }).click();
  await expect(page.locator('#items')).toHaveText('1');
  await page.waitForTimeout(1000);
});

test('compares two carts in two pages', async ({ page, context }) => {
  await page.goto('app.html');
  await page.getByRole('button', { name: 'Add Mug' }).click();
  const second = await context.newPage();
  await second.goto('app.html');
  for (let i = 0; i < 2; i++) {
    await second.getByRole('button', { name: 'Add Cap' }).click();
    await second.waitForTimeout(400);
  }
  await expect(page.locator('#total')).toHaveText('€12');
  await expect(second.locator('#total')).toHaveText('€36');
  await page.waitForTimeout(2500);
});

test.describe(() => {
  test.describe.configure({ timeout: 70_000 });

  // Waits up to a minute for a person to click Confirm order in the popup, in its tile or its own window.
  test('waits for you to confirm in the popup', async ({ page }) => {
    await page.goto('app.html?you=confirm');
    await page.getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByRole('status', { name: 'order' })).toHaveText('Order confirmed', { timeout: 60_000 });
    await page.waitForTimeout(1500);
  });
});
