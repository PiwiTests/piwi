import { test, expect } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * A test whose first attempt failed an assertion and whose retry passed, the error as Playwright prints it, ANSI
 * colors included: the Attempts tab renders those colors and never shows their escape codes.
 */
const ESC = '\u001B';
const ANSI_ERROR = [
  `Error: ${ESC}[2mexpect(${ESC}[22m${ESC}[31mlocator${ESC}[39m${ESC}[2m).${ESC}[22mtoHaveCount${ESC}[2m(${ESC}[22m${ESC}[32mexpected${ESC}[39m${ESC}[2m)${ESC}[22m failed`,
  '',
  "Locator:  getByRole('row').filter({ hasText: 'La Rochelle' })",
  `Expected: ${ESC}[32m1${ESC}[39m`,
  `Received: ${ESC}[31m0${ESC}[39m`,
  'Timeout:  20000ms',
].join('\n');

test.describe('Attempts — an error with ANSI colors', () => {
  let retryPassId: number;

  test.beforeAll(async ({ request }) => {
    const startTime = Date.now();
    const attempts = [
      { retry: 0, status: 'failed', duration: 20_400, startedAt: startTime },
      { retry: 1, status: 'passed', duration: 900, startedAt: startTime + 21_000 },
    ];
    const lists = { title: 'lists the town', location: 'tests/towns.spec.ts:12:3' };
    const res = await request.post('/api/test-runs/upload', {
      multipart: {
        projectName: PROJECT.ATTEMPT_DIFF_ANSI,
        testRun: JSON.stringify({
          status: 'passed',
          startTime: new Date(startTime).toISOString(),
          duration: 22_000,
          totalTests: 1,
          passedTests: 1,
          failedTests: 0,
          skippedTests: 0,
        }),
        testCases: JSON.stringify([
          {
            ...lists,
            status: 'failed',
            duration: 20_400,
            retries: 0,
            attempts: attempts.slice(0, 1),
            error: ANSI_ERROR,
          },
          { ...lists, status: 'passed', duration: 900, retries: 1, attempts },
        ]),
      },
    });
    expect(res.ok()).toBe(true);
    const { runId } = (await res.json()) as { runId: number };
    const run = await (await request.get(`/api/test-runs/${runId}`)).json();
    retryPassId = (run.testCases as Array<{ status: string; executionId: number }>).find(
      (c) => c.status === 'passed',
    )!.executionId;
  });

  test('the error row renders the colors, not the escape codes', async ({ page }) => {
    await page.goto(`/test-run-cases/${retryPassId}`);
    await waitForHydration(page);
    await page.getByRole('tab', { name: /^Attempts/ }).click();

    const row = page.locator('[data-shot="attempts-diff"] li').filter({ hasText: 'Timeout:  20000ms' });
    await expect(row).toContainText('Expected: 1');
    await expect(row).not.toContainText('[39m');
    await expect(row.locator('span[style*="color"]').filter({ hasText: /^0$/ })).toBeVisible();
  });
});
