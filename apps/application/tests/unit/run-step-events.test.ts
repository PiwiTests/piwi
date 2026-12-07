import { beforeAll, describe, expect, test, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import type { TestStepEvent } from '../../types/api';
import { migrateToLatest } from './temp-db';

const { getTestRun, getRunStepEvents } = await import('../../shared/handlers/test-runs');
const { useRunStepEvents } = await import('../../app/composables/useRunStepEvents');

const db = drizzle(createClient({ url: ':memory:' }), { schema });
const now = Date.now();

/** A wait the default patterns call wasted, and one only a custom pattern does. */
const WAITS: TestStepEvent[] = [
  { title: 'Wait for timeout', category: 'wait', startedAt: now, duration: 300, status: 'wasted' },
  { title: 'Wait for load state', category: 'wait', startedAt: now + 300, duration: 200, status: 'passed' },
];
const HOOK: TestStepEvent[] = [
  { title: 'beforeAll hook', category: 'hook', startedAt: now, duration: 50, status: 'passed' },
];

let ids: Record<'stored' | 'unstored' | 'none', number>;

beforeAll(async () => {
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'checkout' });
  await db.insert(schema.testRuns).values({ id: 1, projectId: 1, status: 'passed', startTime: new Date(now) });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: 'tests/checkout.spec.ts', title: 'pays by card' },
    { id: 2, projectId: 1, filePath: 'tests/checkout.spec.ts', title: 'pays later' },
    { id: 3, projectId: 1, filePath: 'tests/checkout.spec.ts', title: 'pays nothing' },
  ]);
  const rows = await db
    .insert(schema.testRunsCases)
    .values([
      // A row with its wasted time stored, one without, and one with no step events.
      {
        testRunId: 1,
        testCaseId: 1,
        status: 'passed',
        duration: 900,
        stepEvents: [...HOOK, ...WAITS],
        wastedTimeMs: 300,
      },
      { testRunId: 1, testCaseId: 2, status: 'passed', duration: 800, stepEvents: WAITS },
      { testRunId: 1, testCaseId: 3, status: 'passed', duration: 100, stepEvents: [], wastedTimeMs: 0 },
    ])
    .returning({ id: schema.testRunsCases.id, testCaseId: schema.testRunsCases.testCaseId });
  const byCase = new Map(rows.map((row) => [row.testCaseId, row.id]));
  ids = { stored: byCase.get(1)!, unstored: byCase.get(2)!, none: byCase.get(3)! };
});

/** Each case of a read of the run, by execution id. */
function casesOf(run: Awaited<ReturnType<typeof getTestRun>>): Map<number, Record<string, unknown>> {
  return new Map((run?.testCases ?? []).map((tc: Record<string, unknown>) => [tc.executionId as number, tc]));
}

describe("a run's step events", () => {
  test('come with each test case by default', async () => {
    const cases = casesOf(await getTestRun(db as never, 1));
    expect(cases.get(ids.stored)?.stepEvents).toEqual([...HOOK, ...WAITS]);
    expect(cases.get(ids.unstored)?.stepEvents).toEqual(WAITS);
  });

  test('are left out on asking, with the wasted time still read from them', async () => {
    const cases = casesOf(await getTestRun(db as never, 1, null, { stepEvents: false }));
    for (const tc of cases.values()) expect(tc).not.toHaveProperty('stepEvents');
    expect(cases.get(ids.stored)?.wastedTimeMs).toBe(300);
    expect(cases.get(ids.unstored)?.wastedTimeMs).toBe(300);
    expect(cases.get(ids.none)?.wastedTimeMs).toBe(0);

    const custom = casesOf(await getTestRun(db as never, 1, ['Wait for load*'], { stepEvents: false }));
    for (const tc of custom.values()) expect(tc).not.toHaveProperty('stepEvents');
    expect(custom.get(ids.stored)?.wastedTimeMs).toBe(200);
    expect(custom.get(ids.unstored)?.wastedTimeMs).toBe(200);
  });

  test('are listed apart, for the executions that recorded any', async () => {
    expect(await getRunStepEvents(db as never, 1)).toEqual({
      executions: expect.arrayContaining([
        { executionId: ids.stored, stepEvents: [...HOOK, ...WAITS] },
        { executionId: ids.unstored, stepEvents: WAITS },
      ]),
    });
    expect((await getRunStepEvents(db as never, 1))?.executions).toHaveLength(2);
    expect(await getRunStepEvents(db as never, 999)).toBeNull();
  });
});

describe('the run page’s step events', () => {
  const hook = (title: string): TestStepEvent[] => [
    { title, category: 'hook', startedAt: now, duration: 10, status: 'passed' },
  ];
  /** A case of the run as the page holds it. */
  const testCase = (executionId: number, stepEvents?: TestStepEvent[]) =>
    ({ executionId, title: `test ${executionId}`, status: 'passed', ...(stepEvents ? { stepEvents } : {}) }) as never;
  const settle = async () => {
    for (let i = 0; i < 5; i++) await nextTick();
  };

  test('are read when wanted, once per read of the run, and keep the events a case carried', async () => {
    vi.stubGlobal('__IMPORT_META_CLIENT__', true);
    const answers = [
      { executions: [{ executionId: 1, stepEvents: hook('first read') }] },
      { executions: [{ executionId: 2, stepEvents: hook('second read') }] },
    ];
    const reads: string[] = [];
    vi.stubGlobal('$fetch', async (url: string) => {
      reads.push(url);
      return answers[reads.length - 1];
    });
    try {
      const wanted = ref(false);
      const run = ref<object>({ read: 1 });
      const { withStepEvents } = useRunStepEvents(7, wanted, run);
      await settle();
      expect(reads).toEqual([]);

      wanted.value = true;
      await settle();
      expect(reads).toEqual(['/api/test-runs/7/step-events']);
      // A case's own events win, and are kept for its execution.
      const live = withStepEvents([testCase(1), testCase(3, hook('live end'))]) as Array<Record<string, unknown>>;
      expect(live.map((tc) => tc.stepEvents)).toEqual([hook('first read'), hook('live end')]);

      // Closing and opening the tab again reads nothing new for the same read of the run.
      wanted.value = false;
      await settle();
      wanted.value = true;
      await settle();
      expect(reads).toHaveLength(1);

      // A new read of the run: its cases come without events; those a case carried stay while the next read answers.
      run.value = { read: 2 };
      await settle();
      expect(reads).toHaveLength(2);
      const read = withStepEvents([testCase(1), testCase(2), testCase(3), testCase(-1)]) as Array<
        Record<string, unknown>
      >;
      expect(read.map((tc) => tc.stepEvents)).toEqual([undefined, hook('second read'), hook('live end'), undefined]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
