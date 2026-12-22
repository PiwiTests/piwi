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

const { postRunPrFeedback, refreshCommitPrFeedback, refreshRunPrFeedback } =
  await import('../../server/utils/scm/pr-feedback');
const { readPrFeedbackPost, recordedCommentIds } = await import('../../server/utils/scm/pr-feedback-posts');
const { pendingStatuses } = await import('../../server/utils/scm/pending-status');

let opened: Awaited<ReturnType<typeof openTempDb>>;

/** A finished run on the pull request `pr`, started `minute` minutes into the day, on a commit of its own unless named. */
async function insertRun(id: number, pr: number, minute: number, status = 'passed', commitOf = id) {
  const commit = commitOf.toString(16).padStart(40, '0');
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

const setCommentWhen = (commentWhen: string) =>
  opened.db.update(schema.appSettings).set({ value: { enabled: true, commentWhen } });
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

beforeEach(async () => {
  vi.clearAllMocks();
  await setCommentWhen('always');
});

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

  test('the later one waits for the comment the earlier one is posting, and edits it', async () => {
    await insertRun(40, 15, 0);
    await insertRun(41, 15, 5);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    provider.postPullRequestComment.mockImplementationOnce(async () => {
      await answered;
      return { id: '9' };
    });
    const first = feedback(40);
    await vi.waitFor(() => expect(commented()).toEqual([40]));
    const second = feedback(41);
    // Time for the second one to reach the comment, were it not waiting.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(commented()).toEqual([40]);
    answer();
    await Promise.all([first, second]);
    expect(commented()).toEqual([40, 41]);
    expect((provider.postPullRequestComment.mock.calls[1]![3] as { recorded: string[] }).recorded).toEqual(['9']);
  });

  test('on one commit, the comment is the one of the run that ended last, as the commit’s status is', async () => {
    await insertRun(60, 18, 0, 'failed');
    await insertRun(61, 18, 5, 'passed', 60);
    await feedback(61);
    await feedback(60);
    expect(commented()).toEqual([61, 60]);
  });

  test('on one commit, new coverage refreshes the run that ended last, and no other', async () => {
    await insertRun(66, 21, 0, 'failed');
    await insertRun(67, 21, 5, 'passed', 66);
    await feedback(67);
    await feedback(66);
    vi.clearAllMocks();
    await refreshCommitPrFeedback(opened.db as never, 1, (66).toString(16).padStart(40, '0'));
    expect(commented()).toEqual([66]);
    expect(provider.postCommitStatus.mock.calls.map(([, status]) => status.state)).toEqual(['failure']);
    vi.clearAllMocks();
    // The other one was still posting when the coverage changed.
    await refreshRunPrFeedback(opened.db as never, 67);
    await postRunPrFeedback(opened.db as never, 67, [], null, null, true);
    expect(commented()).toEqual([]);
    expect(provider.postCommitStatus).not.toHaveBeenCalled();
  });

  test('a failure is posted when the run that passed on its commit stayed quiet', async () => {
    await setCommentWhen('failure');
    await insertRun(62, 19, 0, 'failed');
    await insertRun(63, 19, 5, 'passed', 62);
    await feedback(63);
    expect(commented()).toEqual([]);
    await feedback(62);
    expect(commented()).toEqual([62]);
  });

  test('a failure of an older commit is not posted once a newer commit passed', async () => {
    await setCommentWhen('failure');
    await insertRun(64, 20, 0, 'failed');
    await insertRun(65, 20, 5);
    await feedback(65);
    await feedback(64);
    expect(commented()).toEqual([]);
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
