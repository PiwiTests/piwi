import { test, expect, type APIRequestContext, type Page } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * The runs list of a project's Runs tab builds its heavy parts on first use: a
 * row's menu on its first click, a row's tooltips on the pointer's first
 * entry, and the card list that replaces the table below `md` only where it
 * shows. Each still works as it did when built with the page. From `lg` up the
 * list fills the height the page leaves and scrolls on its own, its column
 * headers in view. The table opens its card: the selection's actions show
 * while a run is ticked, and the pages sit under the list.
 */

async function submitRun(request: APIRequestContext, minutesAgo: number) {
  const response = await request.post('/api/test-runs/submit', {
    data: {
      projectName: PROJECT.RUNS_LIST,
      // Every column filled as a real run fills it, so the width checks measure real rows.
      label: 'nightly regression suite',
      environment: 'production-eu-west',
      metadata: {
        scm: { branch: 'feature/checkout-payment-retries', commit: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432' },
      },
      status: 'failed',
      startTime: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      duration: 2000,
      totalTests: 2,
      passedTests: 1,
      failedTests: 1,
      skippedTests: 0,
      testCases: [
        {
          title: 'lists the runs',
          status: 'passed',
          duration: 100,
          location: 'tests/runs.spec.ts:1:1',
          browser: { name: 'chromium', projectName: 'chromium' },
        },
        {
          title: 'pages the runs',
          status: 'failed',
          duration: 100,
          location: 'tests/runs.spec.ts:9:1',
          browser: { name: 'firefox', projectName: 'firefox' },
        },
      ],
    },
  });
  expect(response.ok(), `submit failed: ${response.status()} ${await response.text()}`).toBeTruthy();
  return (await response.json()) as { runId: number; projectId: number };
}

async function openRuns(page: Page, projectId: number) {
  await page.goto(`/projects/${projectId}?tab=runs`);
  await waitForHydration(page);
}

test.describe('Runs list', () => {
  let projectId: number;
  let runId: number;

  test.beforeAll(async ({ request }) => {
    // Older runs first, so the list holds a full page of 25 and the newest run is the last one sent.
    for (let minutesAgo = 300; minutesAgo > 20; minutesAgo -= 10) await submitRun(request, minutesAgo);
    await submitRun(request, 20);
    ({ projectId, runId } = await submitRun(request, 10));
  });

  test('a run’s menu opens on its first click, closes and opens again', async ({ page }) => {
    await openRuns(page, projectId);
    const trigger = page.getByRole('button', { name: `Run #${runId} actions` });

    await trigger.click();
    await expect(page.getByRole('menuitem', { name: 'Keep forever…' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem')).toHaveCount(0);
    await trigger.click();
    await expect(page.getByRole('menuitem', { name: 'Delete run' })).toBeVisible();
  });

  test('a run’s results bar shows its breakdown once the pointer rests on it', async ({ page }) => {
    await openRuns(page, projectId);
    const bar = page.getByRole('progressbar', { name: 'Test results: 1 passed, 1 failed' }).first();
    await bar.hover();
    // The tooltip is built on the pointer's entry and opens as it moves on.
    const box = (await bar.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2 + 2, box.y + box.height / 2);
    const breakdown = page.getByText('2 tests total', { exact: true });
    await expect(breakdown).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(breakdown).toHaveCount(0);
  });

  test('at phone width the runs are cards that select and open their menu', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await openRuns(page, projectId);

    await page.getByRole('checkbox', { name: `Select run #${runId}` }).check();
    await expect(page.getByText('1 run selected')).toBeVisible();
    await page.getByRole('button', { name: `Run #${runId} actions` }).click();
    await expect(page.getByRole('menuitem', { name: 'Keep forever…' })).toBeVisible();
    await page.keyboard.press('Escape');

    const { scrollWidth, clientWidth } = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  });

  test('from lg up the list scrolls, not the page, and its headers stay in view', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await openRuns(page, projectId);
    const table = page.getByTestId('runs-list');
    await expect(table.locator('tbody tr')).toHaveCount(25);
    // The header's Run trend draws once measured: the layout is final then.
    await expect(page.locator('[data-shot="run-trend"]:visible svg')).toBeVisible();

    const body = page.locator('#dashboard-panel-project-detail [data-slot="body"] > div').first();
    const fits = await body.evaluate((el) => el.scrollHeight <= el.clientHeight + 1);
    expect(fits, 'the page itself does not scroll on the Runs tab').toBe(true);

    const visibleRows = () =>
      table.evaluate((root) => {
        const bottom = root.getBoundingClientRect().bottom;
        return [...root.querySelectorAll('tbody tr')].filter((row) => row.getBoundingClientRect().bottom <= bottom)
          .length;
      });
    expect(await visibleRows()).toBeGreaterThanOrEqual(6);

    await table.evaluate((root) => root.scrollTo({ top: root.scrollHeight }));
    await expect.poll(() => table.evaluate((root) => root.scrollTop)).toBeGreaterThan(0);
    const headerTop = await table.locator('thead').evaluate((head) => head.getBoundingClientRect().top);
    const rootTop = await table.evaluate((root) => root.getBoundingClientRect().top);
    expect(Math.abs(headerTop - rootTop)).toBeLessThanOrEqual(1);
  });

  test('at 1280×720 the table fits its card with no horizontal scroll', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openRuns(page, projectId);
    const table = page.getByTestId('runs-list');
    await expect(table.locator('tbody tr').first()).toBeVisible();
    const { scrollWidth, clientWidth } = await table.evaluate((root) => ({
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
    }));
    expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  });

  test('between lg and xl the Run trend sits in the tab and the list still shows its rows', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await openRuns(page, projectId);
    const table = page.getByTestId('runs-list');
    await expect(page.locator('[data-shot="run-trend"]:visible svg')).toBeVisible();
    await expect(table.locator('tbody tr').first()).toBeVisible();
    const visibleRows = await table.evaluate((root) => {
      const bottom = root.getBoundingClientRect().bottom;
      return [...root.querySelectorAll('tbody tr')].filter((row) => row.getBoundingClientRect().bottom <= bottom)
        .length;
    });
    expect(visibleRows).toBeGreaterThanOrEqual(2);
  });

  test('the table opens the card, the selection shows only while a run is ticked, the pages sit below', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await openRuns(page, projectId);
    const card = page.locator('[data-shot="runs-table"]');
    const table = page.getByTestId('runs-list');
    await expect(table.locator('tbody tr')).toHaveCount(25);

    // The tab counts the rows and the filters hold Kept runs only, so no line sits above the table.
    await expect(page.getByTestId('runs-selection')).toHaveCount(0);
    const cardTop = await card.evaluate((el) => el.getBoundingClientRect().top);
    const headTop = await table.locator('thead').evaluate((head) => head.getBoundingClientRect().top);
    expect(headTop - cardTop).toBeLessThanOrEqual(1);

    const pages = page.getByTestId('runs-pagination');
    await expect(pages).toContainText('Runs 1–25 of');
    const tableBottom = await table.evaluate((root) => root.getBoundingClientRect().bottom);
    const pagesTop = await pages.evaluate((nav) => nav.getBoundingClientRect().top);
    expect(pagesTop).toBeGreaterThanOrEqual(tableBottom - 1);

    await page.getByRole('checkbox', { name: `Select run #${runId}` }).check();
    await expect(page.getByTestId('runs-selection')).toContainText('1 run selected');
    await page.getByTestId('runs-selection').getByRole('button', { name: 'Clear' }).click();
    await expect(page.getByTestId('runs-selection')).toHaveCount(0);

    await pages.getByRole('button', { name: 'Next page' }).click();
    await expect(pages).toContainText('Runs 26–');
  });

  test('below lg, the next page opens at the top of the list, not at its pages', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    await openRuns(page, projectId);
    const pages = page.getByTestId('runs-pagination');
    await pages.scrollIntoViewIfNeeded();
    await pages.getByRole('button', { name: 'Next page' }).click();
    await expect(pages).toContainText('Runs 26–');
    await expect(page.getByTestId('runs-list').locator('tbody tr').first()).toBeInViewport();
  });
});
