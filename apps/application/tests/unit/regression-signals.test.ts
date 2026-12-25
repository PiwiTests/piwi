import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import { withStoredVerdicts } from './stored-verdicts';

delete process.env.PIWI_DATABASE_URL;

const { computeRegressionSignals } = await import('../../server/utils/compute-regression-signals');

let db: TempDb;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values({ id: 1, name: 'signals' });
});
afterEach(() => close());

describe('computeRegressionSignals', () => {
  test('flags new regressions and new flaky executions against the baseline, past one update batch', async () => {
    const cases = 1_203;
    await db
      .insert(schema.testCases)
      .values(
        Array.from({ length: cases }, (_, i) => ({ id: i + 1, projectId: 1, filePath: 'a.spec.ts', title: `t${i}` })),
      );
    await db.insert(schema.testRuns).values([
      { id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-10-01T10:00:00Z'), branch: 'main' },
      { id: 2, projectId: 1, status: 'failed', startTime: new Date('2026-10-02T10:00:00Z'), branch: 'main' },
    ]);
    const ids = Array.from({ length: cases }, (_, i) => i + 1);
    for (let i = 0; i < cases; i += 400) {
      const batch = ids.slice(i, i + 400);
      await db
        .insert(schema.testRunsCases)
        .values(
          withStoredVerdicts(batch.map((id) => ({ testRunId: 1, testCaseId: id, status: 'passed', retries: 0 }))),
        );
      // Every third test fails, the next one fails then passes on retry, the last one passes.
      await db.insert(schema.testRunsCases).values(
        withStoredVerdicts(
          batch.flatMap((id) =>
            id % 3 === 2
              ? [
                  { testRunId: 2, testCaseId: id, status: 'failed', retries: 0 },
                  { testRunId: 2, testCaseId: id, status: 'passed', retries: 1 },
                ]
              : [{ testRunId: 2, testCaseId: id, status: id % 3 === 1 ? 'failed' : 'passed', retries: 0 }],
          ),
        ),
      );
    }

    await computeRegressionSignals(db as never, 2);

    const rows = await db
      .select({
        testCaseId: schema.testRunsCases.testCaseId,
        retries: schema.testRunsCases.retries,
        isNewRegression: schema.testRunsCases.isNewRegression,
        isNewFlaky: schema.testRunsCases.isNewFlaky,
      })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, 2));
    expect(rows).toHaveLength(cases + rows.filter((row) => row.retries === 1).length);
    for (const row of rows) {
      // A flaky test's failed first attempt is no new regression: the test passed in the run.
      expect(row.isNewRegression).toBe(row.testCaseId % 3 === 1 ? 1 : null);
      expect(row.isNewFlaky).toBe(row.testCaseId % 3 === 2 && row.retries === 1 ? 1 : null);
    }
  });

  test('flags a regression on the final attempt of a test that failed on every attempt', async () => {
    await db.insert(schema.testCases).values([{ id: 1, projectId: 1, filePath: 'a.spec.ts', title: 'pays' }]);
    await db.insert(schema.testRuns).values([
      { id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-10-01T10:00:00Z'), branch: 'main' },
      { id: 2, projectId: 1, status: 'failed', startTime: new Date('2026-10-02T10:00:00Z'), branch: 'main' },
    ]);
    await db.insert(schema.testRunsCases).values(
      withStoredVerdicts([
        { testRunId: 1, testCaseId: 1, status: 'passed', retries: 0 },
        { testRunId: 2, testCaseId: 1, status: 'failed', retries: 0 },
        { testRunId: 2, testCaseId: 1, status: 'timedout', retries: 1 },
      ]),
    );

    await computeRegressionSignals(db as never, 2);

    const flagged = await db
      .select({ retries: schema.testRunsCases.retries })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.isNewRegression, 1));
    expect(flagged).toEqual([{ retries: 1 }]);
  });

  test('flags no retry that passed after attempts that passed, here or in the baseline', async () => {
    await db.insert(schema.testCases).values([
      { id: 1, projectId: 1, filePath: 'a.spec.ts', title: 'serial sibling' },
      { id: 2, projectId: 1, filePath: 'a.spec.ts', title: 'blocked' },
      { id: 3, projectId: 1, filePath: 'a.spec.ts', title: 'flaky' },
    ]);
    await db.insert(schema.testRuns).values([
      { id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-10-01T10:00:00Z'), branch: 'main' },
      { id: 2, projectId: 1, status: 'passed', startTime: new Date('2026-10-02T10:00:00Z'), branch: 'main' },
    ]);
    await db.insert(schema.testRunsCases).values(
      withStoredVerdicts([
        { testRunId: 1, testCaseId: 1, status: 'passed', retries: 0 },
        { testRunId: 1, testCaseId: 2, status: 'passed', retries: 0 },
        // The baseline re-ran this test with its serial group: it stays stable there.
        { testRunId: 1, testCaseId: 3, status: 'passed', retries: 0 },
        { testRunId: 1, testCaseId: 3, status: 'passed', retries: 1 },
        // A describe.serial group retried for test 3's failure runs its siblings again.
        { testRunId: 2, testCaseId: 1, status: 'passed', retries: 0 },
        { testRunId: 2, testCaseId: 1, status: 'passed', retries: 1 },
        { testRunId: 2, testCaseId: 2, status: 'didnotrun', retries: 0 },
        { testRunId: 2, testCaseId: 2, status: 'passed', retries: 1 },
        { testRunId: 2, testCaseId: 3, status: 'failed', retries: 0 },
        { testRunId: 2, testCaseId: 3, status: 'passed', retries: 1 },
      ]),
    );

    await computeRegressionSignals(db as never, 2);

    const flagged = await db
      .select({ testCaseId: schema.testRunsCases.testCaseId, retries: schema.testRunsCases.retries })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.isNewFlaky, 1));
    expect(flagged).toEqual([{ testCaseId: 3, retries: 1 }]);
  });

  test('takes the baseline from a complete run, never a partial, editor or bisect one', async () => {
    await db.insert(schema.testCases).values([
      { id: 1, projectId: 1, filePath: 'a.spec.ts', title: 'pays' },
      { id: 2, projectId: 1, filePath: 'a.spec.ts', title: 'lists' },
    ]);
    const day = (d: number) => new Date(`2026-10-0${d}T10:00:00Z`);
    await db.insert(schema.testRuns).values([
      { id: 1, projectId: 1, status: 'passed', startTime: day(1), branch: 'main' },
      // Later passing runs that ran only test 2, from an editor, or at an older commit.
      { id: 2, projectId: 1, status: 'passed', startTime: day(2), branch: 'main', isFullRun: 0 },
      { id: 3, projectId: 1, status: 'passed', startTime: day(3), branch: 'main', origin: 'editor', isFullRun: 0 },
      { id: 4, projectId: 1, status: 'passed', startTime: day(4), branch: 'main', origin: 'bisect' },
      { id: 5, projectId: 1, status: 'failed', startTime: day(5), branch: 'main' },
    ]);
    await db.insert(schema.testRunsCases).values(
      withStoredVerdicts([
        { testRunId: 1, testCaseId: 1, status: 'passed' },
        { testRunId: 1, testCaseId: 2, status: 'passed' },
        { testRunId: 2, testCaseId: 2, status: 'passed' },
        { testRunId: 3, testCaseId: 2, status: 'passed' },
        { testRunId: 4, testCaseId: 2, status: 'passed' },
        { testRunId: 5, testCaseId: 1, status: 'failed' },
        { testRunId: 5, testCaseId: 2, status: 'passed' },
      ]),
    );

    await computeRegressionSignals(db as never, 5);

    const flagged = await db
      .select({ testCaseId: schema.testRunsCases.testCaseId })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.isNewRegression, 1));
    expect(flagged).toEqual([{ testCaseId: 1 }]);
  });

  describe('a failure that lasts', () => {
    const day = (d: number) => new Date(`2026-10-${String(d).padStart(2, '0')}T10:00:00Z`);
    const flaggedRuns = async (testCaseId: number) =>
      (
        await db
          .select({ runId: schema.testRunsCases.testRunId })
          .from(schema.testRunsCases)
          .where(and(eq(schema.testRunsCases.isNewRegression, 1), eq(schema.testRunsCases.testCaseId, testCaseId)))
      ).map((row) => row.runId);
    /** Store one run and its results, then compute its signals, as ingest does run after run. */
    const finish = async (
      id: number,
      results: Record<number, string>,
      run: Partial<typeof schema.testRuns.$inferInsert> = {},
    ) => {
      const passed = Object.values(results).every((status) => status === 'passed');
      await db
        .insert(schema.testRuns)
        .values({ id, projectId: 1, status: passed ? 'passed' : 'failed', startTime: day(id), branch: 'main', ...run });
      await db.insert(schema.testRunsCases).values(
        withStoredVerdicts(
          Object.entries(results).map(([testCaseId, status]) => ({
            testRunId: id,
            testCaseId: Number(testCaseId),
            status,
          })),
        ),
      );
      await computeRegressionSignals(db as never, id);
    };
    beforeEach(async () => {
      await db.insert(schema.testCases).values([
        { id: 1, projectId: 1, filePath: 'a.spec.ts', title: 'pays' },
        { id: 2, projectId: 1, filePath: 'a.spec.ts', title: 'lists' },
      ]);
    });

    test('is a new regression in the first run it shows in only', async () => {
      await finish(1, { 1: 'passed', 2: 'passed' });
      await finish(2, { 1: 'failed', 2: 'passed' });
      await finish(3, { 1: 'failed', 2: 'failed' });
      // A run that left the test out says nothing of it.
      await finish(4, { 2: 'failed' }, { isFullRun: 0 });
      await finish(5, { 1: 'timedout', 2: 'skipped' });
      await finish(6, { 1: 'failed', 2: 'failed' });
      expect(await flaggedRuns(1)).toEqual([2]);
      expect(await flaggedRuns(2)).toEqual([3]);
    });

    test('is new again once the test passed, in a run that is red for another test', async () => {
      await finish(1, { 1: 'passed', 2: 'passed' });
      await finish(2, { 1: 'failed', 2: 'failed' });
      await finish(3, { 1: 'passed', 2: 'failed' });
      await finish(4, { 1: 'failed', 2: 'failed' });
      expect(await flaggedRuns(1)).toEqual([2, 4]);
      expect(await flaggedRuns(2)).toEqual([2]);
    });

    test('is new whatever a feature branch, another environment, an editor or a bisect step saw first', async () => {
      await finish(1, { 1: 'passed' }, { environment: 'staging' });
      await finish(2, { 1: 'failed' }, { environment: 'staging', branch: 'feature', status: 'interrupted' });
      await finish(3, { 1: 'failed' }, { environment: 'preview', status: 'interrupted' });
      await finish(4, { 1: 'failed' }, { environment: 'staging', origin: 'editor' });
      await finish(5, { 1: 'failed' }, { environment: 'staging', origin: 'bisect' });
      await finish(6, { 1: 'failed' }, { environment: 'staging' });
      expect(await flaggedRuns(1)).toContain(6);
    });

    test('is no news on a feature branch that has it, whatever main passes meanwhile', async () => {
      const feature = { branch: 'feature' };
      await finish(1, { 1: 'passed', 2: 'passed' });
      await finish(2, { 1: 'failed', 2: 'passed' }, feature);
      await finish(3, { 1: 'passed', 2: 'passed' });
      await finish(4, { 1: 'failed', 2: 'passed' }, feature);
      // `main` red for another test, then green again: the baseline of the feature branch moves on.
      await finish(5, { 1: 'passed', 2: 'failed' });
      await finish(6, { 1: 'failed', 2: 'passed' }, feature);
      await finish(7, { 1: 'passed', 2: 'passed' });
      await finish(8, { 1: 'failed', 2: 'passed' }, feature);
      expect(await flaggedRuns(1)).toEqual([2]);
    });

    test('is no news in an environment that has it, whatever another one passes meanwhile', async () => {
      const staging = { environment: 'staging' };
      const production = { environment: 'production' };
      for (const id of [1, 3, 5, 7]) await finish(id, { 1: 'passed', 2: 'passed' }, production);
      for (const id of [2, 4, 6, 8]) await finish(id, { 1: 'failed', 2: 'failed' }, staging);
      expect(await flaggedRuns(1)).toEqual([2]);
    });

    test('is no news in runs without a branch, whatever main passes meanwhile', async () => {
      await finish(1, { 1: 'passed' });
      await finish(2, { 1: 'failed' }, { branch: null });
      await finish(3, { 1: 'passed' });
      await finish(4, { 1: 'failed' }, { branch: null });
      expect(await flaggedRuns(1)).toEqual([2]);
    });

    test('is new in CI when a developer’s own run had it first, and no news the other way round', async () => {
      const own = { origin: 'local' };
      const ci = { origin: 'ci' };
      await finish(1, { 1: 'passed', 2: 'passed' }, ci);
      await finish(2, { 1: 'failed', 2: 'passed' }, own);
      await finish(3, { 1: 'failed', 2: 'failed' }, ci);
      await finish(4, { 1: 'failed', 2: 'failed' }, own);
      expect(await flaggedRuns(1)).toEqual([2, 3]);
      expect(await flaggedRuns(2)).toEqual([3]);
    });

    test('is new right after an environment incident that failed everything', async () => {
      await finish(1, { 1: 'passed', 2: 'passed' });
      await finish(
        2,
        { 1: 'failed', 2: 'failed' },
        { metadata: { incident: { reason: 'staging was down' } } as never },
      );
      await db.update(schema.testRunsCases).set({ isNewRegression: null });
      await finish(3, { 1: 'failed', 2: 'passed' });
      await finish(4, { 1: 'failed', 2: 'passed' });
      expect(await flaggedRuns(1)).toEqual([3]);
    });

    test('is no news on a branch cut from a base that already fails', async () => {
      await finish(1, { 1: 'passed', 2: 'passed' });
      await finish(2, { 1: 'failed', 2: 'passed' });
      await finish(3, { 1: 'failed', 2: 'failed' }, { branch: 'feature' });
      expect(await flaggedRuns(1)).toEqual([2]);
      expect(await flaggedRuns(2)).toEqual([3]);
    });
  });

  test('compares each Playwright project with its own baseline', async () => {
    await db.insert(schema.testCases).values([{ id: 1, projectId: 1, filePath: 'a.spec.ts', title: 'pays' }]);
    await db.insert(schema.testRuns).values([
      { id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-10-01T10:00:00Z'), branch: 'main' },
      { id: 2, projectId: 1, status: 'failed', startTime: new Date('2026-10-02T10:00:00Z'), branch: 'main' },
    ]);
    // `test.fail(browserName === 'firefox')`: the test passes in firefox too since the bug was fixed, and
    // that unexpected pass is stored as a failure, run after run.
    await db.insert(schema.testRunsCases).values(
      withStoredVerdicts([
        { testRunId: 1, testCaseId: 1, status: 'passed', browserName: 'chromium' },
        { testRunId: 1, testCaseId: 1, status: 'failed', expectedStatus: 'failed', browserName: 'firefox' },
        { testRunId: 2, testCaseId: 1, status: 'passed', browserName: 'chromium' },
        { testRunId: 2, testCaseId: 1, status: 'failed', expectedStatus: 'failed', browserName: 'firefox' },
      ]),
    );

    await computeRegressionSignals(db as never, 2);

    const flagged = await db
      .select({ id: schema.testRunsCases.id })
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.isNewRegression, 1));
    expect(flagged).toEqual([]);
  });
});
