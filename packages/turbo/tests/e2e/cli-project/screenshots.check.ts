import { expect, type Page } from '@playwright/test';
import { test } from './fixtures';

// Each test leaves a page of its own color, so a screenshot tells which page it shows, and when it was taken.
const paint = (page: Page, color: string) => page.setContent(`<body style="margin:0;background:${color}"></body>`);

test('passes', async ({ page }) => {
  await paint(page, 'white');
  const screenshot = page.screenshot.bind(page);
  page.screenshot = (options) => {
    console.log('screenshot of a passing test');
    return screenshot(options);
  };
});

test('fails with two pages open', async ({ page, context }) => {
  await paint(page, 'red');
  await paint(await context.newPage(), 'orange');
  expect(1).toBe(2);
});

test('fails on a page of its own', async ({ browser }) => {
  await paint(await browser.newPage(), 'yellow');
  expect(1).toBe(2);
});

test('closes a page of its own, then fails', async ({ browser }) => {
  const page = await browser.newPage();
  await paint(page, 'green');
  await page.close();
  const context = await browser.newContext();
  await paint(await context.newPage(), 'blue');
  await context.close();
  expect(1).toBe(2);
});

test('is expected to fail, and passes', async ({ page }) => {
  test.fail();
  await paint(page, 'indigo');
});

test.describe('with an afterEach hook', () => {
  test.afterEach(async ({ page }) => paint(page, 'black'));

  test('fails before the hook cleans its page up', async ({ page }) => {
    await paint(page, 'violet');
    expect(1).toBe(2);
  });
});

test.describe('with an afterEach hook that fails', () => {
  test.afterEach(() => expect(1).toBe(2));

  test('ends well', async ({ page }) => {
    await paint(page, 'gray');
  });
});
