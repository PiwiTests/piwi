import { expect, test } from 'vitest';
import { normalizeGitUrl } from '../../server/utils/scm/git-url';
import {
  hasLaterPostOnCommit,
  hasNewerPostOnPullRequest,
  readPrFeedbackPost,
  recordedCommentIds,
  recordPrFeedbackPost,
} from '../../server/utils/scm/pr-feedback-posts';
import type { DbClient } from '../../server/database';

/**
 * The cases of `hasNewerPostOnPullRequest` and `hasLaterPostOnCommit`, run on each dialect. `insertRuns` creates a
 * project and the given runs, on one commit when it is named, and returns the project id.
 */
export function newerPostCases(
  setup: () => { db: DbClient; insertRuns: (ids: number[], commit?: string) => Promise<number> },
) {
  async function post(projectId: number, runId: number, repositoryUrl: string, prNumber: number) {
    await recordPrFeedbackPost(setup().db, { projectId, runId, repositoryUrl, prNumber, outcome: 'success' });
  }
  async function hasNewer(runId: number) {
    const stored = await readPrFeedbackPost(setup().db, runId);
    return hasNewerPostOnPullRequest(setup().db, stored!);
  }

  test('a later post stored with another case names the same pull request', async () => {
    const projectId = await setup().insertRuns([101, 102]);
    await post(projectId, 101, normalizeGitUrl('git@github.com:Acme/Shop.git')!, 5);
    await post(projectId, 102, 'https://github.com/acme/shop', 5);
    expect(await hasNewer(101)).toBe(true);
    expect(await hasNewer(102)).toBe(false);
  });

  test('a later post stored with the host, not its SSH alias, names the same pull request', async () => {
    const projectId = await setup().insertRuns([201, 202]);
    await post(projectId, 201, 'https://ssh.github.com/acme/shop', 6);
    await post(projectId, 202, 'https://github.com/acme/shop', 6);
    expect(await hasNewer(201)).toBe(true);
  });

  test('a later post on the same number of another repository does not', async () => {
    const projectId = await setup().insertRuns([301, 302]);
    await post(projectId, 301, 'https://github.com/acme/shop', 7);
    await post(projectId, 302, 'https://github.com/acme/billing', 7);
    expect(await hasNewer(301)).toBe(false);
  });

  test('an earlier post does not, nor a later one on another pull request', async () => {
    const projectId = await setup().insertRuns([401, 402, 403]);
    await post(projectId, 401, 'https://github.com/acme/shop', 8);
    await post(projectId, 402, 'https://github.com/acme/shop', 8);
    await post(projectId, 403, 'https://github.com/acme/shop', 9);
    expect(await hasNewer(402)).toBe(false);
  });

  test('a gate’s status posted for a later run says nothing of the comment', async () => {
    const projectId = await setup().insertRuns([451, 452]);
    const repositoryUrl = 'https://github.com/acme/shop';
    await post(projectId, 451, repositoryUrl, 10);
    await recordPrFeedbackPost(setup().db, {
      projectId,
      runId: 452,
      repositoryUrl,
      prNumber: 10,
      statuses: ['piwi/tests/gate'],
    });
    expect(await hasNewer(451)).toBe(false);
    await recordPrFeedbackPost(setup().db, { projectId, runId: 452, repositoryUrl, commentId: '61' });
    expect(await hasNewer(451)).toBe(true);
  });

  test('a post that names no pull request has none later', async () => {
    const projectId = await setup().insertRuns([501, 502]);
    await recordPrFeedbackPost(setup().db, { projectId, runId: 501, repositoryUrl: 'https://github.com/acme/shop' });
    await post(projectId, 502, 'https://github.com/acme/shop', 11);
    expect(await hasNewer(501)).toBe(false);
  });

  test('on one commit, the run that posted first after another has the last word, on a pull request or none', async () => {
    const projectId = await setup().insertRuns([551, 552, 553, 554], 'a'.repeat(40));
    const repositoryUrl = 'https://github.com/acme/shop';
    const isLater = async (runId: number) =>
      hasLaterPostOnCommit(setup().db, (await readPrFeedbackPost(setup().db, runId))!);
    await post(projectId, 552, repositoryUrl, 14);
    await post(projectId, 551, 'git@github.com:Acme/Shop.git', 14);
    expect([await isLater(552), await isLater(551)]).toEqual([true, false]);
    for (const runId of [554, 553])
      await recordPrFeedbackPost(setup().db, { projectId, runId, repositoryUrl, outcome: 'success' });
    expect([await isLater(554), await isLater(553)]).toEqual([true, false]);
    await recordPrFeedbackPost(setup().db, { projectId, runId: 554, repositoryUrl, outcome: 'failure' });
    expect(await isLater(553)).toBe(false);
  });

  test('the comments recorded on a pull request are listed for its repository alone', async () => {
    const projectId = await setup().insertRuns([601, 602, 603, 604, 605]);
    const record = (runId: number, repositoryUrl: string, prNumber: number, commentId?: string) =>
      recordPrFeedbackPost(setup().db, { projectId, runId, repositoryUrl, prNumber, commentId });
    await record(601, 'https://github.com/acme/shop', 12, '71');
    await record(602, normalizeGitUrl('git@github.com:Acme/Shop.git')!, 12, '71');
    await record(603, 'https://github.com/acme/shop', 12);
    await record(604, 'https://github.com/acme/billing', 12, '72');
    await record(605, 'https://github.com/acme/shop', 13, '73');
    const ids = await recordedCommentIds(setup().db, { repositoryUrl: 'https://github.com/acme/shop', prNumber: 12 });
    expect(new Set(ids)).toEqual(new Set(['71']));
  });

  test('two posts racing for a run’s first record keep what either names', async () => {
    const projectId = await setup().insertRuns([901]);
    const repositoryUrl = 'https://github.com/acme/shop';
    await Promise.all([
      recordPrFeedbackPost(setup().db, {
        projectId,
        runId: 901,
        repositoryUrl,
        prNumber: 9,
        commentId: '55',
        suite: 'unit',
        outcome: 'failure',
        checkRunId: '777',
      }),
      recordPrFeedbackPost(setup().db, { projectId, runId: 901, repositoryUrl, statuses: ['piwi/tests/gate'] }),
    ]);
    expect(await readPrFeedbackPost(setup().db, 901)).toMatchObject({
      prNumber: 9,
      commentId: '55',
      suite: 'unit',
      outcome: 'failure',
      checkRunId: '777',
    });
  });
}
