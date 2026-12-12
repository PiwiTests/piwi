import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { testRunEnvironmentSnapshots, testRuns } from '../../server/database/schema';
import type { DrizzleDB } from './db';
import { CI_RUN_ORIGINS, eligibleRunSql, runOriginIn } from '../run-eligibility';
import { TERMINAL_STATUSES } from './projects';
import {
  RUN_ENVIRONMENT_ROWS_MAX,
  environmentDigest,
  mergeServerSnapshots,
  environmentScope,
  groupEnvironments,
  sanitizeEnvironmentSnapshot,
  sanitizeEnvironmentSnapshots,
  type RunEnvironments,
} from '#shared/environment-snapshots';
import type { EnvironmentKind, WireEnvironmentSnapshot, WireRunnerEnvironment } from '#shared/types';

/**
 * A run's environment snapshots, one row per run, kind and scope. A delivery replaces the row it names whole, in one
 * statement, so shards writing at the same time never overwrite each other's rows and a retried delivery replaces its
 * own. Shared by the server's ingest paths and the demo's.
 */

/**
 * Store the delivered snapshots of a run: each read field by field (`sanitizeEnvironmentSnapshots`), its digest
 * computed, the row of its kind and scope replaced. A run keeps at most `RUN_ENVIRONMENT_ROWS_MAX` rows: a new scope
 * past that is dropped. Never throws for a malformed body.
 */
export async function saveEnvironmentSnapshots(db: DrizzleDB, runId: number, delivered: unknown): Promise<void> {
  const snapshots = sanitizeEnvironmentSnapshots(delivered);
  if (snapshots.length === 0) return;
  const existing = await db
    .select({
      kind: testRunEnvironmentSnapshots.kind,
      scope: testRunEnvironmentSnapshots.scope,
      snapshot: testRunEnvironmentSnapshots.snapshot,
    })
    .from(testRunEnvironmentSnapshots)
    .where(eq(testRunEnvironmentSnapshots.runId, runId));
  const known = new Set(existing.map((row) => `${row.kind}\u0000${row.scope}`));
  const storedServers = new Map(
    existing
      .filter((row) => row.kind === 'server')
      .map((row) => [row.scope, sanitizeEnvironmentSnapshot(row.snapshot)]),
  );
  const now = new Date();
  for (const delivered of snapshots) {
    const scope = environmentScope(delivered);
    // Every shard reads the same servers: a restart or a clock offset one of them saw stays.
    const stored = delivered.kind === 'server' ? storedServers.get(scope) : null;
    const snapshot =
      stored?.kind === 'server' && delivered.kind === 'server' ? mergeServerSnapshots(stored, delivered) : delivered;
    const key = `${snapshot.kind}\u0000${scope}`;
    if (!known.has(key)) {
      if (known.size >= RUN_ENVIRONMENT_ROWS_MAX) continue;
      known.add(key);
    }
    const digest = environmentDigest(snapshot);
    await db
      .insert(testRunEnvironmentSnapshots)
      .values({ runId, kind: snapshot.kind, scope, snapshot, digest, capturedAt: now })
      .onConflictDoUpdate({
        target: [
          testRunEnvironmentSnapshots.runId,
          testRunEnvironmentSnapshots.kind,
          testRunEnvironmentSnapshots.scope,
        ],
        set: { snapshot, digest, capturedAt: now },
      });
  }
}

/** Every snapshot of a run, read back field by field. */
export async function loadRunSnapshots(db: DrizzleDB, runId: number): Promise<WireEnvironmentSnapshot[]> {
  const rows = await db
    .select({ snapshot: testRunEnvironmentSnapshots.snapshot })
    .from(testRunEnvironmentSnapshots)
    .where(eq(testRunEnvironmentSnapshots.runId, runId))
    .orderBy(asc(testRunEnvironmentSnapshots.kind), asc(testRunEnvironmentSnapshots.scope))
    .limit(RUN_ENVIRONMENT_ROWS_MAX);
  return rows.map((row) => sanitizeEnvironmentSnapshot(row.snapshot)).filter((s): s is WireEnvironmentSnapshot => !!s);
}

/** A run's snapshots grouped by kind: runners by shard, browsers by shard and project, servers by origin. */
export async function loadRunEnvironments(db: DrizzleDB, runId: number): Promise<RunEnvironments> {
  return groupEnvironments(await loadRunSnapshots(db, runId));
}

const RUN_IDS_PER_READ = 500;

/** The snapshots of several runs, by run id; a run without any is absent. */
export async function loadRunsSnapshots(
  db: DrizzleDB,
  runIds: readonly number[],
  kinds?: readonly EnvironmentKind[],
): Promise<Map<number, WireEnvironmentSnapshot[]>> {
  const out = new Map<number, WireEnvironmentSnapshot[]>();
  const ids = [...new Set(runIds)];
  const rows: Array<{ runId: number; snapshot: unknown }> = [];
  // Chunked, so a long list stays under the bound parameters each database takes.
  for (let at = 0; at < ids.length; at += RUN_IDS_PER_READ) {
    const conds = [inArray(testRunEnvironmentSnapshots.runId, ids.slice(at, at + RUN_IDS_PER_READ))];
    if (kinds?.length) conds.push(inArray(testRunEnvironmentSnapshots.kind, [...kinds]));
    rows.push(
      ...(await db
        .select({ runId: testRunEnvironmentSnapshots.runId, snapshot: testRunEnvironmentSnapshots.snapshot })
        .from(testRunEnvironmentSnapshots)
        .where(and(...conds))
        .orderBy(desc(testRunEnvironmentSnapshots.runId), asc(testRunEnvironmentSnapshots.scope))),
    );
  }
  for (const row of rows) {
    const snapshot = sanitizeEnvironmentSnapshot(row.snapshot);
    if (!snapshot) continue;
    const list = out.get(row.runId) ?? [];
    list.push(snapshot);
    out.set(row.runId, list);
  }
  return out;
}

/** The most of a project's latest CI runs on a branch read for a runner snapshot. */
const LATEST_CI_RUNS_READ = 20;

/** A CI run's runner, as `loadLatestCiRunner` finds it. */
export interface LatestCiRunner {
  runId: number;
  startTime: Date;
  runner: WireRunnerEnvironment;
}

/**
 * The runner snapshot of the project's latest CI run on `branch` (`CI_RUN_ORIGINS`, finished, eligible as a baseline):
 * the newest of its last runs that recorded one, not imported, its first shard's for a sharded run; null when none did.
 */
export async function loadLatestCiRunner(
  db: DrizzleDB,
  projectId: number,
  branch: string,
): Promise<LatestCiRunner | null> {
  const runs = await db
    .select({ id: testRuns.id, startTime: testRuns.startTime })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, projectId),
        eq(testRuns.branch, branch),
        runOriginIn(testRuns.origin, CI_RUN_ORIGINS),
        inArray(testRuns.status, TERMINAL_STATUSES),
        eligibleRunSql('baseline'),
      ),
    )
    .orderBy(desc(testRuns.startTime), desc(testRuns.id))
    .limit(LATEST_CI_RUNS_READ);
  if (runs.length === 0) return null;
  const snapshots = await loadRunsSnapshots(
    db,
    runs.map((run) => run.id),
    ['runner'],
  );
  for (const run of runs) {
    const runner = groupEnvironments(snapshots.get(run.id) ?? []).runner.find((r) => !r.imported);
    if (runner) return { runId: run.id, startTime: run.startTime, runner };
  }
  return null;
}
