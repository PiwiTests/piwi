import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb } from './temp-db';

/**
 * What a run's feedback posts and records: the comment is recorded as soon as the host answers with its id, before the
 * run's commit statuses are sent, so another run that ends meanwhile edits it, with a token that cannot name its own
 * account too; the comment stays the one of the run that started last; and a pending status never outlives its run,
 * whatever fails.
 */
delete process.env.PIWI_DATABASE_URL;
vi.stubEnv('PIWI_SITE_URL', 'https://piwi.example.com');

const REPO = 'https://github.com/acme/shop';
const provider = {
  provider: 'github',
  findPullRequestForBranch: vi.fn(async (branch: string) => ({
    number: Number(branch.replace(/\D/g, '')),
    url: REPO,
    baseBranch: 'main',
  })),
  postPullRequestComment: vi.fn(async (..._args: unknown[]): Promise<{ id: string } | null> => ({ id: '9' })),
  postCommitStatus: vi.fn(async (_sha: string, _status: { state: string; context: string }) => true),
};
vi.mock('../../server/utils/scm/index', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFeedbackProvider: async () => provider,
}));

const { postRunPrFeedback } = await import('../../server/utils/scm/pr-feedback');
const { readPrFeedbackPost, recordedCommentIds } = await import('../../server/utils/scm/pr-feedback-posts');
const { pendingStatuses } = await import('../../server/utils/scm/pending-status');

let opened: Awaited<ReturnType<typeof openTempDb>>;

/** A finished run on the pull request `pr`, started `minute` minutes into the day. */
async function insertRun(id: number, pr: number, minute: number, status = 'passed') {
  const commit = id.toString(16).padStart(40, '0');
  await opened.db.insert(schema.testRuns).values({
    id,
    projectId: 1,
    status,
    branch: `feat-${pr}`,
    commit,
    startTime: new Date(Date.UTC(2026, 0, 1, 0, minute)),
    totalTests: 1,
    metadata: { scm: { commit, branch: `feat-${pr}`, remoteUrl: REPO } },
  });
}

const feedback = (runId: number) => postRunPrFeedback(opened.db as never, runId);
/** The runs whose comment was written, in order. */
const commented = () =>
  provider.postPullRequestComment.mock.calls.map((call) => Number(/test-runs\/(\d+)/.exec(String(call[2]))?.[1]));

beforeAll(async () => {
  opened = await openTempDb();
  await opened.db.insert(schema.projects).values({ id: 1, name: 'shop', repositoryUrl: REPO });
  await opened.db
    .insert(schema.appSettings)
    .values({ key: 'pr_feedback', value: { enabled: true, commentWhen: 'always' } });
});

beforeEach(() => vi.clearAllMocks());

afterAll(async () => {
  vi.unstubAllEnvs();
  await opened.close();
});

test('the comment is on record when the commit status is sent', async () => {
  await insertRun(1, 12, 0);
  const seen: string[][] = [];
  provider.postCommitStatus.mockImplementationOnce(async () => {
    seen.push(await recordedCommentIds(opened.db as never, { repositoryUrl: REPO, prNumber: 12 }));
    return true;
  });
  expect(await feedback(1)).toMatchObject({ comment: true, status: true });
  expect(seen).toEqual([['9']]);
});

describe('two runs on one pull request', () => {
  test('one that started first and ends last leaves the comment, and sets its own commit’s status', async () => {
    await insertRun(20, 13, 0);
    await insertRun(21, 13, 5);
    expect(await feedback(21)).toMatchObject({ comment: true, status: true });
    expect(await feedback(20)).toMatchObject({ comment: false, status: true });
    expect(commented()).toEqual([21]);
    expect((await readPrFeedbackPost(opened.db as never, 20))?.commentId).toBeNull();
  });

  test('one sent once it ended, so numbered after a run that started later, leaves the comment too', async () => {
    await insertRun(30, 14, 5);
    await insertRun(31, 14, 0);
    await feedback(30);
    await feedback(31);
    expect(commented()).toEqual([30]);
  });

  test('the later one edits what the earlier one posted, when both end at once', async () => {
    await insertRun(40, 15, 0);
    await insertRun(41, 15, 5);
    await Promise.all([feedback(40), feedback(41)]);
    expect(commented().at(-1)).toBe(41);
    const recorded = provider.postPullRequestComment.mock.calls.map(
      (call) => (call[3] as { recorded: string[] }).recorded,
    );
    // Whichever goes first posts alone: the second one, when it posts, knows the comment.
    expect(recorded).toEqual(recorded.length === 1 ? [[]] : [[], ['9']]);
  });
});

describe('a pending status', () => {
  const pending = (runId: number, context = 'piwi/tests') => ({
    provider: provider as never,
    commit: 'c'.repeat(40),
    branch: null,
    context,
    checkName: null,
    checkRunId: null,
    runId,
    runUrl: `https://piwi.example.com/test-runs/${runId}`,
  });

  test('is closed when the feedback fails before the final status', async () => {
    await insertRun(50, 16, 0, 'failed');
    vi.spyOn(pendingStatuses, 'stop').mockResolvedValueOnce(pending(50));
    provider.postPullRequestComment.mockRejectedValueOnce(new Error('boom'));
    await expect(feedback(50)).rejects.toThrow('boom');
    expect(provider.postCommitStatus.mock.calls.map(([, status]) => [status.state, status.context])).toEqual([
      ['error', 'piwi/tests'],
    ]);
  });

  test('is left to the final status that replaced it', async () => {
    await insertRun(51, 17, 0);
    vi.spyOn(pendingStatuses, 'stop').mockResolvedValueOnce(pending(51));
    await feedback(51);
    expect(provider.postCommitStatus.mock.calls.map(([, status]) => status.state)).toEqual(['success']);
  });
});
