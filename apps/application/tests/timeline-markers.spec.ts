import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { PROJECT } from '#shared/test-project-names';
import { waitForHydration } from './utils';

const HOUR = 3_600_000;

/** Delete the test project an earlier attempt left, so a retried group starts with no runs and no markers. */
async function removeProject(request: APIRequestContext, name: string) {
  const { items } = await (await request.get('/api/projects')).json();
  const stale = items.find((project: { name: string }) => project.name === name);
  if (stale) expect((await request.delete(`/api/projects/${stale.id}`)).ok()).toBeTruthy();
}

/** Submit a one-test run started `hoursAgo` hours ago; returns the project id. */
async function submitRun(request: APIRequestContext, hoursAgo: number): Promise<number> {
  const response = await request.post('/api/test-runs/submit', {
    data: {
      projectName: PROJECT.MARKERS_PANEL,
      status: 'passed',
      startTime: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
      duration: 1000,
      totalTests: 1,
      passedTests: 1,
      failedTests: 0,
      skippedTests: 0,
      testCases: [{ title: 'marks', status: 'passed', duration: 10, location: 'tests/marks.spec.ts:1:1' }],
    },
  });
  expect(response.ok()).toBeTruthy();
  const { runId } = await response.json();
  return (await (await request.get(`/api/test-runs/${runId}`)).json()).projectId;
}

test.describe.serial('Timeline markers', () => {
  let projectId: number;

  test.beforeAll(async ({ request }) => {
    await removeProject(request, PROJECT.MARKERS_PANEL);
    await submitRun(request, 3);
    projectId = await submitRun(request, 0);
    const created = await request.post(`/api/projects/${projectId}/markers`, {
      data: {
        label: 'Moved CI to ARM runners',
        category: 'infra',
        occurredAt: new Date(Date.now() - 2 * HOUR).toISOString(),
        environment: 'staging',
        description: 'New runner pool, same images.',
      },
    });
    expect(created.ok()).toBeTruthy();
  });

  test('hovering a marker line on the run trend shows its details', async ({ page }) => {
    await page.goto(`/projects/${projectId}`);
    await waitForHydration(page);

    await page.locator('[data-shot="run-trend"]').getByTestId('chart-marker').first().hover();
    const tooltip = page.getByTestId('chart-marker-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Infrastructure');
    await expect(tooltip).toContainText('Moved CI to ARM runners');
    await expect(tooltip).toContainText('staging');
    await expect(tooltip).toContainText('New runner pool, same images.');
    await expect(tooltip).toContainText('Click to open it in the markers panel');
  });

  test('the markers panel adds, edits and deletes markers in place, without horizontal scroll', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(`/projects/${projectId}`);
    await waitForHydration(page);

    await page.getByRole('button', { name: /Markers \(1\)/ }).click();
    const panel = page.locator('[data-shot="markers-panel"]');
    await expect(panel.getByTestId('marker-list')).toContainText('Moved CI to ARM runners');
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

    // Add: an empty label is refused in the form itself.
    await panel.getByRole('button', { name: 'Add marker' }).click();
    const form = panel.getByTestId('marker-form');
    await form.getByRole('button', { name: 'Add marker' }).click();
    await expect(form).toContainText('Give the marker a label');
    await form.getByRole('textbox').first().fill('Bumped Playwright');
    // The error leaves as soon as the label is filled (and the cards below move up).
    await expect(form).not.toContainText('Give the marker a label');
    await form.getByText('Config change', { exact: true }).click();
    await expect(form.getByRole('radio', { name: 'Config change' })).toBeChecked();
    await form.getByRole('button', { name: 'Add marker' }).click();
    await expect(panel.getByTestId('marker-list')).toContainText('Bumped Playwright');

    // Edit.
    await panel.getByRole('button', { name: 'Edit Bumped Playwright' }).click();
    await form.getByRole('textbox').first().fill('Bumped Playwright to 1.60');
    await form.getByRole('button', { name: 'Save changes' }).click();
    await expect(panel.getByTestId('marker-list')).toContainText('Bumped Playwright to 1.60');

    // Delete from the edit form.
    await panel.getByRole('button', { name: 'Edit Bumped Playwright to 1.60' }).click();
    await form.getByRole('button', { name: 'Delete' }).click();
    await page.getByRole('dialog', { name: 'Delete marker' }).getByRole('button', { name: 'Delete' }).click();
    await expect(panel.getByTestId('marker-list')).not.toContainText('Bumped Playwright');
    await expect(panel.getByTestId('marker-list')).toContainText('Moved CI to ARM runners');
  });

  test('clicking a marker on the chart opens it in the panel form', async ({ page }) => {
    await page.goto(`/projects/${projectId}`);
    await waitForHydration(page);

    await page.locator('[data-shot="run-trend"]').getByTestId('chart-marker').first().click();
    await expect(page.getByRole('heading', { name: 'Edit marker' })).toBeVisible();
    await expect(page.getByTestId('marker-form').getByRole('textbox').first()).toHaveValue('Moved CI to ARM runners');
  });
});

test.describe.serial('Timeline markers drawn close together, and the automatic ones', () => {
  let projectId: number;

  /** Submit a one-test run started `hoursAgo` hours ago, on the given Playwright version; returns the project id. */
  async function submitVersionedRun(request: APIRequestContext, hoursAgo: number, playwrightVersion: string) {
    const response = await request.post('/api/test-runs/submit', {
      data: {
        projectName: PROJECT.MARKERS_GROUPED,
        status: 'passed',
        startTime: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
        duration: 1000,
        totalTests: 1,
        passedTests: 1,
        failedTests: 0,
        skippedTests: 0,
        playwrightVersion,
        testCases: [{ title: 'marks', status: 'passed', duration: 10, location: 'tests/marks.spec.ts:1:1' }],
      },
    });
    expect(response.ok()).toBeTruthy();
    const { runId } = await response.json();
    return (await (await request.get(`/api/test-runs/${runId}`)).json()).projectId as number;
  }

  test.beforeAll(async ({ request }) => {
    await removeProject(request, PROJECT.MARKERS_GROUPED);
    await submitVersionedRun(request, 5, '1.50.0');
    projectId = await submitVersionedRun(request, 1, '1.51.0');
    for (const [label, minutesAgo] of [
      ['Rotated the API keys', 180],
      ['Raised the database pool', 179],
    ] as const) {
      const created = await request.post(`/api/projects/${projectId}/markers`, {
        data: { label, category: 'config', occurredAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() },
      });
      expect(created.ok()).toBeTruthy();
    }
    // The run that changed the Playwright version adds its automatic marker once its side effects ran.
    await expect
      .poll(async () => {
        const { items } = await (await request.get(`/api/projects/${projectId}/markers`)).json();
        return items.filter((m: { source: string }) => m.source === 'auto').map((m: { label: string }) => m.label);
      })
      .toEqual(['Playwright 1.50.0 → 1.51.0']);
  });

  test('markers close together share one line, listed in its tooltip and opened together in the panel', async ({
    page,
  }) => {
    await page.goto(`/projects/${projectId}`);
    await waitForHydration(page);

    const runTrend = page.locator('[data-shot="run-trend"]').filter({ visible: true });
    const grouped = runTrend.locator('[data-testid="chart-marker"][data-marker-count="2"]');
    await expect(grouped).toHaveCount(1);
    await grouped.hover();
    const tooltip = page.getByTestId('chart-marker-tooltip');
    await expect(tooltip).toContainText('2 markers close together');
    await expect(tooltip.getByTestId('chart-marker-tooltip-item')).toHaveText([
      /Rotated the API keys/,
      /Raised the database pool/,
    ]);
    await expect(tooltip).toContainText('Click to open them in the markers panel');

    await grouped.click();
    const panel = page.locator('[data-shot="markers-panel"]');
    await expect(panel.locator('[data-highlighted]')).toHaveCount(2);
    await expect(panel.locator('[data-highlighted]')).toContainText([
      'Raised the database pool',
      'Rotated the API keys',
    ]);
  });

  test('the Auto markers switch hides the automatic markers and keeps the choice after a reload', async ({ page }) => {
    await page.goto(`/projects/${projectId}`);
    await waitForHydration(page);

    const runTrend = page.locator('[data-shot="run-trend"]').filter({ visible: true });
    const autoLine = runTrend.locator('[data-testid="chart-marker"][aria-label="Marker: Playwright 1.50.0 → 1.51.0"]');
    const toggle = runTrend.getByRole('switch', { name: 'Auto markers' });
    await expect(autoLine).toHaveCount(1);
    await expect(toggle).toBeChecked();

    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(autoLine).toHaveCount(0);
    await expect(runTrend.getByTestId('chart-marker')).toHaveCount(1);

    await page.reload();
    await waitForHydration(page);
    await expect(runTrend.getByRole('switch', { name: 'Auto markers' })).not.toBeChecked();
    await expect(autoLine).toHaveCount(0);

    // The markers panel still lists every marker, and narrows the list to one source on request.
    await runTrend.getByRole('button', { name: 'Markers (3)' }).click();
    const panel = page.locator('[data-shot="markers-panel"]');
    await expect(panel.getByTestId('marker-list').locator('li')).toHaveCount(3);
    await panel.getByRole('combobox', { name: 'Markers shown' }).click();
    await page.getByRole('option', { name: 'Automatic only' }).click();
    await expect(panel.getByTestId('marker-list').locator('li')).toHaveCount(1);
    await expect(panel.getByTestId('marker-list')).toContainText('Playwright 1.50.0 → 1.51.0');
  });
});
