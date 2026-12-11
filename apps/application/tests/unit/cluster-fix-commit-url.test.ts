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
  await db.insert(schema.projects).values({ id: 1, name: 'Alpha' });
  await db.insert(schema.testRuns).values({
    id: 7,
    projectId: 1,
    status: 'passed',
    startTime: new Date(),
    metadata: { scm: { remoteUrl: 'https://github.com/acme/app.git' } },
  });
});

afterAll(() => close());

describe('the link to a resolved cluster’s fix commit', () => {
  const resolved = { status: 'resolved', fixLandedRunId: 7 };

  test('names the commit on the host of the run the fix landed in', async () => {
    expect(await clusterFixCommitUrl(db, { ...resolved, fixCommit: 'abc1234def' })).toBe(
      'https://github.com/acme/app/commit/abc1234def',
    );
  });

  test('is left out for a commit that is not a plain revision', async () => {
    for (const fixCommit of ['../../../other-org/repo', 'abc?x=#', '-abc']) {
      expect(await clusterFixCommitUrl(db, { ...resolved, fixCommit })).toBeNull();
    }
  });

  test('is left out for an open cluster', async () => {
    expect(await clusterFixCommitUrl(db, { status: 'open', fixLandedRunId: 7, fixCommit: 'abc1234def' })).toBeNull();
  });
});
