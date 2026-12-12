import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;
const { clusterFixCommitUrl } = await import('../../shared/handlers/failure-clusters');

let db: TempDb;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values([
    { id: 1, name: 'Alpha', repositoryUrl: 'https://github.com/acme/app' },
    { id: 2, name: 'Beta' },
    { id: 3, name: 'Gamma', repositoryUrl: 'https://gitlab.corp.example:2222/team/app' },
  ]);
  await db.insert(schema.testRuns).values([
    // The run names another host: the link keeps to the project's pinned repository.
    {
      id: 7,
      projectId: 1,
      status: 'passed',
      startTime: new Date(),
      metadata: { scm: { remoteUrl: 'https://gitlab.attacker.test/acme/app.git' } },
    },
    {
      id: 8,
      projectId: 2,
      status: 'passed',
      startTime: new Date(),
      metadata: { scm: { remoteUrl: 'https://github.com/acme/beta.git' } },
    },
  ]);
});

afterAll(() => close());

describe('the link to a resolved cluster’s fix commit', () => {
  const resolved = { projectId: 1, status: 'resolved', fixLandedRunId: 7 };

  test('names the commit on the project’s pinned repository, whatever host the run names', async () => {
    expect(await clusterFixCommitUrl(db, { ...resolved, fixCommit: 'abc1234def' })).toBe(
      'https://github.com/acme/app/commit/abc1234def',
    );
  });

  test('outlives the run that landed the fix, and opens on the pinned repository’s host without a port', async () => {
    expect(
      await clusterFixCommitUrl(db, { projectId: 3, status: 'resolved', fixLandedRunId: 404, fixCommit: 'abc1234def' }),
    ).toBe('https://gitlab.corp.example/team/app/-/commit/abc1234def');
  });

  test('is left out for a commit that is not a plain revision', async () => {
    for (const fixCommit of ['../../../other-org/repo', 'abc?x=#', '-abc']) {
      expect(await clusterFixCommitUrl(db, { ...resolved, fixCommit })).toBeNull();
    }
  });

  test('is left out while the project has no pinned repository', async () => {
    expect(
      await clusterFixCommitUrl(db, { projectId: 2, status: 'resolved', fixLandedRunId: 8, fixCommit: 'abc1234def' }),
    ).toBeNull();
  });

  test('is left out for an open cluster', async () => {
    expect(
      await clusterFixCommitUrl(db, { projectId: 1, status: 'open', fixLandedRunId: 7, fixCommit: 'abc1234def' }),
    ).toBeNull();
  });
});
