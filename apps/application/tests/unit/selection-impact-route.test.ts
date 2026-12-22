import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { openTempDb } from './temp-db';

/** How many changed files a change-impact request may name. */

delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../server/utils/project-access', () => ({
  requireRouteId: () => 1,
  requireProjectAccess: async () => undefined,
}));
vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: { body: unknown }) => event.body);
vi.stubGlobal('apiError', apiError);

const impact = (await import('../../server/api/projects/[id]/selections/impact.post')).default as unknown as (event: {
  body: unknown;
}) => Promise<{ impact: { changedFiles: number } }>;

let close: () => Promise<void>;

beforeAll(async () => {
  const opened = await openTempDb();
  close = opened.close;
  state.db = opened.db;
  await opened.db.insert(schema.projects).values({ id: 1, name: 'shop' });
});
afterAll(() => close());

const files = (count: number) => Array.from({ length: count }, (_, i) => `src/file-${i}.ts`);

test('resolves 5,000 changed files and refuses one more', async () => {
  expect((await impact({ body: { changedFiles: files(5000) } })).impact.changedFiles).toBe(5000);
  await expect(impact({ body: { changedFiles: files(5001) } })).rejects.toMatchObject({
    statusCode: 400,
    message: 'changedFiles carries at most 5000 files',
  });
});
