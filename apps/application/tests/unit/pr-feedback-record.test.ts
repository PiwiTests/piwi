import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb } from './temp-db';

/**
 * The comment a run posts is recorded as soon as the host answers with its id, before the run's commit statuses are
 * sent: another run that ends meanwhile then edits it, with a token that cannot name its own account too.
 */
delete process.env.PIWI_DATABASE_URL;
vi.stubEnv('PIWI_SITE_URL', 'https://piwi.example.com');

const REPO = 'https://github.com/acme/shop';
const provider = {
  provider: 'github',
  findPullRequestForBranch: vi.fn(async () => ({ number: 12, url: `${REPO}/pull/12`, baseBranch: 'main' })),
  postPullRequestComment: vi.fn(async () => ({ id: '9' })),
  postCommitStatus: vi.fn(async () => true),
};
vi.mock('../../server/utils/scm/index', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createFeedbackProvider: async () => provider,
}));

const { postRunPrFeedback } = await import('../../server/utils/scm/pr-feedback');
const { recordedCommentIds } = await import('../../server/utils/scm/pr-feedback-posts');

let opened: Awaited<ReturnType<typeof openTempDb>>;

beforeAll(async () => {
  opened = await openTempDb();
  const { db } = opened;
  await db.insert(schema.projects).values({ id: 1, name: 'shop', repositoryUrl: REPO });
  await db.insert(schema.testRuns).values({
    id: 1,
    projectId: 1,
    status: 'passed',
    branch: 'feat',
    commit: 'a'.repeat(40),
    startTime: new Date(),
    totalTests: 1,
    metadata: { scm: { commit: 'a'.repeat(40), branch: 'feat', remoteUrl: REPO } },
  });
  await db.insert(schema.appSettings).values({ key: 'pr_feedback', value: { enabled: true, commentWhen: 'always' } });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await opened.close();
});

test('the comment is on record when the commit status is sent', async () => {
  const seen: string[][] = [];
  provider.postCommitStatus.mockImplementation(async () => {
    seen.push(await recordedCommentIds(opened.db as never, { repositoryUrl: REPO, prNumber: 12 }));
    return true;
  });
  expect(await postRunPrFeedback(opened.db as never, 1)).toMatchObject({ comment: true, status: true });
  expect(seen).toEqual([['9']]);
});
