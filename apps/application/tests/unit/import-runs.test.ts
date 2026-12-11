import { beforeEach, describe, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import type { ImportedRunCase, ParsedBlobReport } from '../../server/utils/blob-report';
import type { ParsedTraceImport } from '../../server/utils/trace-import';
import { migrateToLatest } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules that import the barrel load.
delete process.env.PIWI_DATABASE_URL;
const { importBlobReportRun, importTraceRun, findImportedRun } = await import('#shared/handlers/import-runs');
const { persistRunCases } = await import('../../server/utils/persist-run-cases');
const { testCaseCache } = await import('../../server/utils/test-case-cache');
const { testSuiteCache } = await import('../../server/utils/test-suite-cache');
const { getTestCase } = await import('#shared/handlers/test-cases');
const { getProjectTestCases } = await import('#shared/handlers/projects');
const { loadSelectionCatalog } = await import('#shared/handlers/selections');

type Db = ReturnType<typeof drizzle<typeof schema>>;
type Port = Parameters<typeof importBlobReportRun>[1];
let db: Db;

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'import-project' });
  testCaseCache.invalidate(1);
  testSuiteCache.invalidate(1);
});

function port(overrides: Partial<Port> = {}): Port {
  return {
    persistRunCases: (database, projectId, testRunId, cases, options) =>
      persistRunCases(database as never, projectId, testRunId, cases as never, options),
    storeFile: async ({ entryName }) => ({ path: `stored/${entryName}`, size: 1 }),
    readTraceConsole: async () => null,
    parseErrorContext: () => ({ ariaSnapshot: null, testSource: null }),
    publishRunSubmitted: () => {},
    publishRollupUpdated: () => {},
    ...overrides,
  };
}

function execution(title: string, screenshot: string): ImportedRunCase {
  return {
    case: { title, filePath: 'tests/checkout.spec.ts', status: 'passed', line: 10, column: 5, browser: 'chromium' },
    traces: [],
    attachments: [{ entry: `resources/${screenshot}`, name: 'screenshot', contentType: 'image/png' }],
  };
}

function report(cases: ImportedRunCase[]): ParsedBlobReport {
  return {
    blobVersion: 2,
    playwrightVersion: '1.55.0',
    startTime: new Date('2026-09-30T10:00:00Z'),
    duration: 1000,
    status: 'passed',
    totalTests: cases.length,
    passedTests: cases.length,
    failedTests: 0,
    skippedTests: 0,
    didNotRunTests: 0,
    flakyTests: 0,
    shard: null,
    projectNames: ['chromium'],
    scm: null,
    runErrors: [],
    runner: null,
    cases,
  };
}

const readEntry = async (name: string) => new TextEncoder().encode(name);

const failingPersist: Partial<Port> = {
  persistRunCases: async () => {
    throw new Error('SQLITE_BUSY: database is locked');
  },
};

function trace(title: string): ParsedTraceImport {
  return {
    case: { title, filePath: 'checkout.spec.ts', status: 'passed', line: 10, column: 5 },
    startedAt: Date.parse('2026-09-30T10:00:00Z'),
    duration: 500,
    playwrightVersion: '1.55.0',
    rawFilePath: 'checkout.spec.ts',
    attachments: [],
  };
}

const traceInput = (importGroup: string | null = null) => ({
  projectId: 1,
  parsed: trace('pays'),
  bytes: new TextEncoder().encode('trace bytes'),
  importHash: 'c'.repeat(64),
  importGroup,
  source: 'trace.zip',
});

describe('importBlobReportRun', () => {
  test("puts the branch and commit the blob's config metadata recorded on the run", async () => {
    const result = await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: { ...report([execution('pays', 'pays.png')]), scm: { commit: 'abc123', branch: 'feature/pay' } },
      readEntry,
      importHash: 'b'.repeat(64),
      source: 'report.zip',
    });

    const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, result.runId));
    expect(run!.branch).toBe('feature/pay');
    expect(run!.metadata).toMatchObject({
      scm: { commit: 'abc123', branch: 'feature/pay' },
      piwiOrigin: { kind: 'import' },
    });
  });

  test("an archive older than the newest run keeps the tests' current metadata and dates its executions from their attempts", async () => {
    await db
      .insert(schema.testRuns)
      .values({ id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-10-01T10:00:00Z') });
    await persistRunCases(db as never, 1, 1, [
      {
        title: 'pays',
        filePath: 'tests/checkout.spec.ts',
        status: 'passed',
        tags: ['checkout'],
        locks: ['payments-db'],
        testAnnotations: [{ type: 'piwi:owner', description: 'team-pay' }],
      },
    ] as never);
    const attemptStart = Date.parse('2026-09-30T10:00:05Z');
    const old = execution('pays', 'pays.png');
    old.case = { ...old.case, status: 'failed', startedAt: attemptStart, tags: ['legacy'], locks: [] };

    const result = await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: report([old]),
      readEntry,
      importHash: 'd'.repeat(64),
      source: 'old-report.zip',
    });

    const [testCase] = await db.select().from(schema.testCases).where(eq(schema.testCases.title, 'pays'));
    expect(testCase).toMatchObject({ tags: ['checkout'], locks: ['payments-db'], owner: 'team-pay' });
    const [imported] = await db
      .select()
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, result.runId));
    expect(imported!.createdAt.getTime()).toBe(attemptStart);
  });

  test('an archive newer than every stored run updates the tests it declares', async () => {
    await db
      .insert(schema.testRuns)
      .values({ id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-09-01T10:00:00Z') });
    await persistRunCases(db as never, 1, 1, [
      { title: 'pays', filePath: 'tests/checkout.spec.ts', status: 'passed', tags: ['checkout'] },
    ] as never);
    const fresh = execution('pays', 'pays.png');
    fresh.case = { ...fresh.case, tags: ['checkout', 'smoke'] };

    await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: report([fresh]),
      readEntry,
      importHash: 'e'.repeat(64),
      source: 'report.zip',
    });

    const [testCase] = await db.select().from(schema.testCases).where(eq(schema.testCases.title, 'pays'));
    expect(testCase!.tags).toEqual(['checkout', 'smoke']);
  });

  test('an archive older than the newest run leaves a snoozed cluster asleep; a newer one wakes it', async () => {
    const error = 'Error: locator.click: Timeout 5000ms exceeded.\n\n    at /ci/tests/checkout.spec.ts:8:3';
    await db
      .insert(schema.testRuns)
      .values({ id: 1, projectId: 1, status: 'failed', startTime: new Date('2026-09-15T10:00:00Z') });
    await persistRunCases(db as never, 1, 1, [
      { title: 'pays', filePath: 'tests/checkout.spec.ts', status: 'failed', error },
    ] as never);
    await db.update(schema.failureClusters).set({ snoozedUntil: new Date(8.64e15), snoozeMode: 'until-recurs' });
    const failing = (title: string) => {
      const entry = execution(title, `${title}.png`);
      entry.case = { ...entry.case, status: 'failed', error };
      return entry;
    };
    const snoozed = async () => (await db.select().from(schema.failureClusters))[0]!.snoozedUntil;

    await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: { ...report([failing('pays')]), startTime: new Date('2026-09-01T10:00:00Z') },
      readEntry,
      importHash: 'f'.repeat(64),
      source: 'old-report.zip',
    });
    expect(await snoozed()).not.toBeNull();

    await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: report([failing('pays')]),
      readEntry,
      importHash: '9'.repeat(64),
      source: 'new-report.zip',
    });
    expect(await snoozed()).toBeNull();
  });

  test('links each file to the execution of its own case when a repeated case is deduplicated', async () => {
    const result = await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: report([
        execution('adds to cart', 'cart.png'),
        execution('adds to cart', 'cart-again.png'),
        execution('pays', 'pays.png'),
      ]),
      readEntry,
      importHash: 'a'.repeat(64),
      source: 'report.zip',
    });

    const executions = await db
      .select({ id: schema.testRunsCases.id, title: schema.testCases.title })
      .from(schema.testRunsCases)
      .innerJoin(schema.testCases, eq(schema.testCases.id, schema.testRunsCases.testCaseId));
    const idOf = (title: string) => executions.find((e) => e.title === title)!.id;
    const linked = await db.select().from(schema.files);

    expect(result.attachmentCount).toBe(2);
    expect(linked.map((f) => [f.testRunsCaseId, f.path]).sort()).toEqual(
      [
        [idOf('adds to cart'), 'stored/resources/cart.png'],
        [idOf('pays'), 'stored/resources/pays.png'],
      ].sort(),
    );
  });
});

describe('a failed import', () => {
  const blobInput = (cases: ImportedRunCase[]) => ({
    projectId: 1,
    parsed: report(cases),
    readEntry,
    importHash: 'b'.repeat(64),
    source: 'report.zip',
  });

  test('leaves no run behind, so the retry imports instead of reporting a duplicate', async () => {
    await expect(
      importBlobReportRun(db as never, port(failingPersist), blobInput([execution('pays', 'pays.png')])),
    ).rejects.toThrow('SQLITE_BUSY');

    expect(await db.select().from(schema.testRuns)).toEqual([]);
    expect(await findImportedRun(db as never, 1, 'b'.repeat(64))).toBeNull();

    const retry = await importBlobReportRun(db as never, port(), blobInput([execution('pays', 'pays.png')]));
    expect(retry.status).toBe('imported');
  });

  test('removes the executions and files it already wrote', async () => {
    let stored = 0;
    const failsOnSecondFile: Partial<Port> = {
      storeFile: async ({ entryName }) => {
        if (++stored > 1) throw new Error('disk full');
        return { path: `stored/${entryName}`, size: 1 };
      },
    };

    await expect(
      importBlobReportRun(
        db as never,
        port(failsOnSecondFile),
        blobInput([execution('adds to cart', 'cart.png'), execution('pays', 'pays.png')]),
      ),
    ).rejects.toThrow('disk full');

    expect(await db.select().from(schema.testRuns)).toEqual([]);
    expect(await db.select().from(schema.testRunsCases)).toEqual([]);
    expect(await db.select().from(schema.files)).toEqual([]);
  });

  test('of a single trace leaves no run keyed by its hash', async () => {
    await expect(importTraceRun(db as never, port(failingPersist), traceInput())).rejects.toThrow('SQLITE_BUSY');

    expect(await db.select().from(schema.testRuns)).toEqual([]);
    const retry = await importTraceRun(db as never, port(), traceInput());
    expect(retry.status).toBe('imported');
  });

  test('of a trace joining an existing group run keeps that run', async () => {
    const group = 'd'.repeat(64);
    await importTraceRun(db as never, port(), { ...traceInput(group), parsed: trace('adds to cart') });

    await expect(
      importTraceRun(db as never, port(failingPersist), { ...traceInput(group), importHash: 'e'.repeat(64) }),
    ).rejects.toThrow('SQLITE_BUSY');

    const runs = await db.select().from(schema.testRuns);
    expect(runs.map((r) => r.importHash)).toEqual([group]);
    expect(await db.select().from(schema.testRunsCases)).toHaveLength(1);
  });
});

describe('importTraceRun', () => {
  test("dates the execution from the trace's start and leaves a newer run's metadata alone", async () => {
    await db
      .insert(schema.testRuns)
      .values({ id: 1, projectId: 1, status: 'passed', startTime: new Date('2026-10-01T10:00:00Z') });
    await persistRunCases(db as never, 1, 1, [
      { title: 'pays', filePath: 'checkout.spec.ts', status: 'passed', tags: ['checkout'] },
    ] as never);
    const input = traceInput();
    input.parsed.case = { ...input.parsed.case, tags: ['legacy'] } as never;

    const result = await importTraceRun(db as never, port(), input);

    const [imported] = await db
      .select()
      .from(schema.testRunsCases)
      .where(eq(schema.testRunsCases.testRunId, result.runId));
    expect(imported!.createdAt.getTime()).toBe(input.parsed.startedAt);
    const [testCase] = await db.select().from(schema.testCases).where(eq(schema.testCases.title, 'pays'));
    expect(testCase!.tags).toEqual(['checkout']);
  });
  test("stores the trace's attachments with its execution, as a blob report's are", async () => {
    const input = {
      ...traceInput(),
      parsed: {
        ...trace('attaches'),
        attachments: [
          { name: 'form-state', contentType: 'text/plain', entry: `attachments/${'a'.repeat(40)}` },
          { name: 'missing', contentType: 'text/plain', entry: `attachments/${'b'.repeat(40)}` },
        ],
      },
      importHash: 'd'.repeat(64),
      readEntry: async (name: string) => (name.includes('a'.repeat(40)) ? new TextEncoder().encode('state') : null),
    };

    const result = await importTraceRun(db as never, port(), input);

    expect(result.attachmentCount).toBe(1);
    const stored = await db.select().from(schema.files).where(eq(schema.files.testRunId, result.runId));
    expect(stored.map((f) => [f.type, f.subtype, f.label]).sort()).toEqual([
      ['attachment', 'form-state', 'text/plain'],
      ['trace', null, null],
    ]);
  });
});

describe('the evidence and counters of an import', () => {
  test('reads the error context Playwright attached as `_error-context-<n>` before 1.53', async () => {
    const contexts: string[] = [];
    const failing: ImportedRunCase = {
      case: {
        title: 'pays',
        filePath: 'tests/checkout.spec.ts',
        status: 'failed',
        error: 'Error: boom',
        line: 10,
        column: 5,
        browser: 'chromium',
      },
      traces: [],
      attachments: [{ entry: 'resources/context.markdown', name: '_error-context-0', contentType: 'text/markdown' }],
    };

    await importBlobReportRun(
      db as never,
      port({
        parseErrorContext: (markdown) => {
          contexts.push(markdown);
          return { ariaSnapshot: null, testSource: null };
        },
      }),
      { projectId: 1, parsed: report([failing]), readEntry, importHash: 'f'.repeat(64), source: 'report.zip' },
    );

    expect(contexts).toEqual(['resources/context.markdown']);
  });

  test.each([
    ['fits an index entry, its long title kept whole', 'tests/checkout.spec.ts', ['checkout'], 25],
    [
      'is too long for one, its long names shortened',
      `tests/${'checkout/'.repeat(120)}pay.spec.ts`,
      Array.from({ length: 40 }, (_, i) => `when the cart holds ${i} items`),
      30,
    ],
  ])('a group of traces counts the attempts of a test whose identity %s', async (_shape, filePath, suitePath, n) => {
    const title = `pays ${'with every line item and its discount '.repeat(n)}`;
    const attempt = (importHash: string, status: string) => ({
      ...traceInput('8'.repeat(64)),
      importHash,
      parsed: {
        ...trace(title),
        rawFilePath: filePath,
        attachments: [],
        case: { ...trace(title).case, filePath, suitePath, status, browser: 'chromium' },
      },
    });

    await importTraceRun(db as never, port(), attempt('4'.repeat(64), 'failed'));
    await importTraceRun(db as never, port(), attempt('5'.repeat(64), 'passed'));

    const executions = await db
      .select({ retries: schema.testRunsCases.retries })
      .from(schema.testRunsCases)
      .orderBy(schema.testRunsCases.id);
    expect(executions).toEqual([{ retries: 0 }, { retries: 1 }]);
  });

  test('a group of traces counts each test once, by its last attempt in its own browser', async () => {
    const group = '9'.repeat(64);
    const attempt = (importHash: string, status: string, browser: string) => ({
      ...traceInput(group),
      importHash,
      parsed: { ...trace('pays'), case: { ...trace('pays').case, status, browser } },
    });

    await importTraceRun(db as never, port(), attempt('1'.repeat(64), 'failed', 'chromium'));
    await importTraceRun(db as never, port(), attempt('2'.repeat(64), 'passed', 'chromium'));
    const result = await importTraceRun(db as never, port(), attempt('3'.repeat(64), 'passed', 'firefox'));

    const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, result.runId));
    expect(run).toMatchObject({ status: 'passed', totalTests: 2, passedTests: 2, failedTests: 0, flakyTests: 1 });
    const executions = await db
      .select({ browserName: schema.testRunsCases.browserName, retries: schema.testRunsCases.retries })
      .from(schema.testRunsCases)
      .orderBy(schema.testRunsCases.id);
    expect(executions).toEqual([
      { browserName: 'chromium', retries: 0 },
      { browserName: 'chromium', retries: 1 },
      { browserName: 'firefox', retries: 0 },
    ]);
  });

  test("a trace's retry carries the history of the run's attempts, which a test's pages read its flakiness from", async () => {
    const attempt = (group: string, importHash: string, title: string, status: string) => ({
      ...traceInput(group),
      importHash,
      parsed: { ...trace(title), case: { ...trace(title).case, status, browser: 'chromium' } },
    });
    // "pays" passed again on its retry; "refunds" failed, then passed.
    await importTraceRun(db as never, port(), attempt('a'.repeat(64), '1'.repeat(64), 'pays', 'passed'));
    await importTraceRun(db as never, port(), attempt('a'.repeat(64), '2'.repeat(64), 'pays', 'passed'));
    await importTraceRun(db as never, port(), attempt('b'.repeat(64), '3'.repeat(64), 'refunds', 'failed'));
    await importTraceRun(db as never, port(), attempt('b'.repeat(64), '4'.repeat(64), 'refunds', 'passed'));

    const executions = await db
      .select({ retries: schema.testRunsCases.retries, attempts: schema.testRunsCases.attempts })
      .from(schema.testRunsCases)
      .orderBy(schema.testRunsCases.id);
    expect(executions.map((row) => row.attempts)).toMatchObject([
      [{ retry: 0, status: 'passed' }],
      [
        { retry: 0, status: 'passed' },
        { retry: 1, status: 'passed' },
      ],
      [{ retry: 0, status: 'failed' }],
      [
        { retry: 0, status: 'failed' },
        { retry: 1, status: 'passed' },
      ],
    ]);

    const cases = await db.select({ id: schema.testCases.id, title: schema.testCases.title }).from(schema.testCases);
    const catalog = await getProjectTestCases(db as never, 1);
    const selection = await loadSelectionCatalog(db as never, 1);
    for (const [title, flaky] of [
      ['pays', false],
      ['refunds', true],
    ] as const) {
      const id = cases.find((c) => c.title === title)!.id;
      const runs = flaky ? 1 : 0;
      expect(await getTestCase(db as never, id), title).toMatchObject({ flakyRuns: runs, recentFlakyRuns: runs });
      expect(
        catalog.items.find((t: any) => t.id === id),
        title,
      ).toMatchObject({ status: flaky ? 'flaky' : 'passed', flakyRuns: runs });
      expect(
        selection.find((t) => t.id === id),
        title,
      ).toMatchObject({ flaky });
    }
  });
});

describe('the duration of an imported run', () => {
  const MAX_RUN_DURATION_MS = 2_147_483_647;
  const runOf = async (runId: number) =>
    (await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, runId)))[0]!;

  test.each([
    ['past the duration column', 3_000_000_000, MAX_RUN_DURATION_MS],
    ['negative', -5000, 0],
  ])("holds a blob's run duration %s within the column", async (_kind, duration, stored) => {
    const result = await importBlobReportRun(db as never, port(), {
      projectId: 1,
      parsed: { ...report([execution('pays', 'pays.png')]), duration },
      readEntry,
      importHash: 'd'.repeat(64),
      source: 'report.zip',
    });

    expect((await runOf(result.runId)).duration).toBe(stored);
  });

  test('holds the span of a group of traces recorded a month apart within the column', async () => {
    const group = '8'.repeat(64);
    const at = (importHash: string, title: string, startedAt: string) => ({
      ...traceInput(group),
      importHash,
      parsed: {
        ...trace(title),
        case: { ...trace(title).case, startedAt: Date.parse(startedAt), duration: 500 },
        startedAt: Date.parse(startedAt),
      },
    });

    await importTraceRun(db as never, port(), at('4'.repeat(64), 'pays', '2026-09-01T10:00:00Z'));
    const result = await importTraceRun(db as never, port(), at('5'.repeat(64), 'refunds', '2026-10-01T10:00:00Z'));

    expect(await runOf(result.runId)).toMatchObject({ totalTests: 2, duration: MAX_RUN_DURATION_MS });
  });
});
