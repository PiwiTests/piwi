import { test, expect, type APIRequestContext } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * The line under a run's title names the code it tested: the branch, the pull
 * request and the branch it targets, the commit with its subject, and its
 * author, the pull request and the commit linked to the repository's host. A
 * run with no branch says so, with a hint, and a run with no source recorded
 * at all has no such line. The pill beside the project in the breadcrumb
 * compares a run with the newest run on its branch.
 */

const SHA = '3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e';

async function submitRun(
  request: APIRequestContext,
  minutesAgo: number,
  scm: Record<string, string> | null,
): Promise<number> {
  const response = await request.post('/api/test-runs/submit', {
    data: {
      projectName: PROJECT.RUN_SOURCE,
      ...(scm ? { metadata: { scm } } : {}),
      status: 'passed',
      startTime: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      duration: 1000,
      totalTests: 1,
      passedTests: 1,
      failedTests: 0,
      skippedTests: 0,
      testCases: [{ title: 'pays', status: 'passed', duration: 100, location: 'tests/pay.spec.ts:1:1' }],
    },
  });
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { runId: number }).runId;
}

const pullRequest = {
  branch: 'feature/pay-retry',
  baseBranch: 'main',
  prNumber: '42',
  commit: SHA,
  commitMessage: 'fix: retry the payment once\n\nThe gateway drops the first call after a deploy.',
  author: 'Ada Lovelace',
  remoteUrl: 'https://github.com/acme/shop.git',
};

test.describe('The code a run tested', () => {
  test.describe.configure({ mode: 'serial' });

  let earlier: number;
  let later: number;
  let noBranch: number;
  let noSource: number;

  test.beforeAll(async ({ request }) => {
    noSource = await submitRun(request, 40, null);
    earlier = await submitRun(request, 30, pullRequest);
    later = await submitRun(request, 20, { ...pullRequest, commit: SHA.replace('3f', '4a') });
    await submitRun(request, 10, { branch: 'main', commit: SHA.replace('3f', '5b') });
    noBranch = await submitRun(request, 5, { commit: SHA.replace('3f', '6c'), author: 'Ada Lovelace' });
  });

  test('names the branch, the pull request into its target and the linked commit', async ({ page }) => {
    await page.goto(`/test-runs/${earlier}`);
    await waitForHydration(page);
    const line = page.getByTestId('run-source');
    await expect(line.getByTestId('run-branch')).toHaveText('feature/pay-retry');
    await expect(line.getByRole('link', { name: 'PR #42' })).toHaveAttribute(
      'href',
      'https://github.com/acme/shop/pull/42',
    );
    await expect(line).toContainText('into main');
    await expect(line.getByRole('link', { name: SHA.slice(0, 7) })).toHaveAttribute(
      'href',
      `https://github.com/acme/shop/commit/${SHA}`,
    );
    await expect(line).toContainText('fix: retry the payment once');
    await expect(line).not.toContainText('The gateway drops');
    await expect(line).toContainText('by Ada Lovelace');
  });

  test('points an earlier run at the newer run on its branch, not on the project', async ({ page }) => {
    await page.goto(`/test-runs/${earlier}`);
    await waitForHydration(page);
    const newer = page.getByRole('link', { name: `Newer run on this branch → #${later}` });
    await expect(newer).toHaveAttribute('title', 'Compared with the runs on feature/pay-retry');

    await page.goto(`/test-runs/${later}`);
    await waitForHydration(page);
    await expect(page.getByText('Latest on this branch', { exact: true })).toBeVisible();
  });

  test('says when a run recorded no branch, and how to name one', async ({ page }) => {
    await page.goto(`/test-runs/${noBranch}`);
    await waitForHydration(page);
    const line = page.getByTestId('run-source');
    await expect(line.getByTestId('run-branch')).toHaveText('no branch');
    await line.getByRole('button', { name: 'Help: No branch recorded' }).click();
    await expect(page.getByText('Set PIWI_BRANCH where the tests run to name it', { exact: false })).toBeVisible();
    await expect(line).toContainText('by Ada Lovelace');
    // Off a branch, the pill reads the whole project: this run is its newest.
    await expect(page.getByText('Latest run', { exact: true })).toBeVisible();
  });

  test('leaves the line out for a run that recorded no source at all', async ({ page }) => {
    await page.goto(`/test-runs/${noSource}`);
    await waitForHydration(page);
    await expect(page.getByRole('button', { name: 'Details' })).toBeVisible();
    await expect(page.getByTestId('run-source')).toHaveCount(0);
  });
});
