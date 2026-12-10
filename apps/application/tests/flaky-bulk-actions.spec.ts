import type { APIRequestContext } from '@playwright/test';
import { test, expect } from './fixtures';
import { waitForHydration, retryPost } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * The Failures tab's Flaky and Quarantine lists filter by the test search and act on several tests at once: select the
 * shown flaky tests and quarantine them, then search the quarantine list and release the selected ones.
 */
test.describe('Flaky and quarantine bulk actions', () => {
  test.describe.configure({ mode: 'serial' });

  const TESTS = [
    { title: 'adds an item', location: 'tests/cart.spec.ts:4:3' },
    { title: 'removes an item', location: 'tests/cart.spec.ts:12:3' },
    { title: 'pays by card', location: 'tests/checkout.spec.ts:6:3' },
  ];
  let projectId: number;

  /** A run where every test fails once and passes on retry. */
  async function submitFlakyRun(request: APIRequestContext, start: number) {
    const testCases = TESTS.flatMap((t) => [
      { ...t, status: 'failed', duration: 3_000, retries: 0, error: 'Error: Timed out' },
      { ...t, status: 'passed', duration: 2_000, retries: 1 },
    ]);
    const res = await retryPost(request, '/api/test-runs/submit', {
      data: {
        projectName: PROJECT.FLAKY_BULK,
        status: 'passed',
        startTime: new Date(start).toISOString(),
        duration: 10_000,
        totalTests: TESTS.length,
        passedTests: TESTS.length,
        failedTests: 0,
        skippedTests: 0,
        testCases,
      },
    });
    expect(res.ok()).toBeTruthy();
    return (await res.json()) as { projectId: number };
  }

  async function quarantinedTitles(request: APIRequestContext): Promise<string[]> {
    const res = await request.get(`/api/projects/${projectId}/quarantine?candidates=false`);
    const body = (await res.json()) as { entries: Array<{ title: string }> };
    return body.entries.map((e) => e.title).sort();
  }

  test.beforeAll(async ({ request }) => {
    const base = Date.now() - 6 * 3_600_000;
    for (let i = 0; i < 4; i++) projectId = (await submitFlakyRun(request, base + i * 3_600_000)).projectId;
    for (const entry of (await (await request.get(`/api/projects/${projectId}/quarantine?candidates=false`)).json())
      .entries as Array<{ testCaseId: number }>) {
      await request.delete(`/api/projects/${projectId}/quarantine/${entry.testCaseId}`);
    }
  });

  test('the flaky list searches, selects what it shows and quarantines it', async ({ page, request }) => {
    await page.goto(`/projects/${projectId}?tab=flaky-tests`);
    await waitForHydration(page);
    const list = page.locator('[data-shot="flaky-table"]');
    await expect(list.getByText('pays by card')).toBeVisible();

    await list.getByLabel('Search flaky tests').fill('file:cart.spec');
    await expect(list.getByText('2 / 3 flaky tests')).toBeVisible();
    await expect(list.getByText('pays by card')).toHaveCount(0);

    await list.getByLabel('Select all flaky tests').check();
    await expect(page.getByTestId('bulk-action-bar')).toContainText('2 selected');
    await page.getByTestId('flaky-bulk-quarantine').click();
    await expect(list.getByTestId('flaky-quarantined')).toHaveCount(2);
    await expect(page.getByTestId('bulk-action-bar')).toHaveCount(0);
    expect(await quarantinedTitles(request)).toEqual(['adds an item', 'removes an item']);

    await list.getByLabel('Search flaky tests').fill('');
    await list.getByLabel('Select all flaky tests').check();
    await expect(page.getByTestId('bulk-action-bar')).toContainText('1 selected');
  });

  test('the quarantine list searches and releases the selected tests', async ({ page, request }) => {
    await page.goto(`/projects/${projectId}?tab=quarantine`);
    await waitForHydration(page);
    const list = page.locator('[data-shot="quarantine-table"]');
    await expect(list.getByText('2 quarantined')).toBeVisible();

    await list.getByLabel('Search quarantined tests').fill('removes');
    await expect(list.getByText('1 / 2 quarantined')).toBeVisible();
    await list.getByLabel('Select all quarantined tests').check();
    await page.getByTestId('quarantine-bulk-release').click();
    await expect(list.getByText('No quarantined test matches the filters.')).toBeVisible();
    expect(await quarantinedTitles(request)).toEqual(['adds an item']);
  });
});
