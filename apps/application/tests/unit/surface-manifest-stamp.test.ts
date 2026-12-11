import { afterAll, beforeAll, expect, test } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;
const { latestRunId } = await import('../../server/utils/surface-manifest');

let db: TempDb;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values({ id: 1, name: 'Alpha' });
});

afterAll(() => close());

test('declared nodes are stamped with the run that started last, not an imported past run', async () => {
  const now = Date.now();
  await db.insert(schema.testRuns).values([
    { id: 3, projectId: 1, status: 'passed', startTime: new Date(now - 60_000) },
    { id: 4, projectId: 1, status: 'passed', startTime: new Date(now - 365 * 86_400_000) },
  ]);
  expect(await latestRunId(db as never, 1)).toBe(3);
});
