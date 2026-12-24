import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq, sql } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

/**
 * Fix verification against an in-memory SQLite database: the verdict, the
 * triage-status transitions it drives, the system lines it appends to the
 * triage note, and the notifications it emits. SCM is mocked so the diff can
 * corroborate (or not) the diagnosis without a network.
 */

const emitted: Array<{ event: string; payload: Record<string, unknown> }> = [];
vi.mock('../../server/utils/notifications/emit', () => ({
  emitNotification: async (_db: unknown, event: string, payload: Record<string, unknown>) => {
    emitted.push({ event, payload });
  },
}));

let changedFiles: string[] = [];
let changedCommits: Array<{ sha: string; message: string; fullMessage?: string }> = [];
let commitAuthor: { name: string; email: string } | null = null;
// The repository's files at the run's commit, by repo-relative path.
let filesAtRef: Record<string, string> = {};
// What happens while the commits are fetched: a person's triage, made meanwhile.
let whileFetching: (() => Promise<void>) | null = null;
vi.mock('../../server/utils/scm', () => ({
  createScmProvider: async () => ({
    fetchChanges: async () => {
      await whileFetching?.();
      return { commits: changedCommits, files: changedFiles.map((filename) => ({ filename })) };
    },
    getCommitAuthor: async () => commitAuthor,
    getDefaultBranch: async () => 'main',
    fetchFileAtRef: async (path: string) =>
      path in filesAtRef ? { path, content: filesAtRef[path]!, truncated: false } : null,
  }),
}));

// What a ticket would hear about a landed fix.
const ticketFacts: Array<{ clusterId: number; runId: number; commit: string | null; verification: string }> = [];
vi.mock('../../server/utils/integrations/policies', async (original) => ({
  ...(await original<typeof import('../../server/utils/integrations/policies')>()),
  enqueueFixPolicies: async (_db: unknown, facts: (typeof ticketFacts)[number]) => {
    ticketFacts.push(facts);
  },
}));

// The schema barrel (server/database/schema.ts) picks the PostgreSQL schema at
// import time when PIWI_DATABASE_URL is set, so clear it before the module
// under test (which imports the barrel) is loaded.
delete process.env.PIWI_DATABASE_URL;
const { verifyClusterFixes, classifyQuietRun, classifyFailingRun, healKeysFromCommits } =
  await import('../../server/utils/fix-verification');
const { getClusterPatchFacts, getFailureCluster } = await import('../../shared/handlers/failure-clusters');

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;
let runSeq = 0;
let clusterSeq = 0;

const REMOTE = 'https://github.com/acme/shop.git';

async function insertRun(
  status: 'passed' | 'failed',
  commit: string,
  opts: {
    isFullRun?: boolean;
    branch?: string;
    origin?: string;
    startedHoursBefore?: number;
    configuredProjects?: string[];
  } = {},
) {
  const id = ++runSeq;
  const branch = opts.branch ?? 'main';
  await db.insert(schema.testRuns).values({
    id,
    projectId: 1,
    status,
    // Each run starts an hour after the one before it, unless it started earlier and finished late.
    startTime: new Date(Date.UTC(2026, 0, 1) + (id - (opts.startedHoursBefore ?? 0)) * 3_600_000),
    isFullRun: opts.isFullRun === false ? 0 : 1,
    ...(opts.origin ? { origin: opts.origin } : {}),
    environment: 'staging',
    branch,
    commit,
    metadata: {
      scm: { commit, remoteUrl: REMOTE, branch },
      ...(opts.origin ? { piwiOrigin: { kind: opts.origin } } : {}),
      ...(opts.configuredProjects
        ? { htmlReport: { projects: opts.configuredProjects.map((name) => ({ name, use: { browserName: name } })) } }
        : {}),
    },
  });
  return id;
}

async function insertCluster(opts: { status?: string; triageNote?: string | null; firstSeenRunId: number }) {
  const id = ++clusterSeq;
  await db.insert(schema.failureClusters).values({
    id,
    projectId: 1,
    fingerprint: `fp-${id}`,
    signature: `Error: card declined ${id}`,
    errorType: 'unknown',
    firstSeenRunId: opts.firstSeenRunId,
    lastSeenRunId: opts.firstSeenRunId,
    status: opts.status ?? 'open',
    triageNote: opts.triageNote ?? null,
  });
  return id;
}

async function insertCase(
  runId: number,
  status: 'passed' | 'failed',
  clusterId: number | null,
  testCaseId = 1,
  browserName: string | null = null,
) {
  await db
    .insert(schema.testRunsCases)
    .values({ testRunId: runId, testCaseId, status, failureClusterId: clusterId, browserName });
}

async function markSeen(clusterId: number, runId: number) {
  await db.update(schema.failureClusters).set({ lastSeenRunId: runId }).where(eq(schema.failureClusters.id, clusterId));
}

/**
 * A completed cluster diagnosis whose patch changes the line `a` into `b` in
 * `file`, with the validation it stored when it was made, if any.
 */
async function insertDiagnosis(clusterId: number, file: string, opts: { validated?: 'applies' } = {}) {
  await db.insert(schema.failureDiagnoses).values({
    clusterId,
    scope: 'cluster',
    status: 'completed',
    details: {
      suggestedFix: { patch: `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n` },
      ...(opts.validated
        ? { patchValidation: { status: opts.validated, filesChecked: 1, filesInPatch: 1, errors: [] } }
        : {}),
    },
  });
}

async function cluster(id: number) {
  const [row] = await db.select().from(schema.failureClusters).where(eq(schema.failureClusters.id, id));
  return row!;
}

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'shop', label: 'Shop' });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, filePath: 'tests/checkout.spec.ts', title: 'pays' },
    { id: 2, projectId: 1, filePath: 'tests/checkout.spec.ts', title: 'refunds' },
  ]);
});

beforeEach(() => {
  emitted.length = 0;
  ticketFacts.length = 0;
  changedFiles = [];
  changedCommits = [];
  commitAuthor = null;
  filesAtRef = {};
  whileFetching = null;
});

describe('verifyClusterFixes — status transitions', () => {
  test('a diagnosis-verified fix resolves an open cluster, notes why, and emits cluster.fixed', async () => {
    const failing = await insertRun('failed', 'aaa111');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['src/checkout.ts'];

    const green = await insertRun('passed', 'bbb222');
    await insertCase(green, 'passed', null);

    const fixed = await verifyClusterFixes(db, green);
    expect(fixed.map((f) => [f.clusterId, f.verification])).toEqual([[clusterId, 'diagnosis-verified']]);

    const row = await cluster(clusterId);
    expect(row.fixVerification).toBe('diagnosis-verified');
    expect(row.fixLandedRunId).toBe(green);
    expect(row.status).toBe('resolved');
    expect(row.triageNote).toBe(`Resolved automatically: diagnosis verified in run #${green}`);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.event).toBe('cluster.fixed');
    expect(emitted[0]!.payload).toMatchObject({
      clusterId,
      projectId: 1,
      projectName: 'Shop',
      runId: green,
      branch: 'main',
      environment: 'staging',
      verification: 'diagnosis-verified',
      commit: 'bbb222',
      resolved: true,
      testCount: 1,
    });
  });

  test('a stopped-failing fix leaves the triage status alone but still emits cluster.fixed', async () => {
    const failing = await insertRun('failed', 'ccc333');
    const clusterId = await insertCluster({ firstSeenRunId: failing, triageNote: 'Looking into it' });
    await insertCase(failing, 'failed', clusterId);
    // The diagnosis names a file the fixing commit did not touch.
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['README.md'];

    const green = await insertRun('passed', 'ddd444');
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);

    const row = await cluster(clusterId);
    expect(row.fixVerification).toBe('stopped-failing');
    expect(row.status).toBe('open');
    expect(row.triageNote).toBe('Looking into it');
    expect(emitted.map((e) => e.event)).toEqual(['cluster.fixed']);
    expect(emitted[0]!.payload).toMatchObject({ verification: 'stopped-failing', resolved: false });
  });

  test('a diagnosis-verified fix never touches an ignored cluster', async () => {
    const failing = await insertRun('failed', 'eee555');
    const clusterId = await insertCluster({ firstSeenRunId: failing, status: 'ignored', triageNote: 'Known, ignore' });
    await insertCase(failing, 'failed', clusterId);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['src/checkout.ts'];

    const green = await insertRun('passed', 'fff666');
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);

    const row = await cluster(clusterId);
    expect(row.fixVerification).toBe('diagnosis-verified');
    expect(row.status).toBe('ignored');
    expect(row.triageNote).toBe('Known, ignore');
    expect(emitted[0]!.payload).toMatchObject({ resolved: false });
  });

  test('a regression reopens a resolved cluster with a note and emits cluster.regressed', async () => {
    const failing = await insertRun('failed', '111aaa');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['src/checkout.ts'];

    const green = await insertRun('passed', '222bbb');
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);
    expect((await cluster(clusterId)).status).toBe('resolved');
    emitted.length = 0;

    const red = await insertRun('failed', '333ccc');
    await insertCase(red, 'failed', clusterId);
    await markSeen(clusterId, red);
    const fixed = await verifyClusterFixes(db, red);
    expect(fixed).toEqual([]);

    const row = await cluster(clusterId);
    expect(row.fixVerification).toBe('regressed');
    expect(row.status).toBe('open');
    expect(row.triageNote).toBe(
      `Resolved automatically: diagnosis verified in run #${green}\nReopened automatically: regressed in run #${red}`,
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.event).toBe('cluster.regressed');
    expect(emitted[0]!.payload).toMatchObject({
      clusterId,
      projectName: 'Shop',
      runId: red,
      branch: 'main',
      environment: 'staging',
      fixLandedRunId: green,
      reopened: true,
    });
  });

  test('a regression on a cluster that was still open only records the verdict', async () => {
    const failing = await insertRun('failed', '444ddd');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    changedFiles = [];

    const green = await insertRun('passed', '555eee');
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);
    expect((await cluster(clusterId)).status).toBe('open');
    emitted.length = 0;

    const red = await insertRun('failed', '666fff');
    await insertCase(red, 'failed', clusterId);
    await markSeen(clusterId, red);
    await verifyClusterFixes(db, red);

    const row = await cluster(clusterId);
    expect(row.fixVerification).toBe('regressed');
    expect(row.status).toBe('open');
    expect(row.triageNote).toBeNull();
    expect(emitted.map((e) => e.event)).toEqual(['cluster.regressed']);
    expect(emitted[0]!.payload).toMatchObject({ reopened: false });
  });

  test('a partial run that covers every affected test records the fix', async () => {
    // Cluster on test case 2 so it does not collide with the many case-1
    // clusters this serial suite accumulates.
    const failing = await insertRun('failed', '777aaa');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);

    // A filtered re-run of exactly the affected test, passing, is enough.
    const partial = await insertRun('passed', '888bbb', { isFullRun: false });
    await insertCase(partial, 'passed', null, 2);

    const fixed = await verifyClusterFixes(db, partial);
    expect(fixed.some((f) => f.clusterId === clusterId)).toBe(true);
    expect((await cluster(clusterId)).fixLandedRunId).toBe(partial);
  });

  test('a partial run that misses an affected test records nothing', async () => {
    const failing = await insertRun('failed', '999aaa');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    // The cluster covers two tests (1 and 2).
    await insertCase(failing, 'failed', clusterId, 1);
    await insertCase(failing, 'failed', clusterId, 2);

    // A filtered run that ran only one of them proves nothing: the other was
    // never shown to pass.
    const partial = await insertRun('passed', '999bbb', { isFullRun: false });
    await insertCase(partial, 'passed', null, 1);

    const fixed = await verifyClusterFixes(db, partial);
    expect(fixed.some((f) => f.clusterId === clusterId)).toBe(false);
    expect((await cluster(clusterId)).fixLandedRunId).toBeNull();
  });

  test('cluster.fixed carries the author of an identified fix on the payload', async () => {
    const failing = await insertRun('failed', 'a10aaa');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    await insertDiagnosis(clusterId, 'src/refunds.ts');
    changedFiles = ['src/refunds.ts'];
    commitAuthor = { name: 'Ada Lovelace', email: 'ada@example.com' };

    const green = await insertRun('passed', 'a10bbb');
    await insertCase(green, 'passed', null, 2);
    await verifyClusterFixes(db, green);

    const mine = emitted.find((e) => (e.payload as { clusterId?: number }).clusterId === clusterId);
    expect(mine?.event).toBe('cluster.fixed');
    expect(mine?.payload).toMatchObject({ fixAuthor: { name: 'Ada Lovelace', email: 'ada@example.com' } });
  });
});

describe('verifyClusterFixes — a cluster that cannot be verified', () => {
  test('leaves the other clusters of the run verified', async () => {
    const failing = await insertRun('failed', 'eee555');
    const broken = await insertCluster({ firstSeenRunId: failing });
    const healthy = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', broken, 1);
    await insertCase(failing, 'failed', healthy, 2);
    // The database refuses the broken cluster's write, as PostgreSQL refused a time to resolution past int4.
    await db.run(
      sql.raw(
        `create trigger refuse_fix_${broken} before update of fix_landed_run_id on failure_clusters ` +
          `when new.id = ${broken} begin select raise(abort, 'integer out of range'); end`,
      ),
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const green = await insertRun('passed', 'fff666');
      await insertCase(green, 'passed', null, 1);
      await insertCase(green, 'passed', null, 2);

      const fixed = (await verifyClusterFixes(db, green)).map((f) => f.clusterId);
      expect(fixed).toContain(healthy);
      expect(fixed).not.toContain(broken);
      expect((await cluster(healthy)).fixLandedRunId).toBe(green);
      expect((await cluster(broken)).fixLandedRunId).toBeNull();
      expect(emitted.filter((e) => e.event === 'cluster.fixed').map((e) => e.payload.clusterId)).toContain(healthy);
    } finally {
      vi.mocked(console.error).mockRestore();
      await db.run(sql.raw(`drop trigger refuse_fix_${broken}`));
      // The tests below share the database: the broken cluster must not wait for their runs.
      await db.delete(schema.testRunsCases).where(eq(schema.testRunsCases.failureClusterId, broken));
      await db.delete(schema.failureClusters).where(eq(schema.failureClusters.id, broken));
    }
  });
});

describe('classifyQuietRun', () => {
  const base = { runBranch: 'main', runCommit: 'b', failedBranch: 'main', failedCommit: 'a', defaultBranch: 'main' };

  test('a new commit on the failing branch is a fix', () => {
    expect(classifyQuietRun(base)).toBe('fix');
  });

  test('the failing commit is flake evidence, whatever the branch', () => {
    expect(classifyQuietRun({ ...base, runCommit: 'a' })).toBe('same-commit');
  });

  test('another branch counts only when it is the default branch', () => {
    expect(classifyQuietRun({ ...base, runBranch: 'feature/x' })).toBe('other-branch');
    expect(classifyQuietRun({ ...base, failedBranch: 'feature/x' })).toBe('fix');
    expect(classifyQuietRun({ ...base, runBranch: null })).toBe('other-branch');
  });

  test('unknown commits and branches on both sides are not compared', () => {
    expect(classifyQuietRun({ ...base, runCommit: null })).toBe('fix');
    expect(classifyQuietRun({ ...base, runBranch: null, failedBranch: null, defaultBranch: null })).toBe('fix');
  });
});

describe('verifyClusterFixes — Playwright projects', () => {
  const landedIn = async (clusterId: number) => (await cluster(clusterId)).fixLandedRunId;

  test('a run of another project records nothing; a pass in the project it failed in records the fix', async () => {
    const failing = await insertRun('failed', 'e0e0001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');
    await insertCase(failing, 'passed', null, 2, 'chromium');

    const chromiumJob = await insertRun('passed', 'e0e0002', { isFullRun: false });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBeNull();
    expect(emitted.filter((e) => e.event === 'cluster.fixed' && e.payload.clusterId === clusterId)).toEqual([]);

    const webkitJob = await insertRun('passed', 'e0e0002', { isFullRun: false });
    await insertCase(webkitJob, 'passed', null, 2, 'webkit');
    await verifyClusterFixes(db, webkitJob);
    expect(await landedIn(clusterId)).toBe(webkitJob);
  });

  test('one CI job per project: the job of the project the test last failed in records the fix', async () => {
    const chromiumFailing = await insertRun('failed', 'e3e3001', { isFullRun: false });
    const clusterId = await insertCluster({ firstSeenRunId: chromiumFailing });
    await insertCase(chromiumFailing, 'failed', clusterId, 2, 'chromium');
    const webkitFailing = await insertRun('failed', 'e3e3001', { isFullRun: false });
    await insertCase(webkitFailing, 'failed', clusterId, 2, 'webkit');
    await markSeen(clusterId, webkitFailing);

    const chromiumJob = await insertRun('passed', 'e3e3002', { isFullRun: false });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBeNull();

    const webkitJob = await insertRun('passed', 'e3e3002', { isFullRun: false });
    await insertCase(webkitJob, 'passed', null, 2, 'webkit');
    await verifyClusterFixes(db, webkitJob);
    expect(await landedIn(clusterId)).toBe(webkitJob);
  });

  test('one CI job per project: a job that ran every test records the fix of tests that failed in different jobs', async () => {
    const chromiumFailing = await insertRun('failed', 'e8e8001', { isFullRun: false });
    const clusterId = await insertCluster({ firstSeenRunId: chromiumFailing });
    await insertCase(chromiumFailing, 'failed', clusterId, 1, 'chromium');
    await insertCase(chromiumFailing, 'passed', null, 2, 'chromium');
    const webkitFailing = await insertRun('failed', 'e8e8001', { isFullRun: false });
    await insertCase(webkitFailing, 'passed', null, 1, 'webkit');
    await insertCase(webkitFailing, 'failed', clusterId, 2, 'webkit');
    await markSeen(clusterId, webkitFailing);

    const chromiumJob = await insertRun('passed', 'e8e8002', { isFullRun: false });
    await insertCase(chromiumJob, 'passed', null, 1, 'chromium');
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBe(chromiumJob);
  });

  test('a project the test failed in before its latest failing run says nothing', async () => {
    const chromiumFailing = await insertRun('failed', 'e6e6001');
    const clusterId = await insertCluster({ firstSeenRunId: chromiumFailing });
    await insertCase(chromiumFailing, 'failed', clusterId, 2, 'chromium');
    const webkitFailing = await insertRun('failed', 'e6e6002');
    await insertCase(webkitFailing, 'passed', null, 2, 'chromium');
    await insertCase(webkitFailing, 'failed', clusterId, 2, 'webkit');
    await markSeen(clusterId, webkitFailing);

    const chromiumJob = await insertRun('passed', 'e6e6003', { isFullRun: false });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBeNull();
  });

  test('a reproduction of one project does not narrow the projects a fix must pass in', async () => {
    const failing = await insertRun('failed', 'e9e9001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'passed', null, 2, 'chromium');
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');
    const reproduction = await insertRun('failed', 'e9e9001', { isFullRun: false, origin: 'reproduce' });
    await insertCase(reproduction, 'failed', clusterId, 2, 'chromium');

    const chromiumJob = await insertRun('passed', 'e9e9002', { isFullRun: false });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBeNull();
  });

  test('a project where the test was skipped says nothing', async () => {
    const failing = await insertRun('failed', 'e7e7001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'chromium');
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');

    const green = await insertRun('passed', 'e7e7002');
    await insertCase(green, 'passed', null, 2, 'chromium');
    await db
      .insert(schema.testRunsCases)
      .values({ testRunId: green, testCaseId: 2, status: 'skipped', browserName: 'webkit' });
    await verifyClusterFixes(db, green);
    expect(await landedIn(clusterId)).toBe(green);
  });

  test('a project the test failed in that no longer runs says nothing', async () => {
    const failing = await insertRun('failed', 'e4e4001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'chromium');
    await insertCase(failing, 'failed', clusterId, 2, 'firefox');

    const green = await insertRun('passed', 'e4e4002');
    await insertCase(green, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, green);
    expect(await landedIn(clusterId)).toBe(green);
  });

  test('a failed repetition in the project it failed in records nothing', async () => {
    const failing = await insertRun('failed', 'e5e5001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');

    // `--repeat-each=2`: the first repetition passed, the second failed with another error.
    const repeated = await insertRun('failed', 'e5e5002');
    await db.insert(schema.testRunsCases).values([
      { testRunId: repeated, testCaseId: 2, status: 'passed', browserName: 'webkit', repeatEachIndex: 0 },
      { testRunId: repeated, testCaseId: 2, status: 'failed', browserName: 'webkit', repeatEachIndex: 1 },
    ]);
    await verifyClusterFixes(db, repeated);
    expect(await landedIn(clusterId)).toBeNull();
  });

  test('a pass at the failing commit in another project is no flake evidence', async () => {
    const failing = await insertRun('failed', 'e1e1001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');

    const chromiumJob = await insertRun('passed', 'e1e1001', { isFullRun: false });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect((await cluster(clusterId)).flakeEvidenceRunId).toBeNull();

    const webkitRerun = await insertRun('passed', 'e1e1001', { isFullRun: false });
    await insertCase(webkitRerun, 'passed', null, 2, 'webkit');
    await verifyClusterFixes(db, webkitRerun);
    expect((await cluster(clusterId)).flakeEvidenceRunId).toBe(webkitRerun);
  });

  test('a failure whose project is unknown is answered by a pass in any project', async () => {
    const failing = await insertRun('failed', 'e2e2001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, null);

    const green = await insertRun('passed', 'e2e2002');
    await insertCase(green, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, green);
    expect(await landedIn(clusterId)).toBe(green);
  });

  test('a project the config no longer lists is answered by a pass in any project', async () => {
    const failing = await insertRun('failed', 'eaea001', { configuredProjects: ['chromium', 'webkit'] });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');
    await insertCase(failing, 'passed', null, 2, 'chromium');

    const green = await insertRun('passed', 'eaea002', { configuredProjects: ['chromium'] });
    await insertCase(green, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, green);
    expect(await landedIn(clusterId)).toBe(green);
  });

  test('a project the config still lists but the run left out records nothing', async () => {
    const failing = await insertRun('failed', 'ebeb001', {
      isFullRun: false,
      configuredProjects: ['chromium', 'webkit'],
    });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');

    const chromiumJob = await insertRun('passed', 'ebeb002', {
      isFullRun: false,
      configuredProjects: ['chromium', 'webkit'],
    });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBeNull();
  });

  test('a project the config no longer lists does not excuse one it still lists', async () => {
    const failing = await insertRun('failed', 'eded001', { configuredProjects: ['chromium', 'firefox', 'webkit'] });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');
    await insertCase(failing, 'failed', clusterId, 2, 'firefox');

    const chromiumJob = await insertRun('passed', 'eded002', {
      isFullRun: false,
      configuredProjects: ['chromium', 'firefox'],
    });
    await insertCase(chromiumJob, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, chromiumJob);
    expect(await landedIn(clusterId)).toBeNull();

    const firefoxJob = await insertRun('passed', 'eded002', {
      isFullRun: false,
      configuredProjects: ['chromium', 'firefox'],
    });
    await insertCase(firefoxJob, 'passed', null, 2, 'firefox');
    await verifyClusterFixes(db, firefoxJob);
    expect(await landedIn(clusterId)).toBe(firefoxJob);
  });

  test('a run that lists no configured projects records nothing from another project', async () => {
    const failing = await insertRun('failed', 'ecec001', { configuredProjects: ['chromium', 'webkit'] });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2, 'webkit');

    const green = await insertRun('passed', 'ecec002');
    await insertCase(green, 'passed', null, 2, 'chromium');
    await verifyClusterFixes(db, green);
    expect(await landedIn(clusterId)).toBeNull();
  });
});

describe('verifyClusterFixes — a passing run that proves no fix', () => {
  // Each test follows a test case of its own, which no other cluster holds.
  let testCaseId = 100;
  beforeEach(async () => {
    testCaseId++;
    await db
      .insert(schema.testCases)
      .values({ id: testCaseId, projectId: 1, filePath: 'tests/stock.spec.ts', title: `stock ${testCaseId}` });
  });

  /** A run in which the test failed, then passed on a retry: one row, the result's, in the cluster. */
  async function insertRetryPass(runId: number, clusterId: number | null, browserName: string | null = null) {
    await db.insert(schema.testRunsCases).values({
      testRunId: runId,
      testCaseId,
      status: 'passed',
      retries: 1,
      passedAfterFailure: true,
      failureClusterId: clusterId,
      browserName,
    });
  }

  async function passAt(commit: string) {
    const runId = await insertRun('passed', commit);
    await insertCase(runId, 'passed', null, testCaseId);
    return { runId, fixed: await verifyClusterFixes(db, runId) };
  }

  test('a flaky test that passes once at an unrelated commit records no fix, and names nobody', async () => {
    commitAuthor = { name: 'Bystander', email: 'bystander@example.com' };
    const flaked = await insertRun('passed', 'f1a0001');
    const clusterId = await insertCluster({ firstSeenRunId: flaked });
    await insertRetryPass(flaked, clusterId);

    const { fixed } = await passAt('f1a0002');
    expect(fixed).toEqual([]);

    const again = await insertRun('failed', 'f1a0003');
    await insertCase(again, 'failed', clusterId, testCaseId);
    await markSeen(clusterId, again);
    await verifyClusterFixes(db, again);

    expect(await cluster(clusterId)).toMatchObject({ fixLandedRunId: null, fixCommit: null, fixVerification: null });
    expect(emitted).toEqual([]);
  });

  test('a first pass at an unrelated commit stops the failure, and credits that commit nowhere', async () => {
    commitAuthor = { name: 'Bystander', email: 'bystander@example.com' };
    changedFiles = ['README.md'];
    const failing = await insertRun('failed', 'f240001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, testCaseId);

    const { runId, fixed } = await passAt('f240002');
    expect(fixed.map((f) => f.clusterId)).toEqual([clusterId]);
    expect(await cluster(clusterId)).toMatchObject({
      fixLandedRunId: runId,
      fixCommit: null,
      fixIdentified: false,
      fixVerification: 'stopped-failing',
    });
    const { payload } = emitted.find((e) => e.event === 'cluster.fixed')!;
    expect(payload).toMatchObject({ commit: null, verification: 'stopped-failing' });
    expect(payload.fixAuthor).toBeUndefined();
    expect(ticketFacts).toEqual([expect.objectContaining({ clusterId, commit: null })]);
  });

  test('a branch whose CI splits each commit into many runs reaches the 5 runs of the test', async () => {
    const flaked = await insertRun('passed', 'f250001');
    const clusterId = await insertCluster({ firstSeenRunId: flaked });
    await insertRetryPass(flaked, clusterId);
    for (let commit = 2; commit <= 6; commit++) {
      await passAt(`f25000${commit}`);
      for (let job = 0; job < 12; job++) await insertRun('passed', `f25000${commit}`);
    }
    expect((await cluster(clusterId)).fixVerification).toBe('stopped-failing');
  });

  test('a flaky failure counts as stopped after 5 passing runs in a row, with no commit', async () => {
    commitAuthor = { name: 'Bystander', email: 'bystander@example.com' };
    const flaked = await insertRun('passed', 'f1b0001');
    const clusterId = await insertCluster({ firstSeenRunId: flaked });
    await insertRetryPass(flaked, clusterId);

    // A run at the failing commit, one that left the test out and one on another branch count for nothing.
    await passAt('f1b0001');
    await verifyClusterFixes(db, await insertRun('passed', 'f1b00ff'));
    const elsewhere = await insertRun('passed', 'f1b00fe', { branch: 'feature' });
    await insertCase(elsewhere, 'passed', null, testCaseId);
    const first = (await passAt('f1b0002')).runId;
    for (let i = 3; i <= 5; i++) await passAt(`f1b000${i}`);
    expect((await cluster(clusterId)).fixLandedRunId).toBeNull();

    // The pull request says nothing of it: its change fixed nothing.
    expect((await passAt('f1b0006')).fixed).toEqual([]);
    // The failure stopped in the first of them.
    const row = await cluster(clusterId);
    expect(row).toMatchObject({
      fixLandedRunId: first,
      fixCommit: null,
      fixIdentified: false,
      fixVerification: 'stopped-failing',
      status: 'open',
    });
    expect(row.timeToResolutionMs).toBe((first - flaked) * 3_600_000);
    const event = emitted.find((e) => e.event === 'cluster.fixed')!;
    expect(event.payload).toMatchObject({ commit: null });
    expect(event.payload.fixAuthor).toBeUndefined();
    expect(ticketFacts).toEqual([expect.objectContaining({ clusterId, commit: null, runId: first })]);
  });

  test('a failure of the same test in another cluster, or a pass on a retry, starts the 5 runs again', async () => {
    const flaked = await insertRun('passed', 'f1f0001');
    const clusterId = await insertCluster({ firstSeenRunId: flaked });
    await insertRetryPass(flaked, clusterId);
    for (let i = 2; i <= 5; i++) await passAt(`f1f000${i}`);

    const other = await insertRun('failed', 'f1f0006');
    await insertCase(other, 'failed', await insertCluster({ firstSeenRunId: other }), testCaseId);
    await verifyClusterFixes(db, other);
    for (let i = 1; i <= 4; i++) await passAt(`f1f001${i}`);
    expect((await cluster(clusterId)).fixLandedRunId).toBeNull();

    const retried = await insertRun('passed', 'f1f0015');
    await insertRetryPass(retried, null);
    await verifyClusterFixes(db, retried);
    for (let i = 1; i <= 4; i++) await passAt(`f1f002${i}`);
    expect((await cluster(clusterId)).fixLandedRunId).toBeNull();
    await passAt('f1f0025');
    expect((await cluster(clusterId)).fixVerification).toBe('stopped-failing');
  });

  test('a failure that stops and comes back with no retry is flaky from its return on', async () => {
    commitAuthor = { name: 'Bystander', email: 'bystander@example.com' };
    const failing = await insertRun('failed', 'f200000');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, testCaseId);
    await passAt('f200001');
    emitted.length = 0;

    for (let i = 1; i <= 3; i++) {
      const again = await insertRun('failed', `f20001${i}`);
      await insertCase(again, 'failed', clusterId, testCaseId);
      await markSeen(clusterId, again);
      await verifyClusterFixes(db, again);
      await passAt(`f20002${i}`);
      expect(await cluster(clusterId)).toMatchObject({ fixVerification: 'regressed', fixCommit: null });
    }
    // The first return is news; nothing after it names a commit or writes to an author.
    expect(emitted.map((e) => e.event)).toEqual(['cluster.regressed']);
    expect(emitted[0]!.payload).toMatchObject({ fixIdentified: false });
    expect(emitted[0]!.payload.fixAuthor).toBeUndefined();
  });

  test('a retry pass in another Playwright project says nothing of the failure', async () => {
    const run = await insertRun('failed', 'f210001');
    const broken = await insertCluster({ firstSeenRunId: run });
    const flaky = await insertCluster({ firstSeenRunId: run });
    await insertCase(run, 'failed', broken, testCaseId, 'chromium');
    await insertRetryPass(run, flaky, 'webkit');

    const green = await insertRun('passed', 'f210002');
    await insertCase(green, 'passed', null, testCaseId, 'chromium');
    await insertCase(green, 'passed', null, testCaseId, 'webkit');
    expect((await verifyClusterFixes(db, green)).map((f) => f.clusterId)).toEqual([broken]);
    expect(await cluster(broken)).toMatchObject({ fixLandedRunId: green, fixVerification: 'stopped-failing' });
    expect((await cluster(flaky)).fixLandedRunId).toBeNull();
  });

  test('a flaky failure stops in its own Playwright project, whatever another one does', async () => {
    const flaked = await insertRun('failed', 'f220001');
    const flaky = await insertCluster({ firstSeenRunId: flaked });
    await insertRetryPass(flaked, flaky, 'chromium');
    const broken = await insertCluster({ firstSeenRunId: flaked });
    await insertCase(flaked, 'failed', broken, testCaseId, 'webkit');
    for (let i = 2; i <= 6; i++) {
      const run = await insertRun('failed', `f22000${i}`);
      await insertCase(run, 'passed', null, testCaseId, 'chromium');
      await insertCase(run, 'failed', broken, testCaseId, 'webkit');
      await markSeen(broken, run);
      await verifyClusterFixes(db, run);
    }
    expect((await cluster(flaky)).fixVerification).toBe('stopped-failing');
    expect((await cluster(broken)).fixVerification).toBeNull();
  });

  test('an auto-heal pull request merged for an earlier failure identifies no later fix', async () => {
    const failing = await insertRun('failed', 'f230001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, testCaseId);
    await db.insert(schema.healActions).values({
      projectId: 1,
      status: 'merged',
      dedupeKey: `heal:earlier:${clusterId}`,
      payload: { projectId: 1, repositoryUrl: REMOTE, branch: 'piwi/heal', edits: [{ clusterId }] } as never,
      result: { prNumber: 7, prUrl: 'https://github.com/acme/shop/pull/7' } as never,
    });
    await passAt('f230002');
    expect((await cluster(clusterId)).fixIdentified).toBe(false);
    const again = await insertRun('failed', 'f230003');
    await insertCase(again, 'failed', clusterId, testCaseId);
    await markSeen(clusterId, again);
    await verifyClusterFixes(db, again);
    expect(await cluster(clusterId)).toMatchObject({ fixVerification: 'regressed', fixCommit: null });
    expect(emitted.find((e) => e.event === 'cluster.regressed')!.payload).toMatchObject({ fixIdentified: false });
  });

  test('a flaky failure whose diagnosed file changed is fixed at the first pass', async () => {
    const flaked = await insertRun('passed', 'f1c0001');
    const clusterId = await insertCluster({ firstSeenRunId: flaked });
    await insertRetryPass(flaked, clusterId);
    await insertDiagnosis(clusterId, 'src/stock.ts');
    changedFiles = ['src/stock.ts'];

    await passAt('f1c0002');
    expect(await cluster(clusterId)).toMatchObject({ fixVerification: 'diagnosis-verified', fixCommit: 'f1c0002' });
  });

  test('a failure that comes back keeps the commit and the author of an identified fix only', async () => {
    commitAuthor = { name: 'Ada', email: 'ada@example.com' };
    const regress = async (diagnosed: boolean) => {
      emitted.length = 0;
      const prefix = diagnosed ? 'f1d' : 'f1e';
      const failing = await insertRun('failed', `${prefix}0001`);
      const clusterId = await insertCluster({ firstSeenRunId: failing });
      await insertCase(failing, 'failed', clusterId, testCaseId);
      if (diagnosed) await insertDiagnosis(clusterId, 'src/pay.ts');
      changedFiles = diagnosed ? ['src/pay.ts'] : ['README.md'];
      await passAt(`${prefix}0002`);
      expect((await cluster(clusterId)).fixCommit).toBe(diagnosed ? `${prefix}0002` : null);

      const again = await insertRun('failed', `${prefix}0003`);
      await insertCase(again, 'failed', clusterId, testCaseId);
      await markSeen(clusterId, again);
      await verifyClusterFixes(db, again);
      const event = emitted.find((e) => e.event === 'cluster.regressed')!;
      return { row: await cluster(clusterId), payload: event.payload };
    };

    const identified = await regress(true);
    expect(identified.row).toMatchObject({ fixVerification: 'regressed', fixCommit: 'f1d0002' });
    expect(identified.payload).toMatchObject({ fixIdentified: true, fixAuthor: { name: 'Ada' } });

    const unidentified = await regress(false);
    expect(unidentified.row).toMatchObject({ fixVerification: 'regressed', fixCommit: null });
    expect(unidentified.payload).toMatchObject({ fixIdentified: false });
    expect(unidentified.payload.fixAuthor).toBeUndefined();
  });
});

describe('verifyClusterFixes — which quiet runs count', () => {
  test('a pass at the failing commit is flake evidence, and the next one at a new commit is no fix', async () => {
    const failing = await insertRun('failed', 'c0ffee1');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);

    const rerun = await insertRun('passed', 'c0ffee1');
    await insertCase(rerun, 'passed', null);
    expect(await verifyClusterFixes(db, rerun)).toEqual([]);
    let row = await cluster(clusterId);
    expect(row.fixLandedRunId).toBeNull();
    expect(row.status).toBe('open');
    expect(row.flakeEvidenceRunId).toBe(rerun);
    expect(emitted.filter((e) => e.event === 'cluster.fixed')).toEqual([]);

    const next = await insertRun('passed', 'c0ffee2');
    await insertCase(next, 'passed', null);
    expect(await verifyClusterFixes(db, next)).toEqual([]);
    row = await cluster(clusterId);
    expect(row.fixLandedRunId).toBeNull();
    expect(row.fixCommit).toBeNull();
  });

  test('a pass on another branch records nothing; a pass on the cluster’s own branch records the fix', async () => {
    const failing = await insertRun('failed', 'dd00001', { branch: 'feature/cart' });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);

    const elsewhere = await insertRun('passed', 'dd00002', { branch: 'feature/other' });
    await insertCase(elsewhere, 'passed', null);
    expect(await verifyClusterFixes(db, elsewhere)).toEqual([]);
    expect((await cluster(clusterId)).fixLandedRunId).toBeNull();

    const sameBranch = await insertRun('passed', 'dd00003', { branch: 'feature/cart' });
    await insertCase(sameBranch, 'passed', null);
    expect((await verifyClusterFixes(db, sameBranch)).map((f) => f.clusterId)).toEqual([clusterId]);
  });

  test.each(['bisect', 'reproduce'])('a %s run at a new commit records no fix and no regression', async (origin) => {
    const failing = await insertRun('failed', `ee0000${origin.length}`);
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);

    const step = await insertRun('passed', `ee1111${origin.length}`, { origin });
    await insertCase(step, 'passed', null);
    expect(await verifyClusterFixes(db, step)).toEqual([]);
    const row = await cluster(clusterId);
    expect(row.fixLandedRunId).toBeNull();
    expect(row.flakeEvidenceRunId).toBeNull();

    const local = await insertRun('passed', `ee2222${origin.length}`, { origin: 'local' });
    await insertCase(local, 'passed', null);
    expect((await verifyClusterFixes(db, local)).map((f) => f.clusterId)).toEqual([clusterId]);
  });
});

describe('verifyClusterFixes — run order', () => {
  test('a run that started before the last failure records no fix', async () => {
    const failing = await insertRun('failed', 'ab10001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);

    // Started an hour before the failing run, finished after it.
    const earlier = await insertRun('passed', 'ab10002', { startedHoursBefore: 2 });
    await insertCase(earlier, 'passed', null, 2);
    expect((await verifyClusterFixes(db, earlier)).some((f) => f.clusterId === clusterId)).toBe(false);
    expect((await cluster(clusterId)).fixLandedRunId).toBeNull();
    expect(emitted.filter((e) => e.payload.clusterId === clusterId)).toEqual([]);

    const later = await insertRun('passed', 'ab10003');
    await insertCase(later, 'passed', null, 2);
    expect((await verifyClusterFixes(db, later)).some((f) => f.clusterId === clusterId)).toBe(true);
  });

  test('a failing run that started before the fix landed does not regress it', async () => {
    const failing = await insertRun('failed', 'ab20001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['src/checkout.ts'];
    const green = await insertRun('passed', 'ab20002');
    await insertCase(green, 'passed', null, 2);
    await verifyClusterFixes(db, green);
    expect((await cluster(clusterId)).status).toBe('resolved');
    emitted.length = 0;

    // Started between the failure and the fix, finished after the fix.
    const late = await insertRun('failed', 'ab20003', { startedHoursBefore: 2 });
    await insertCase(late, 'failed', clusterId, 2);
    await verifyClusterFixes(db, late);
    let row = await cluster(clusterId);
    expect(row.fixVerification).toBe('diagnosis-verified');
    expect(row.status).toBe('resolved');
    expect(emitted).toEqual([]);

    const after = await insertRun('failed', 'ab20004');
    await insertCase(after, 'failed', clusterId, 2);
    await markSeen(clusterId, after);
    await verifyClusterFixes(db, after);
    row = await cluster(clusterId);
    expect(row.fixVerification).toBe('regressed');
    expect(row.status).toBe('open');
  });
});

describe("verifyClusterFixes — a person's triage made meanwhile", () => {
  test('a person who ignores the cluster while the fix is verified keeps their status and note', async () => {
    const failing = await insertRun('failed', 'cc10001');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['src/checkout.ts'];
    whileFetching = async () => {
      whileFetching = null;
      await db
        .update(schema.failureClusters)
        .set({ status: 'ignored', triageNote: 'Known, ignore' })
        .where(eq(schema.failureClusters.id, clusterId));
    };

    const green = await insertRun('passed', 'cc10002');
    await insertCase(green, 'passed', null, 2);
    await verifyClusterFixes(db, green);

    const row = await cluster(clusterId);
    expect(row).toMatchObject({
      fixVerification: 'diagnosis-verified',
      status: 'ignored',
      triageNote: 'Known, ignore',
    });
    expect(emitted.find((e) => e.payload.clusterId === clusterId)?.payload).toMatchObject({ resolved: false });
  });

  test('a note a person edits while the fix is verified is kept below the line Piwi adds', async () => {
    const failing = await insertRun('failed', 'cc20001');
    const clusterId = await insertCluster({ firstSeenRunId: failing, triageNote: 'Looking into it' });
    await insertCase(failing, 'failed', clusterId, 2);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['src/checkout.ts'];
    whileFetching = async () => {
      whileFetching = null;
      await db
        .update(schema.failureClusters)
        .set({ triageNote: 'Looking into it\nThe cart API changed' })
        .where(eq(schema.failureClusters.id, clusterId));
    };

    const green = await insertRun('passed', 'cc20002');
    await insertCase(green, 'passed', null, 2);
    await verifyClusterFixes(db, green);

    expect(await cluster(clusterId)).toMatchObject({
      status: 'resolved',
      triageNote: `Looking into it\nThe cart API changed\nResolved automatically: diagnosis verified in run #${green}`,
    });
  });
});

describe('verifyClusterFixes — runs that send no notifications', () => {
  test.each([
    ['an editor run', { origin: 'editor' }],
    ['a partial local run', { isFullRun: false }],
  ])('%s records the fix and the regression without an event', async (_label, opts) => {
    const failing = await insertRun('failed', `ed${runSeq + 1}a`);
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    commitAuthor = { name: 'Ada Lovelace', email: 'ada@example.com' };

    const green = await insertRun('passed', `ed${runSeq + 1}b`, opts);
    await insertCase(green, 'passed', null, 2);
    expect((await verifyClusterFixes(db, green)).some((f) => f.clusterId === clusterId)).toBe(true);
    expect((await cluster(clusterId)).fixLandedRunId).toBe(green);

    const red = await insertRun('failed', `ed${runSeq + 1}c`, opts);
    await insertCase(red, 'failed', clusterId, 2);
    await markSeen(clusterId, red);
    await verifyClusterFixes(db, red);
    expect((await cluster(clusterId)).fixVerification).toBe('regressed');

    expect(emitted.filter((e) => e.payload.clusterId === clusterId)).toEqual([]);
  });
});

describe('verifyClusterFixes — which failing runs regress a fix', () => {
  async function fixedOn(branch: string) {
    const failing = await insertRun('failed', `br${runSeq + 1}a`, { branch });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    const green = await insertRun('passed', `br${runSeq + 1}b`, { branch });
    await insertCase(green, 'passed', null, 2);
    await verifyClusterFixes(db, green);
    expect((await cluster(clusterId)).fixLandedRunId).toBe(green);
    emitted.length = 0;
    return clusterId;
  }

  async function failOn(clusterId: number, branch: string) {
    const red = await insertRun('failed', `br${runSeq + 1}c`, { branch });
    await insertCase(red, 'failed', clusterId, 2);
    await markSeen(clusterId, red);
    await verifyClusterFixes(db, red);
    return (await cluster(clusterId)).fixVerification;
  }

  test('a failure on a branch that may not have the fix leaves the fix standing', async () => {
    const clusterId = await fixedOn('main');
    expect(await failOn(clusterId, 'feature/old')).toBe('stopped-failing');
    expect(emitted).toEqual([]);
    expect(await failOn(clusterId, 'main')).toBe('regressed');
    expect(emitted.map((e) => e.event)).toEqual(['cluster.regressed']);
  });

  test('a failure on the branch the fix landed on, or on the default branch, regresses it', async () => {
    expect(await failOn(await fixedOn('feature/cart'), 'feature/cart')).toBe('regressed');
    expect(await failOn(await fixedOn('feature/cart'), 'main')).toBe('regressed');
  });

  test('classifyFailingRun', () => {
    const base = { runBranch: 'main', fixBranch: 'main', defaultBranch: 'main' };
    expect(classifyFailingRun(base)).toBe('regression');
    expect(classifyFailingRun({ ...base, runBranch: 'feature/x' })).toBe('other-branch');
    expect(classifyFailingRun({ ...base, fixBranch: 'feature/x' })).toBe('regression');
    expect(classifyFailingRun({ ...base, runBranch: null })).toBe('other-branch');
    expect(classifyFailingRun({ runBranch: null, fixBranch: null, defaultBranch: null })).toBe('regression');
  });
});

describe('verifyClusterFixes — a cluster resolved by hand that fails again', () => {
  /** A cluster failing on `branch`, resolved by hand half an hour after the failing run started. */
  async function resolvedByHand(opts: { branch?: string; status?: string } = {}) {
    const failing = await insertRun('failed', `rh${runSeq + 1}a`, { branch: opts.branch });
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    await db
      .update(schema.failureClusters)
      .set({
        status: opts.status ?? 'resolved',
        triageNote: 'Fixed the cart',
        updatedAt: new Date(Date.UTC(2026, 0, 1) + (failing + 0.5) * 3_600_000),
      })
      .where(eq(schema.failureClusters.id, clusterId));
    return clusterId;
  }

  async function failAgain(
    clusterId: number,
    opts: { branch?: string; origin?: string; startedHoursBefore?: number } = {},
  ) {
    const red = await insertRun('failed', `rh${runSeq + 1}b`, opts);
    await insertCase(red, 'failed', clusterId, 2);
    await markSeen(clusterId, red);
    await verifyClusterFixes(db, red);
    return red;
  }

  test('a run started after it was resolved reopens it, with a line, and sends cluster.regressed', async () => {
    const clusterId = await resolvedByHand();
    const red = await failAgain(clusterId);
    expect(await cluster(clusterId)).toMatchObject({
      status: 'open',
      triageNote: `Fixed the cart\nReopened automatically: failed again in run #${red}`,
      fixVerification: null,
    });
    expect(emitted.map((e) => [e.event, e.payload.clusterId])).toEqual([['cluster.regressed', clusterId]]);
    expect(emitted[0]!.payload).toMatchObject({ runId: red, fixLandedRunId: null, reopened: true });
  });

  test('a run that started before it was resolved leaves it resolved', async () => {
    const clusterId = await resolvedByHand();
    await failAgain(clusterId, { startedHoursBefore: 1 });
    expect((await cluster(clusterId)).status).toBe('resolved');
    expect(emitted).toEqual([]);
  });

  test('a failure on a branch that may not have the fix leaves it resolved', async () => {
    const clusterId = await resolvedByHand({ branch: 'feature/cart' });
    await failAgain(clusterId, { branch: 'feature/old' });
    expect((await cluster(clusterId)).status).toBe('resolved');
    await failAgain(clusterId, { branch: 'feature/cart' });
    expect((await cluster(clusterId)).status).toBe('open');
  });

  test('a failure from a run that does not count as an occurrence leaves it resolved', async () => {
    const clusterId = await resolvedByHand();
    await failAgain(clusterId, { origin: 'editor' });
    expect((await cluster(clusterId)).status).toBe('resolved');
  });

  test('an ignored cluster stays ignored', async () => {
    const clusterId = await resolvedByHand({ status: 'ignored' });
    await failAgain(clusterId);
    expect((await cluster(clusterId)).status).toBe('ignored');
    expect(emitted).toEqual([]);
  });
});

describe('verifyClusterFixes — diagnosis outcomes', () => {
  const diagnosisOutcomes = async (clusterId: number) =>
    (await db.select().from(schema.handbackOutcomes))
      .filter((o) => o.kind === 'diagnosis' && o.subjectId === clusterId)
      .map((o) => ({ outcome: o.outcome, key: o.suggestionKey, runId: o.runId, channel: o.channel }));

  test('a diagnosis-verified fix verifies the diagnosis version current when it landed, and a regression regresses it', async () => {
    const failing = await insertRun('failed', 'd1a000');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    const [diagnosis] = await db
      .select()
      .from(schema.failureDiagnoses)
      .where(eq(schema.failureDiagnoses.clusterId, clusterId));
    const key = `${diagnosis!.id}@${diagnosis!.createdAt.getTime()}`;
    changedFiles = ['src/checkout.ts'];

    const green = await insertRun('passed', 'd1b000');
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);
    expect(await diagnosisOutcomes(clusterId)).toEqual([
      { outcome: 'verified', key, runId: green, channel: 'inferred' },
    ]);

    // A re-verified diagnosis is a new version: it starts again, so it carries a new key.
    await db
      .update(schema.failureDiagnoses)
      .set({ createdAt: new Date(diagnosis!.createdAt.getTime() + 60_000) })
      .where(eq(schema.failureDiagnoses.id, diagnosis!.id));

    const red = await insertRun('failed', 'd1c000');
    await insertCase(red, 'failed', clusterId);
    await markSeen(clusterId, red);
    await verifyClusterFixes(db, red);
    expect(await diagnosisOutcomes(clusterId)).toEqual([
      { outcome: 'verified', key, runId: green, channel: 'inferred' },
      { outcome: 'regressed', key, runId: red, channel: 'inferred' },
    ]);
  });

  test('a stopped-failing fix and its regression record no diagnosis outcome', async () => {
    const failing = await insertRun('failed', 'd2a000');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    await insertDiagnosis(clusterId, 'src/checkout.ts');
    changedFiles = ['README.md'];

    const green = await insertRun('passed', 'd2b000');
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);
    const red = await insertRun('failed', 'd2c000');
    await insertCase(red, 'failed', clusterId);
    await markSeen(clusterId, red);
    await verifyClusterFixes(db, red);

    expect(await diagnosisOutcomes(clusterId)).toEqual([]);
  });
});

describe("verifyClusterFixes — the diagnosed patch at the fix's commit", () => {
  // A diagnosis-verified fix on a cluster whose diagnosis validated its patch
  // against the code the model was shown, before the fix. The cluster is then
  // reopened, as the state line and the next step speak about open clusters.
  async function verifiedFix(commit: string, files: { changed: string[]; atFix: Record<string, string> }) {
    const failing = await insertRun('failed', `${commit}-red`);
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    await insertDiagnosis(clusterId, 'src/checkout.ts', { validated: 'applies' });
    changedFiles = files.changed;
    filesAtRef = files.atFix;

    const green = await insertRun('passed', commit);
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);
    await db.update(schema.failureClusters).set({ status: 'open' }).where(eq(schema.failureClusters.id, clusterId));
    const [diagnosis] = await db
      .select({ details: schema.failureDiagnoses.details })
      .from(schema.failureDiagnoses)
      .where(eq(schema.failureDiagnoses.clusterId, clusterId));
    const check = (diagnosis!.details as { patchValidationAtFix?: Record<string, unknown> }).patchValidationAtFix;
    return { clusterId, green, check };
  }

  test('the fix is the diagnosed change: the patch validated before it says nothing, the cluster reads fixed', async () => {
    const { clusterId, green, check } = await verifiedFix('fa1000', {
      changed: ['src/checkout.ts'],
      atFix: { 'src/checkout.ts': 'b\n' },
    });
    expect(check).toMatchObject({ status: 'stale-file', inCode: true, runId: green, commit: 'fa1000' });

    const facts = await getClusterPatchFacts(db as never, clusterId, { fixLandedRunId: green });
    // Validated when it was diagnosed, before the fix: it applied then.
    expect(facts.patchAppliesCleanly).toBe(true);
    expect(facts.patchAppliesAtFix).toBe(false);
    expect(facts).toMatchObject({ patchCheckedAtFix: true, patchAppliesAtCheck: false, patchInCodeAtCheck: true });
    // Found in the code at that fix, whichever fix the cluster holds since.
    expect(await getClusterPatchFacts(db as never, clusterId, { fixLandedRunId: green + 1 })).toMatchObject({
      patchCheckedAtFix: false,
      patchInCodeAtCheck: true,
    });

    const detail = (await getFailureCluster(db as never, clusterId))!;
    expect(detail.clusterState.kind).toBe('fix-verified-open');
    expect(detail.clusterState.action).toBe('mark-resolved');
    expect(detail.nextStep.kind).toBe('mark-resolved');
  });

  test('another change fixed it: the patch still applies at the fix, so the fix is unconfirmed', async () => {
    // The patch names the path relative to a package root; the range's changed
    // files give its repository path.
    const { clusterId, green, check } = await verifiedFix('fa2000', {
      changed: ['apps/web/src/checkout.ts'],
      atFix: { 'apps/web/src/checkout.ts': 'a\n' },
    });
    expect(check).toMatchObject({ status: 'applies', inCode: false, runId: green, commit: 'fa2000' });

    expect(await getClusterPatchFacts(db as never, clusterId, { fixLandedRunId: green })).toMatchObject({
      patchAppliesAtFix: true,
      patchCheckedAtFix: true,
      patchAppliesAtCheck: true,
      patchInCodeAtCheck: false,
    });
    // The check belongs to that fix: another fix run is not covered by it.
    expect(await getClusterPatchFacts(db as never, clusterId, { fixLandedRunId: green + 1 })).toMatchObject({
      patchAppliesAtFix: false,
      patchCheckedAtFix: false,
      patchAppliesAtCheck: false,
    });

    const detail = (await getFailureCluster(db as never, clusterId))!;
    expect(detail.clusterState.kind).toBe('fix-unconfirmed');
    expect(detail.clusterState.action).toBeNull();
    expect(detail.nextStep.kind).toBe('apply-patch');
    expect(detail.nextStep.secondary.map((a) => a.action)).toContain('mark-resolved');
  });

  test('a file the check cannot read claims nothing', async () => {
    const { clusterId, green, check } = await verifiedFix('fa3000', { changed: ['src/checkout.ts'], atFix: {} });
    expect(check).toMatchObject({ status: 'unchecked', inCode: false, runId: green });
    expect(await getClusterPatchFacts(db as never, clusterId, { fixLandedRunId: green })).toMatchObject({
      patchAppliesAtFix: false,
      patchCheckedAtFix: false,
      patchInCodeAtCheck: false,
    });
  });
});

describe('verifyClusterFixes — the auto-heal PR that landed the fix', () => {
  async function insertHealAction(dedupeKey: string, clusterId: number, prNumber: number, status = 'merged') {
    await db.insert(schema.healActions).values({
      projectId: 1,
      dedupeKey,
      status,
      payload: { repositoryUrl: REMOTE, branch: `piwi/heal/1-${prNumber}`, edits: [{ clusterId, executionId: 1 }] },
      result: { prNumber, prUrl: `https://github.com/acme/shop/pull/${prNumber}`, commitSha: 'h', branch: 'b' },
    });
  }

  test('a Piwi-Heal trailer in the commits since the last failure names the PR on the fix and the event', async () => {
    const failing = await insertRun('failed', 'b1aaaa');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    await insertHealAction('heal:v1:1:trailer1', clusterId, 41);
    changedCommits = [
      { sha: 'c1', message: 'chore: unrelated' },
      {
        sha: 'c2',
        message: 'test: heal broken locators',
        fullMessage: 'test: heal broken locators\n\nPiwi-Heal: heal:v1:1:trailer1',
      },
    ];

    const green = await insertRun('passed', 'b1bbbb');
    await insertCase(green, 'passed', null, 2);
    const fixed = await verifyClusterFixes(db, green);

    const mine = fixed.find((f) => f.clusterId === clusterId);
    expect(mine?.verification).toBe('stopped-failing');
    expect(mine?.healPr).toMatchObject({ number: 41, url: 'https://github.com/acme/shop/pull/41' });
    const event = emitted.find((e) => (e.payload as { clusterId?: number }).clusterId === clusterId);
    expect(event?.event).toBe('cluster.fixed');
    expect(event?.payload).toMatchObject({ verification: 'stopped-failing', healPr: { number: 41 } });
  });

  test('a trailer naming a heal PR whose edits are about another cluster names no PR', async () => {
    const failing = await insertRun('failed', 'b2aaaa');
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId, 2);
    await insertHealAction('heal:v1:1:trailer2', clusterId + 1000, 42);
    changedCommits = [{ sha: 'c3', message: 'x', fullMessage: 'x\n\nPiwi-Heal: heal:v1:1:trailer2' }];

    const green = await insertRun('passed', 'b2bbbb');
    await insertCase(green, 'passed', null, 2);
    const fixed = await verifyClusterFixes(db, green);

    const mine = fixed.find((f) => f.clusterId === clusterId);
    expect(mine).toBeDefined();
    expect(mine?.healPr).toBeUndefined();
    const event = emitted.find((e) => (e.payload as { clusterId?: number }).clusterId === clusterId);
    expect(event?.payload.healPr).toBeUndefined();
  });

  test('reads the keys from full messages, falling back to the subject', () => {
    expect(
      healKeysFromCommits([
        { sha: 'a', message: 'fix: a', fullMessage: 'fix: a\n\nPiwi-Heal: k1\nCo-authored-by: Ada <a@b.c>' },
        { sha: 'b', message: 'fix: b' },
        { sha: 'c', message: 'fix: c', fullMessage: 'fix: c\n\npiwi-heal: k1' },
      ]),
    ).toEqual(['k1']);
  });
});

describe('verifyClusterFixes — incidental catch', () => {
  const catchesOf = async (clusterId: number) =>
    (await db.select().from(schema.scenarioGaps))
      .filter((g) => g.failureClusterId === clusterId)
      .map((g) => `${g.detector} ${g.title}`);

  async function fixWith(files: string[]) {
    const failing = await insertRun('failed', `f${runSeq + 1}`);
    const clusterId = await insertCluster({ firstSeenRunId: failing });
    await insertCase(failing, 'failed', clusterId);
    changedFiles = files;
    const green = await insertRun('passed', `g${runSeq + 1}`);
    await insertCase(green, 'passed', null);
    await verifyClusterFixes(db, green);
    return clusterId;
  }

  test('a fix in a file the catching test is not about raises incidental catch', async () => {
    const clusterId = await fixWith(['src/pricing/rounding.ts']);
    expect(await catchesOf(clusterId)).toEqual([
      'incidental-catch src/pricing/rounding.ts is caught only incidentally',
    ]);
  });

  test('a fix in the file the test is named for, one that came with a test, or a broad one raises nothing', async () => {
    expect(await catchesOf(await fixWith(['src/checkout.ts']))).toEqual([]);
    expect(await catchesOf(await fixWith(['src/pricing/rounding.ts', 'tests/rounding.spec.ts']))).toEqual([]);
    expect(await catchesOf(await fixWith(['a/one.ts', 'b/two.ts', 'c/three.ts', 'd/four.ts']))).toEqual([]);
  });
});
