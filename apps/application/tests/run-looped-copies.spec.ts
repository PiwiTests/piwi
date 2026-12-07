import { test, expect } from './fixtures';
import { PROJECT } from '#shared/test-project-names';
import { retryPost, waitForHydration } from './utils';

/**
 * A loop that declares a test in several describe blocks gives every copy the same title, file and line: the live run
 * page keeps one row per copy, told apart by their describe titles, as their results arrive.
 */

const LOCATION = 'tests/presets.spec.ts:12:5';
const TITLE = 'sorts the table';

test('the live run page keeps a row for each copy a loop declares on one line', async ({ page, request }) => {
  const start = await retryPost(request, '/api/test-runs/start', {
    data: { projectName: PROJECT.RUN_LOOPED_COPIES, startTime: new Date().toISOString() },
  });
  expect(start.ok()).toBeTruthy();
  const { runId, streamToken } = (await start.json()) as { runId: number; streamToken: string };
  const copy = (suite: string, workerIndex: number) => ({
    title: TITLE,
    location: LOCATION,
    suitePath: [suite],
    workerIndex,
    retries: 0,
  });
  const send = async (testCases: unknown[]) => {
    const events = await request.post(`/api/test-runs/${runId}/events`, { data: { streamToken, testCases } });
    expect(events.ok()).toBeTruthy();
  };

  try {
    await page.goto(`/test-runs/${runId}`);
    await waitForHydration(page);
    await send([
      { type: 'begin', ...copy('Report (A)', 0), startedAt: Date.now() },
      { type: 'begin', ...copy('Report (B)', 1), startedAt: Date.now() },
    ]);
    await send([
      { type: 'complete', ...copy('Report (A)', 0), status: 'failed', duration: 900, error: 'Error: Not sorted' },
      { type: 'complete', ...copy('Report (B)', 1), status: 'passed', duration: 800 },
    ]);
    // Read while the run goes on: the live events alone made these rows.
    await expect(page.getByText('2 tests', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-segment="failed"]')).toHaveAttribute('title', '1 failed');
    await expect(page.locator('[data-segment="passed"]')).toHaveAttribute('title', '1 passed');
  } finally {
    await request.post(`/api/test-runs/${runId}/finish`, {
      data: { streamToken, status: 'failed', totalTests: 2 },
    });
  }
});
