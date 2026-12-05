import { beforeAll, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

vi.mock('../../shared/handlers/analytics/insights', () => ({
  getAnalyticsInsights: async () => {
    throw new Error('boom');
  },
}));

delete process.env.PIWI_DATABASE_URL;
const { collectReportBundle } = await import('../../shared/reports/collect');
const { parseAnalyticsScope } = await import('../../shared/analytics/scope');
const { reportWidgets } = await import('../../shared/reports/types');

let db: ReturnType<typeof drizzle<typeof schema>>;

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'checkout' });
});

test('a widget that throws leaves a note in its place, and the rest of the report stands', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  const bundle = await collectReportBundle(db as any, { dashboard: 'executive', scope: parseAnalyticsScope({}) });
  const widgets = reportWidgets(bundle);
  expect(widgets.find((w) => w.type === 'insights')!.blocks).toEqual([
    { kind: 'text', text: 'This section could not be computed for this report.' },
  ]);
  expect(widgets.find((w) => w.type === 'stats')!.blocks[0]!.kind).toBe('stats');
  expect(logged).toHaveBeenCalledWith('[reports] Widget changes (insights) failed:', 'boom');
});

test('an empty table or list becomes the same sentence in every format', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const bundle = await collectReportBundle(db as any, { dashboard: 'engineering', scope: parseAnalyticsScope({}) });
  const blocks = reportWidgets(bundle).flatMap((w) => w.blocks);
  expect(
    blocks.filter((b) => (b.kind === 'table' && b.rows.length === 0) || (b.kind === 'list' && b.items.length === 0)),
  ).toEqual([]);
  expect(blocks).toContainEqual({ kind: 'text', text: 'Nothing to show for this period.' });
});
