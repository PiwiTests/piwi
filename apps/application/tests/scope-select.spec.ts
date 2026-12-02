import { test, expect, type APIRequestContext } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * A project's branch filter is one select: its list opens with what nothing
 * picked reads (the default branch, or every branch), then the branches.
 * Picking a branch replaces the policy, unticking the last one returns to the
 * default, and choosing a policy option clears the branches picked.
 */

async function submitRun(request: APIRequestContext, branch: string, minutesAgo: number) {
  const response = await request.post('/api/test-runs/submit', {
    data: {
      projectName: PROJECT.SCOPE_SELECT,
      metadata: { scm: { branch, commit: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' } },
      status: 'passed',
      startTime: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      duration: 1000,
      totalTests: 1,
      passedTests: 1,
      failedTests: 0,
      skippedTests: 0,
      testCases: [{ title: 'reads its scope', status: 'passed', duration: 100, location: 'tests/scope.spec.ts:1:1' }],
    },
  });
  expect(response.ok(), `submit failed: ${response.status()} ${await response.text()}`).toBeTruthy();
  return (await response.json()) as { projectId: number };
}

test.describe('Branch select', () => {
  let projectId: number;

  test.beforeAll(async ({ request }) => {
    // The newest run is on main, which makes it the default branch.
    await submitRun(request, 'feature/scope', 20);
    ({ projectId } = await submitRun(request, 'main', 10));
  });

  test('offers the branch policy at the top of its list, and a pick replaces it', async ({ page }) => {
    await page.goto(`/projects/${projectId}?tab=runs`);
    await waitForHydration(page);
    const filters = page.getByTestId('project-filters');
    const select = filters.getByTestId('branch-policy');
    // The folded block's one line names what the filters read, at any width.
    const summary = page.getByTestId('project-filters-summary');

    await expect(select).toHaveText(/Default branch \(main\)/);
    await expect(summary).toContainText('default branch (main)');

    await select.click();
    await expect(page.getByRole('option', { name: 'Default branch (main)' })).toBeVisible();
    await page.getByRole('option', { name: 'feature/scope' }).click();
    await page.keyboard.press('Escape');
    await expect(select).toHaveText(/feature\/scope/);
    await expect(summary).toContainText('feature/scope');

    await select.click();
    await page.getByRole('option', { name: 'All branches' }).click();
    await page.keyboard.press('Escape');
    await expect(select).toHaveText(/All branches/);
    await expect(summary).toContainText('all branches');

    // Unticking the policy in force keeps it: nothing picked always reads one.
    await select.click();
    await page.getByRole('option', { name: 'All branches' }).click();
    await page.keyboard.press('Escape');
    await expect(select).toHaveText(/All branches/);

    // A branch picked over All branches, then unticked, reads the default branch.
    await select.click();
    await page.getByRole('option', { name: 'feature/scope' }).click();
    await page.getByRole('option', { name: 'feature/scope' }).click();
    await page.keyboard.press('Escape');
    await expect(select).toHaveText(/Default branch \(main\)/);
    await expect(page.getByRole('button', { name: 'Branches: Default branch (main)' })).toBeVisible();
    await select.click();
    await page.getByRole('option', { name: 'All branches' }).click();
    await page.keyboard.press('Escape');

    await filters.getByRole('button', { name: 'Reset' }).click();
    await expect(select).toHaveText(/Default branch \(main\)/);
  });
});
