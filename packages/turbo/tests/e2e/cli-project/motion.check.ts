import { test } from './fixtures';

test('prints what the page is told', async ({ page }) => {
  const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  console.log(`reduced motion: ${reduced}, locale: ${await page.evaluate(() => navigator.language)}`);
});
