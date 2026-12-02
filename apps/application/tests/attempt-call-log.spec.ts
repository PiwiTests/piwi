import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';
import { buildZip } from '../server/utils/trace-zip';

/**
 * A test whose click failed on its first attempt and passed on its retry, each attempt with its trace
 * (`tests/fixtures/attempt-call-log/`): the Attempts tab says what the click's call log said on each attempt, the
 * button not enabled after 5 retries, then ready on the first try.
 */
const traceZip = (name: string) =>
  buildZip([
    {
      name: 'trace.trace',
      data: readFileSync(fileURLToPath(new URL(`./fixtures/attempt-call-log/${name}.trace`, import.meta.url))),
    },
  ]);

test.describe('Attempts — the call log of the action that failed', () => {
  let retryPassId: number;

  test.beforeAll(async ({ request }) => {
    const startTime = Date.now();
    const attempts = [
      { retry: 0, status: 'failed', duration: 8400, startedAt: startTime },
      { retry: 1, status: 'passed', duration: 700, startedAt: startTime + 9000 },
    ];
    const pay = { title: 'pays with a saved card', location: 'tests/checkout.spec.ts:42:18' };
    const res = await request.post('/api/test-runs/upload', {
      multipart: {
        projectName: PROJECT.ATTEMPT_CALL_LOG,
        testRun: JSON.stringify({
          status: 'passed',
          startTime: new Date(startTime).toISOString(),
          duration: 10_000,
          totalTests: 1,
          passedTests: 1,
          failedTests: 0,
          skippedTests: 0,
        }),
        testCases: JSON.stringify([
          {
            ...pay,
            status: 'failed',
            duration: 8400,
            retries: 0,
            attempts: attempts.slice(0, 1),
            error:
              "TimeoutError: locator.click: Timeout 8000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Pay' })",
          },
          { ...pay, status: 'passed', duration: 700, retries: 1, attempts },
        ]),
        trace_0: { name: 'trace.zip', mimeType: 'application/zip', buffer: traceZip('failing') },
        trace_1: { name: 'trace.zip', mimeType: 'application/zip', buffer: traceZip('passing') },
      },
    });
    expect(res.ok()).toBe(true);
    const { runId } = (await res.json()) as { runId: number };
    const run = await (await request.get(`/api/test-runs/${runId}`)).json();
    retryPassId = (run.testCases as Array<{ status: string; executionId: number }>).find(
      (c) => c.status === 'passed',
    )!.executionId;
  });

  test('the diff compares the failing click with the same click on the pass', async ({ request }) => {
    const diff = await (await request.get(`/api/test-run-cases/${retryPassId}/attempt-diff`)).json();
    expect(diff.applicable).toBe(true);
    const row = diff.differences.find((d: { kind: string }) => d.kind === 'call-log');
    expect(row.summary).toBe(
      `"Click getByRole('button', { name: 'Pay' })": not enabled after 5 retries on the failing attempt, ready on the first try on the pass`,
    );
    expect(row.detail).toContain('Resolved to <button disabled id="pay">Pay</button> on the failing attempt');
  });

  test('the Attempts tab shows it under the error', async ({ page }) => {
    await page.goto(`/test-run-cases/${retryPassId}`);
    await waitForHydration(page);
    await page.getByRole('tab', { name: /^Attempts/ }).click();
    await expect(page.getByText(/not enabled after 5 retries on the failing attempt/)).toBeVisible();
  });
});
