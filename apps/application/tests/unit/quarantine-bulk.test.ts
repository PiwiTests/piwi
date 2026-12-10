import { beforeEach, describe, expect, test, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

// Test 1 is the project's one quarantine candidate; counting the reads shows a bulk quarantine reads them once.
const proposeQuarantineCandidates = vi.fn(async () => [{ testCaseId: 1 }]);
vi.mock('../../server/utils/quarantine-candidates', () => ({ proposeQuarantineCandidates }));

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;
const { addQuarantine, quarantineTests, readQuarantineRequests, MAX_BULK_QUARANTINE } =
  await import('../../shared/handlers/quarantine');

let db: ReturnType<typeof drizzle<typeof schema>>;

beforeEach(async () => {
  proposeQuarantineCandidates.mockClear();
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values([
    { id: 1, name: 'shop' },
    { id: 2, name: 'other' },
  ]);
  await db.insert(schema.testRuns).values({ id: 1, projectId: 1, status: 'passed', startTime: new Date() });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: 'cart.spec.ts', title: 'adds an item' },
    { id: 2, projectId: 1, filePath: 'cart.spec.ts', title: 'removes an item' },
    { id: 3, projectId: 1, filePath: 'checkout.spec.ts', title: 'pays by card' },
    { id: 4, projectId: 2, filePath: 'other.spec.ts', title: 'elsewhere' },
  ]);
});

const entries = async () =>
  (await db.select().from(schema.quarantinedTests))
    .filter((row) => row.releasedAt === null)
    .map((row) => ({ testCaseId: row.testCaseId, source: row.source, reason: row.reason }))
    .sort((a, b) => a.testCaseId - b.testCaseId);

describe('readQuarantineRequests', () => {
  test('reads each test, cutting a reason and defaulting the source', () => {
    expect(
      readQuarantineRequests({
        tests: [{ testCaseId: 3, reason: 'x'.repeat(600), source: 'proposed' }, { testCaseId: '4' }],
      }),
    ).toEqual([
      { testCaseId: 3, reason: 'x'.repeat(500), source: 'proposed' },
      { testCaseId: 4, reason: null, source: 'manual' },
    ]);
  });

  test('refuses an empty, oversized or malformed list', () => {
    expect(readQuarantineRequests({ tests: [] })).toBeTypeOf('string');
    expect(readQuarantineRequests(null)).toBeTypeOf('string');
    expect(readQuarantineRequests({ tests: [{ testCaseId: 0 }] })).toBeTypeOf('string');
    expect(readQuarantineRequests({ tests: [{ testCaseId: 1.5 }] })).toBeTypeOf('string');
    const many = Array.from({ length: MAX_BULK_QUARANTINE + 1 }, (_, i) => ({ testCaseId: i + 1 }));
    expect(readQuarantineRequests({ tests: many })).toBeTypeOf('string');
  });
});

describe('quarantineTests', () => {
  test('reads the candidates once and keeps a proposal only for a candidate', async () => {
    const result = await quarantineTests(db as never, 1, [
      { testCaseId: 1, reason: 'Wastes 4 CI minutes', source: 'proposed' },
      { testCaseId: 2, reason: 'Wastes 1 CI minute', source: 'proposed' },
      { testCaseId: 3, reason: 'Flaky', source: 'manual' },
    ]);

    expect(proposeQuarantineCandidates).toHaveBeenCalledTimes(1);
    expect(result.quarantined).toBe(3);
    expect(await entries()).toEqual([
      { testCaseId: 1, source: 'proposed', reason: 'Wastes 4 CI minutes' },
      { testCaseId: 2, source: 'manual', reason: 'Wastes 1 CI minute' },
      { testCaseId: 3, source: 'manual', reason: 'Flaky' },
    ]);
  });

  test('reads no candidates when no test is proposed', async () => {
    await quarantineTests(db as never, 1, [{ testCaseId: 3, source: 'manual' }]);
    expect(proposeQuarantineCandidates).not.toHaveBeenCalled();
  });

  test('keeps an existing entry and reports a test of another project', async () => {
    await addQuarantine(db as never, 1, 2, { reason: 'First', source: 'manual' });

    const result = await quarantineTests(db as never, 1, [
      { testCaseId: 2, reason: 'Again', source: 'manual' },
      { testCaseId: 4, reason: 'Flaky', source: 'manual' },
      { testCaseId: 3, reason: 'Flaky', source: 'manual' },
    ]);

    expect(result).toEqual({
      quarantined: 1,
      results: [
        { testCaseId: 2, created: false },
        { testCaseId: 4, error: 'not-found' },
        { testCaseId: 3, created: true },
      ],
    });
    expect(await entries()).toEqual([
      { testCaseId: 2, source: 'manual', reason: 'First' },
      { testCaseId: 3, source: 'manual', reason: 'Flaky' },
    ]);
  });
});
