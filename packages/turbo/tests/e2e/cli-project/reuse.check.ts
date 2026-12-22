import { expect } from '@playwright/test';
import { test } from './fixtures';

const guidOf = (context: object) => (context as { _guid: string })._guid;
let first: string;

test('leaves the context offline', async ({ context, page }) => {
  first = guidOf(context);
  await context.setOffline(true);
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
});

test('starts online', async ({ context, page }) => {
  console.log(`same context: ${guidOf(context) === first}`);
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
});
