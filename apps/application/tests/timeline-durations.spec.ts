import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { waitForHydration, retryPost } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * The durations on the failure timeline: a step's and a request's duration read
 * the same way (a number in seconds or milliseconds, a share of the test, a bar),
 * and only one that stands out (at least 1 s, and a third of the test or twice
 * its usual time over the last passing runs) is colored. The window around the
 * failure cuts a request that runs on past it, and the axis marks the cut with
 * an arrow at the edge. The request the Most likely line cites is marked on the
 * timeline and its tab, and its citation opens that tab with the tab strip in
 * view and the request ringed. The tab strip is one Tab stop that the arrow
 * keys, Home and End move along.
 */
async function openNetwork(page: Page) {
  await page
    .getByRole('tablist', { name: 'Evidence sections' })
    .getByRole('tab', { name: /^Network/ })
    .click();
}

/** A request's line on the Network tab, found by its path. */
function networkRow(page: Page, path: string) {
  return page
    .locator('[data-shot="evidence-card"] button')
    .filter({ has: page.locator('code', { hasText: new RegExp(`^${path}$`) }) });
}

test.describe('Timeline durations', () => {
  test.describe.configure({ mode: 'serial' });

  let failedCaseId: number;

  const QUOTE_REQUEST = 'POST http://localhost:3000/api/quote';
  const PAGE_REQUEST = 'GET http://localhost:3000/checkout';

  test.beforeAll(async ({ request }) => {
    const startTime = Date.now();
    const res = await retryPost(request, '/api/test-runs/submit', {
      data: {
        projectName: PROJECT.TIMELINE_DURATIONS,
        status: 'failed',
        startTime: new Date(startTime).toISOString(),
        duration: 12000,
        totalTests: 1,
        passedTests: 0,
        failedTests: 1,
        skippedTests: 0,
        testCases: [
          {
            title: 'checkout waits for the quote',
            status: 'failed',
            duration: 6000,
            location: 'tests/checkout.spec.ts:20:3',
            error:
              "TimeoutError: locator.click: Timeout 3000ms exceeded.\n  - waiting for getByRole('button', { name: 'Pay' })",
            retries: 0,
            workerIndex: 0,
            startedAt: startTime,
            steps: [
              { title: "page.goto('/checkout')", duration: 800, category: 'navigation', startTime },
              {
                title: 'Fill "ada@example.com"',
                duration: 400,
                category: 'input',
                startTime: startTime + 900,
                params: { locator: "getByLabel('Email')", value: 'ada@example.com' },
              },
              {
                title: "getByRole('button', { name: 'Pay' }).click()",
                duration: 3000,
                category: 'action',
                failed: true,
                startTime: startTime + 1400,
              },
            ],
            // The quote request outlasts the test: it starts at 1 s and runs
            // 9 s, past the window around the failure (which ends 2 s after the
            // failing step, at 6.4 s).
            networkRequests: [
              {
                method: 'GET',
                url: 'http://localhost:3000/checkout',
                status: 200,
                duration: 180,
                startTime: startTime + 100,
                resourceType: 'document',
              },
              {
                method: 'POST',
                url: 'http://localhost:3000/api/quote',
                status: 200,
                duration: 9000,
                startTime: startTime + 1000,
                resourceType: 'fetch',
              },
            ],
          },
        ],
      },
    });

    const data = await res.json();
    const proj = await (await request.get(`/api/projects/${data.projectId}`)).json();
    const run = await (await request.get(`/api/test-runs/${proj.testRuns[0].id}`)).json();
    failedCaseId = run.testCases[0].executionId;
  });

  async function openTimeline(page: Page) {
    await page.goto(`/test-run-cases/${failedCaseId}`);
    await waitForHydration(page);
    await page
      .getByRole('tablist', { name: 'Evidence sections' })
      .getByRole('tab', { name: 'Timeline', exact: true })
      .click();
  }

  test('a request reads like a step, and only the durations that stand out are colored', async ({ page }) => {
    await openTimeline(page);
    const table = page.getByRole('table');
    const row = (text: string) => table.locator('tr', { hasText: text });

    // The 9 s request outlasts the 6 s test: it stands out, in seconds, never as raw milliseconds.
    const quote = row(QUOTE_REQUEST).locator('[data-standout]');
    await expect(quote).toHaveAttribute('data-standout', 'share');
    await expect(quote).toHaveAttribute('title', /longer than the whole test/);
    await expect(quote).toContainText('9s');
    await expect(quote).toContainText('>100%');
    await expect(row(QUOTE_REQUEST)).not.toContainText('9000');

    // The 3 s failing click takes half the test: it stands out too.
    await expect(row("getByRole('button', { name: 'Pay' }).click()").locator('[data-standout]')).toHaveAttribute(
      'data-standout',
      'share',
    );

    // A quick request and a quick step stay neutral.
    await expect(row(PAGE_REQUEST)).toContainText('180ms');
    await expect(row(PAGE_REQUEST).locator('[data-standout]')).toHaveCount(0);
    await expect(row("page.goto('/checkout')").locator('[data-standout]')).toHaveCount(0);
  });

  test('the Network tab colors the same requests the same way', async ({ page }) => {
    await page.goto(`/test-run-cases/${failedCaseId}`);
    await waitForHydration(page);
    await openNetwork(page);

    const quote = networkRow(page, '/api/quote').locator('[data-standout]');
    await expect(quote).toHaveAttribute('data-standout', 'share');
    await expect(quote).toHaveAttribute('title', /longer than the whole test/);
    await expect(quote).toContainText('9s');
    await expect(networkRow(page, '/checkout')).toContainText('180ms');
    await expect(networkRow(page, '/checkout').locator('[data-standout]')).toHaveCount(0);
  });

  test('a bar the window cuts ends in an arrow; the whole test cuts none', async ({ page }) => {
    await openTimeline(page);
    const arrows = page.locator('[data-shot="evidence-card"] svg [data-testid="timeline-cut-arrow"]');

    // Around the failure, the quote request runs on past the window's end.
    await expect(arrows).toHaveCount(1);

    await page.getByRole('group', { name: 'Timeline window' }).getByRole('button', { name: 'Whole test' }).click();
    await expect(arrows).toHaveCount(0);
  });

  test('the evidence tabs are one Tab stop that the arrow keys, Home and End move along', async ({ page }) => {
    await openTimeline(page);
    const card = page.locator('[data-shot="evidence-card"]');
    const tabs = card.getByRole('tablist', { name: 'Evidence sections' });
    const all = tabs.getByRole('tab');
    const first = all.first();
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.locator('[role="tab"][tabindex="0"]')).toHaveCount(1);

    await first.focus();
    await page.keyboard.press('ArrowRight');
    await expect(all.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(all.nth(1)).toBeFocused();
    await expect(all.nth(1)).toHaveAttribute('tabindex', '0');
    await expect(first).toHaveAttribute('tabindex', '-1');
    // The card's own panel, named by its tab: the Screen tab holds a tab strip of its own.
    const panel = card.locator(`[id="${await all.nth(1).getAttribute('aria-controls')}"]`);
    await expect(panel).toHaveAttribute('role', 'tabpanel');
    await expect(panel).toHaveAttribute('aria-labelledby', (await all.nth(1).getAttribute('id'))!);

    await page.keyboard.press('End');
    await expect(all.last()).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(first).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(all.last()).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('Home');
    await expect(first).toHaveAttribute('aria-selected', 'true');
  });

  test('the request the Most likely line cites is marked, and its citation opens it in view', async ({ page }) => {
    await openTimeline(page);
    const card = page.locator('[data-shot="evidence-card"]');
    const table = card.getByRole('table');
    const tabs = card.getByRole('tablist', { name: 'Evidence sections' });
    const networkTab = tabs.getByRole('tab', { name: /^Network/ });

    // The quote request in flight during the failed step is the line's one
    // citation: its row says so, and so does the tab that lists it.
    const quoteRow = table.locator('tr', { hasText: QUOTE_REQUEST });
    await expect(quoteRow).toHaveAttribute('data-cited', '');
    await expect(quoteRow).toContainText('Cited by Most likely');
    await expect(table.locator('tr', { hasText: PAGE_REQUEST })).not.toHaveAttribute('data-cited');
    await expect(networkTab).toHaveAttribute('data-cited', '');
    await expect(tabs.getByRole('tab', { name: 'Timeline', exact: true })).not.toHaveAttribute('data-cited');

    // The citation opens the Network tab, keeps the tab strip in view and rings the request.
    await page.locator('[data-shot="most-likely"]').getByRole('button', { name: 'Network', exact: true }).click();
    await expect(networkTab).toHaveAttribute('aria-selected', 'true');
    await expect(card.locator('[data-cited]', { hasText: '/api/quote' })).toBeVisible();
    await expect(tabs).toBeInViewport();
    await expect.poll(async () => (await tabs.boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(0);
    await expect(card.getByText('/api/quote', { exact: true })).toBeInViewport();
  });
});

/**
 * A step and a request much slower than in the test's last passing runs stand
 * out against their usual time, though neither takes a third of the test: the
 * timeline sends each one's usual duration, and the row says it.
 */
test.describe('Usual durations', () => {
  test.describe.configure({ mode: 'serial' });

  let failedCaseId: number;

  const TITLE = 'opens the monthly report';
  const LOAD_REPORT = "getByRole('button', { name: 'Load report' }).click()";
  const REPORT_REQUEST = 'GET http://localhost:3000/api/report/2';
  const PAGE_REQUEST = 'GET http://localhost:3000/reports';

  /** One run of the report test: its steps and requests at the given durations, placed from `startTime`. */
  function reportRun(
    startTime: number,
    opts: { status: 'passed' | 'failed'; duration: number; clickMs: number; reportId: number; reportMs: number },
  ) {
    const failed = opts.status === 'failed';
    return {
      projectName: PROJECT.TIMELINE_DURATIONS,
      status: opts.status,
      startTime: new Date(startTime).toISOString(),
      duration: opts.duration,
      totalTests: 1,
      passedTests: failed ? 0 : 1,
      failedTests: failed ? 1 : 0,
      skippedTests: 0,
      testCases: [
        {
          title: TITLE,
          status: opts.status,
          duration: opts.duration,
          location: 'tests/reports.spec.ts:8:3',
          retries: 0,
          workerIndex: 0,
          startedAt: startTime,
          ...(failed
            ? { error: 'Error: expect(received).toBe(expected)\n\nExpected: "12 rows"\nReceived: "0 rows"' }
            : {}),
          steps: [
            { title: "page.goto('/reports')", duration: 1200, category: 'navigation', startTime },
            {
              title: "page.waitForLoadState('networkidle')",
              duration: 2600,
              category: 'wait',
              startTime: startTime + 1300,
            },
            { title: LOAD_REPORT, duration: opts.clickMs, category: 'action', startTime: startTime + 4000 },
            {
              title: 'Expect "toBe"',
              duration: 3,
              category: 'assertion',
              startTime: startTime + 4000 + opts.clickMs + 100,
              ...(failed ? { failed: true } : {}),
            },
          ],
          networkRequests: [
            {
              method: 'GET',
              url: 'http://localhost:3000/reports',
              status: 200,
              duration: 180,
              startTime: startTime + 100,
              resourceType: 'document',
            },
            {
              method: 'GET',
              url: `http://localhost:3000/api/report/${opts.reportId}`,
              status: 200,
              duration: opts.reportMs,
              startTime: startTime + 4100,
              resourceType: 'fetch',
            },
          ],
        },
      ],
    };
  }

  test.beforeAll(async ({ request }) => {
    const hour = 60 * 60 * 1000;
    const now = Date.now();
    // Two passing runs: the click takes 600 ms, the report request 300 ms.
    for (const [i, ago] of [2 * hour, hour].entries()) {
      await retryPost(request, '/api/test-runs/submit', {
        data: reportRun(now - ago, { status: 'passed', duration: 5000, clickMs: 600, reportId: i + 1, reportMs: 300 }),
      });
    }
    // Then the failure: the click takes 2.5 s and the request 1.6 s of a 9 s test, under a third each.
    const res = await retryPost(request, '/api/test-runs/submit', {
      data: reportRun(now - 60_000, { status: 'failed', duration: 9000, clickMs: 2500, reportId: 2, reportMs: 1600 }),
    });
    const data = await res.json();
    const proj = await (await request.get(`/api/projects/${data.projectId}`)).json();
    const runs = proj.testRuns as Array<{ id: number; status: string }>;
    for (const run of runs.filter((r) => r.status === 'failed')) {
      const detail = await (await request.get(`/api/test-runs/${run.id}`)).json();
      const execution = detail.testCases.find((c: { title: string }) => c.title === TITLE);
      if (execution) failedCaseId = execution.executionId;
    }
    expect(failedCaseId).toBeTruthy();
  });

  test('the timeline sends the usual duration of each step and request', async ({ request }) => {
    const timeline = await (await request.get(`/api/test-run-cases/${failedCaseId}/timeline`)).json();
    const step = timeline.lanes.steps.find((item: { label: string }) => item.label === LOAD_REPORT);
    const report = timeline.lanes.network.find((item: { label: string }) => item.label === REPORT_REQUEST);
    expect(step?.usual).toBe(600);
    expect(report?.usual).toBe(300);
  });

  test('a step and a request much slower than usual stand out, and say their usual time', async ({ page }) => {
    await page.goto(`/test-run-cases/${failedCaseId}`);
    await waitForHydration(page);
    await page
      .getByRole('tablist', { name: 'Evidence sections' })
      .getByRole('tab', { name: 'Timeline', exact: true })
      .click();
    await page.getByRole('group', { name: 'Timeline window' }).getByRole('button', { name: 'Whole test' }).click();
    const table = page.getByRole('table');
    const row = (text: string) => table.locator('tr', { hasText: text });

    const click = row(LOAD_REPORT).locator('[data-standout]');
    await expect(click).toHaveAttribute('data-standout', 'usual');
    await expect(click).toContainText('usually 600ms');
    await expect(click).toHaveAttribute('title', /usually/);

    const report = row(REPORT_REQUEST).locator('[data-standout]');
    await expect(report).toHaveAttribute('data-standout', 'usual');
    await expect(report).toContainText('usually 300ms');

    // Steps and requests as quick as usual stay neutral.
    await expect(row("page.waitForLoadState('networkidle')").locator('[data-standout]')).toHaveCount(0);
    await expect(row(PAGE_REQUEST).locator('[data-standout]')).toHaveCount(0);
  });

  test('the Network tab colors the slow request against its usual time too', async ({ page }) => {
    await page.goto(`/test-run-cases/${failedCaseId}`);
    await waitForHydration(page);
    await openNetwork(page);

    const report = networkRow(page, '/api/report/2').locator('[data-standout]');
    await expect(report).toHaveAttribute('data-standout', 'usual');
    await expect(report).toContainText('1.6s');
    await expect(report).toContainText('usually 300ms');
    await expect(networkRow(page, '/reports').locator('[data-standout]')).toHaveCount(0);
  });
});
