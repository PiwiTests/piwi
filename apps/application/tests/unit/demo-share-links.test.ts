import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { projects, shareLinks } from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';

/**
 * The demo's share links: a page lists the links stored for it, and one can be revoked, but none is minted, since no
 * server serves the page a link opens.
 */

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('~~/app/demo/db.client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDemoDb: async () => state.db,
}));

const { handleDemoRequest } = await import('~~/app/demo/api/router');

interface Link {
  id: number;
  tokenPrefix: string;
  revokedAt: string | null;
}

let db: TempDb;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(projects).values({ id: 1, name: 'checkout' });
  await db.insert(shareLinks).values({
    id: 1,
    projectId: 1,
    entityKind: 'cluster',
    entityId: 2,
    tokenHash: 'a'.repeat(64),
    tokenPrefix: '0123abcd',
  });
  state.db = db;
});

afterAll(() => close());

const listed = async (path: string) => ((await handleDemoRequest(path, 'GET')) as { items: Link[] }).items;

describe('the demo share links', () => {
  test('lists a page’s links, and no other page’s', async () => {
    expect((await listed('/api/failure-clusters/2/share-links')).map((l) => l.tokenPrefix)).toEqual(['0123abcd']);
    expect(await listed('/api/failure-clusters/3/share-links')).toEqual([]);
    expect(await listed('/api/projects/1/share-links')).toHaveLength(1);
  });

  test('mints none', async () => {
    await expect(handleDemoRequest('/api/failure-clusters/2/share-links', 'POST', {})).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(await listed('/api/failure-clusters/2/share-links')).toHaveLength(1);
  });

  test('revokes a link, and answers 404 for one it does not hold', async () => {
    await handleDemoRequest('/api/share-links/1', 'DELETE');
    expect((await listed('/api/failure-clusters/2/share-links'))[0]!.revokedAt).not.toBeNull();
    await expect(handleDemoRequest('/api/share-links/9', 'DELETE')).rejects.toMatchObject({ statusCode: 404 });
  });
});
