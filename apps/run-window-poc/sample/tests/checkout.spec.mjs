import { test, expect } from '../../fixtures.mjs';

const people = [
  ['Ada', 'France'],
  ['Grace', 'Japan'],
  ['Linus', 'Germany'],
  ['Margaret', 'India'],
];

for (const [name, country] of people) {
  test(`${name} pays from ${country}`, async ({ page }) => {
    await page.goto('app.html');
    await page.getByLabel('Name').pressSequentially(name, { delay: 200 });
    await page.getByLabel('Country').selectOption(country);
    await page.waitForTimeout(600);
    await page.getByRole('button', { name: 'Pay now' }).click();
    // Margaret's expected country is wrong on purpose, for a failure to look at.
    const expected = name === 'Margaret' ? 'Iceland' : country;
    await expect(page.getByRole('status', { name: 'payment' })).toHaveText(`Thanks ${name}, paid from ${expected}`, {
      timeout: 2000,
    });
    await page.waitForTimeout(800);
  });
}
