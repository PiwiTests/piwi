import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

// The schema barrel picks the PostgreSQL schema at import time when PIWI_DATABASE_URL is set.
delete process.env.PIWI_DATABASE_URL;
const { feedbackNameScope } = await import('../../server/utils/scm/pr-feedback-settings');

const MONO = 'https://github.com/acme/mono';

let db: TempDb;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openTempDb());
});

afterEach(async () => {
  await close();
});

describe('feedbackNameScope', () => {
  test('is the suite alone for a project that is the only one on its repository', async () => {
    await db.insert(schema.projects).values([
      { id: 1, name: 'web', repositoryUrl: MONO },
      { id: 2, name: 'api', repositoryUrl: 'https://github.com/acme/api' },
    ]);
    expect(await feedbackNameScope(db as never, 1, null)).toBeNull();
    expect(await feedbackNameScope(db as never, 1, 'smoke')).toBe('smoke');
  });

  test('names the project when another project pins the same repository', async () => {
    await db.insert(schema.projects).values([
      { id: 1, name: 'web', repositoryUrl: MONO },
      { id: 2, name: 'api', repositoryUrl: MONO },
    ]);
    expect(await feedbackNameScope(db as never, 1, null)).toBe('web');
    expect(await feedbackNameScope(db as never, 2, null)).toBe('api');
    expect(await feedbackNameScope(db as never, 1, 'smoke')).toBe('web / smoke');
  });

  test('counts two forms of one repository as the same repository', async () => {
    await db.insert(schema.projects).values([
      { id: 1, name: 'web', repositoryUrl: 'https://github.com/Acme/Mono' },
      { id: 2, name: 'api', repositoryUrl: 'https://github.com:443/acme/mono' },
    ]);
    expect(await feedbackNameScope(db as never, 1, null)).toBe('web');
  });

  test('writes a long project name on one line, at most 100 characters', async () => {
    await db.insert(schema.projects).values([
      { id: 1, name: `web\n${'x'.repeat(200)}`, repositoryUrl: MONO },
      { id: 2, name: 'api', repositoryUrl: MONO },
    ]);
    const scope = await feedbackNameScope(db as never, 1, null);
    expect(scope).toHaveLength(100);
    expect(scope).toMatch(/^web x+$/);
  });

  test('never counts projects without a repository as sharing one', async () => {
    await db.insert(schema.projects).values([
      { id: 1, name: 'web', repositoryUrl: null },
      { id: 2, name: 'api', repositoryUrl: null },
    ]);
    expect(await feedbackNameScope(db as never, 1, null)).toBeNull();
    expect(await feedbackNameScope(db as never, 3, 'smoke')).toBe('smoke');
  });
});
