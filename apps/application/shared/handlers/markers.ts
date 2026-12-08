import { environments, markers, testRuns } from '../../server/database/schema';
import { eq, and, asc, desc, gt, isNotNull, isNull, like, lt, ne, notLike, or, sql } from 'drizzle-orm';
import { eligibleRunSql, isEligibleRun, notPrivateRun } from '../run-eligibility';
import { loadRunsSnapshots } from './environment-snapshots';
import { isPassiveCapabilityDeclined } from './capabilities';
import {
  ENVIRONMENT_MARKER_PREFIX,
  environmentChangeMarkers,
  environmentMarkerDescription,
  serverMarkerChanges,
} from '../environment-snapshots';
import { getAppSetting, setAppSetting } from '../../server/utils/app-settings';

import { DEFAULT_MARKER_CATEGORY, MARKER_CATEGORY_IDS } from '../marker-categories';
import type { DrizzleDB } from './db';
import { syncReleaseMarkerKeep } from './run-keep';
import { resolveRunEnvironment } from './environments';
import { deployedCommitOf } from '@piwitests/core/deployed-commit';

export interface MarkerInput {
  label: string;
  occurredAt: Date;
  category?: string;
  /** The environment's label: a key, an alias or a run's label, resolved as a run's (`resolveRunEnvironment`). */
  environment?: string | null;
  /** A deploy marker's deployed commit: 7 to 40 hexadecimal characters (`deployedCommitOf`). */
  commit?: string | null;
  description?: string | null;
  runId?: number | null;
}

function normalizeCategory(category: string | undefined | null): string {
  return category && MARKER_CATEGORY_IDS.includes(category) ? category : DEFAULT_MARKER_CATEGORY;
}

/** A project's markers, oldest first, each with the name of the environment it names (`environmentName`). */
export async function listProjectMarkers(db: DrizzleDB, projectId: number) {
  const rows = await db
    .select({ marker: markers, environmentName: environments.name })
    .from(markers)
    .leftJoin(environments, eq(environments.id, markers.environmentId))
    .where(eq(markers.projectId, projectId))
    .orderBy(asc(markers.occurredAt));
  return { markers: rows.map((row) => ({ ...row.marker, environmentName: row.environmentName ?? null })) };
}

/** A marker may link only to a run of its own project, never a private run. */
export async function markerRunBelongsToProject(db: DrizzleDB, projectId: number, runId: number): Promise<boolean> {
  const rows = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(and(eq(testRuns.id, runId), eq(testRuns.projectId, projectId), notPrivateRun(testRuns.origin)));
  return rows.length > 0;
}

/**
 * Store a marker: its environment label resolves as a run's does, discovering an environment nothing takes, and a
 * commit is kept only when it is one (`deployedCommitOf`).
 */
export async function createMarker(db: DrizzleDB, projectId: number, data: MarkerInput) {
  const result = await db
    .insert(markers)
    .values({
      projectId,
      label: data.label,
      occurredAt: data.occurredAt,
      category: normalizeCategory(data.category),
      ...(await resolveRunEnvironment(db, projectId, data.environment ?? null)),
      commit: deployedCommitOf(data.commit),
      description: data.description ?? null,
      runId: data.runId ?? null,
      source: 'manual',
    })
    .returning();
  await syncReleaseMarkerKeep(db, result[0]!.runId);
  return { success: true, marker: result[0]! };
}

export async function updateMarker(db: DrizzleDB, id: number, data: Partial<Omit<MarkerInput, 'runId'>>) {
  const existing = await db.select().from(markers).where(eq(markers.id, id));
  if (!existing[0]) throw new Error('Marker not found');

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (data.label !== undefined) updates.label = data.label;
  if (data.occurredAt !== undefined) updates.occurredAt = data.occurredAt;
  if (data.category !== undefined) updates.category = normalizeCategory(data.category);
  if (data.environment !== undefined) {
    Object.assign(updates, await resolveRunEnvironment(db, existing[0].projectId, data.environment));
  }
  if (data.commit !== undefined) updates.commit = deployedCommitOf(data.commit);
  if (data.description !== undefined) updates.description = data.description;

  await db.update(markers).set(updates).where(eq(markers.id, id));
  await syncReleaseMarkerKeep(db, existing[0].runId);
  const updated = await db.select().from(markers).where(eq(markers.id, id));
  return { success: true, marker: updated[0]! };
}

export async function deleteMarker(db: DrizzleDB, id: number) {
  const existing = await db.select().from(markers).where(eq(markers.id, id));
  if (!existing[0]) throw new Error('Marker not found');
  await db.delete(markers).where(eq(markers.id, id));
  await syncReleaseMarkerKeep(db, existing[0].runId);
  return { success: true };
}

/** What decides a run's environment lineage: the environment its label resolved to, else the label. */
interface RunEnvironmentOf {
  environment: string | null;
  environmentId: number | null;
}

/**
 * The runs of `run`'s environment lineage, as SQL over `test_runs`: the same environment, else, for a run with none,
 * the same label ignoring case (no label being one lineage too).
 */
function environmentLineageSql(run: RunEnvironmentOf) {
  if (run.environmentId != null) return eq(testRuns.environmentId, run.environmentId);
  return and(
    isNull(testRuns.environmentId),
    run.environment == null
      ? isNull(testRuns.environment)
      : sql`lower(${testRuns.environment}) = ${run.environment.toLowerCase()}`,
  );
}

/** The runs of `run`'s branch, as SQL over `test_runs`: a run that reports no branch is a lineage of its own. */
function branchLineageSql(run: { branch: string | null }) {
  return run.branch == null ? isNull(testRuns.branch) : eq(testRuns.branch, run.branch);
}

/** Whether automatic markers are off for the instance: `PIWI_AUTO_MARKERS` set to exactly `false`. */
function autoMarkersDisabled(): boolean {
  return typeof process !== 'undefined' && process.env?.PIWI_AUTO_MARKERS === 'false';
}

/** The tooling versions a run reports, which the automatic tooling markers compare. */
export interface RunToolingVersions {
  playwrightVersion: string | null;
  reporterVersion: string | null;
}

const TOOLS = [
  { key: 'playwrightVersion', name: 'Playwright' },
  { key: 'reporterVersion', name: 'Reporter' },
] as const;

/** The earlier runs of a lineage the tooling markers read, newest first. */
export const TOOLING_HISTORY_RUNS = 25;

/**
 * The tooling changes a run makes against the earlier runs of its lineage (newest first), one label per tool
 * (`Playwright 1.49.0 → 1.50.0`): a version that differs from the latest one an earlier run reported, and that none of
 * the earlier runs reported. A return to a version the lineage already ran is no change.
 */
export function toolingVersionChanges(run: RunToolingVersions, earlier: readonly RunToolingVersions[]): string[] {
  const changes: string[] = [];
  for (const tool of TOOLS) {
    const current = run[tool.key];
    const previous = earlier.find((r) => r[tool.key])?.[tool.key];
    if (!current || !previous || previous === current) continue;
    if (earlier.some((r) => r[tool.key] === current)) continue;
    changes.push(`${tool.name} ${previous} → ${current}`);
  }
  return changes;
}

/** A run as the tooling markers read it. */
type ToolingRun = RunToolingVersions &
  RunEnvironmentOf & { id: number; projectId: number; startTime: Date; branch: string | null };

/**
 * The tooling changes of a stored run (`toolingVersionChanges`) against the latest `TOOLING_HISTORY_RUNS` runs of its
 * project started before it on the same branch and environment lineage, those the `tooling-markers` use reads.
 */
async function storedRunToolingChanges(db: DrizzleDB, run: ToolingRun): Promise<string[]> {
  const earlier = await db
    .select({ playwrightVersion: testRuns.playwrightVersion, reporterVersion: testRuns.reporterVersion })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, run.projectId),
        lt(testRuns.startTime, run.startTime),
        eligibleRunSql('tooling-markers'),
        environmentLineageSql(run),
        branchLineageSql(run),
      ),
    )
    .orderBy(desc(testRuns.startTime))
    .limit(TOOLING_HISTORY_RUNS);
  return toolingVersionChanges(run, earlier);
}

/**
 * Auto-create a timeline marker (category `config`) when a finished run's Playwright or reporter version is new to its
 * branch and environment lineage (`storedRunToolingChanges`). Idempotent: skips a run that already has an auto marker
 * other than its incident and environment markers. Gated by `PIWI_AUTO_MARKERS`, disabled only when exactly `false`,
 * and by the project's `markers` capability.
 */
export async function syncAutoMarkersForRun(db: DrizzleDB, runId: number): Promise<void> {
  if (autoMarkersDisabled()) return;

  const runRows = await db.select().from(testRuns).where(eq(testRuns.id, runId));
  const run = runRows[0];
  if (!run || !isEligibleRun(run, 'tooling-markers')) return;
  if (await isPassiveCapabilityDeclined(db, run.projectId, 'markers')) return;

  const alreadyMarked = await db
    .select({ id: markers.id })
    .from(markers)
    .where(and(eq(markers.runId, runId), eq(markers.source, 'auto'), toolingMarkerSql()));
  if (alreadyMarked.length > 0) return;

  const changes = await storedRunToolingChanges(db, run);
  if (changes.length === 0) return;

  await db.insert(markers).values({
    projectId: run.projectId,
    label: changes.join(', '),
    occurredAt: run.startTime,
    category: 'config',
    environment: run.environment ?? null,
    environmentId: run.environmentId ?? null,
    source: 'auto',
    runId: run.id,
  });
}

/** Among a run's auto markers, those of tooling changes: neither its incident marker nor an environment change's. */
function toolingMarkerSql() {
  return and(
    ne(markers.category, 'incident'),
    or(isNull(markers.description), notLike(markers.description, `${ENVIRONMENT_MARKER_PREFIX}%`)),
  );
}

/** A run as the environment markers read it. */
type EnvironmentRun = RunEnvironmentOf & { projectId: number; startTime: Date; branch: string | null };

/** The run an environment marker compares a run with: the latest eligible run before it on its branch and lineage. */
async function previousEnvironmentRun(db: DrizzleDB, run: EnvironmentRun): Promise<{ id: number } | undefined> {
  const [prev] = await db
    .select({ id: testRuns.id })
    .from(testRuns)
    .where(
      and(
        eq(testRuns.projectId, run.projectId),
        lt(testRuns.startTime, run.startTime),
        eligibleRunSql('baseline'),
        environmentLineageSql(run),
        branchLineageSql(run),
      ),
    )
    .orderBy(desc(testRuns.startTime))
    .limit(1);
  return prev;
}

/**
 * Auto-create one timeline marker per kind of environment that changed between a finished run and the previous
 * eligible run on the same branch and environment lineage (`environmentLineageSql`): its runner or browser (category
 * `infra`), or a server under test (`config`), labeled with the fields that changed. A kind either run did not record
 * is no change, so a change is marked once, on the run where it appeared. Idempotent per run and kind; gated by
 * `PIWI_AUTO_MARKERS` like `syncAutoMarkersForRun`, and by the project's `markers` capability.
 */
export async function syncEnvironmentMarkersForRun(db: DrizzleDB, runId: number): Promise<void> {
  if (autoMarkersDisabled()) return;
  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, runId));
  if (!run || !isEligibleRun(run, 'baseline')) return;
  if (await isPassiveCapabilityDeclined(db, run.projectId, 'markers')) return;

  const prev = await previousEnvironmentRun(db, run);
  if (!prev) return;

  const snapshots = await loadRunsSnapshots(db, [prev.id, run.id]);
  const before = snapshots.get(prev.id) ?? [];
  const after = snapshots.get(run.id) ?? [];
  const marked = await db
    .select({ description: markers.description })
    .from(markers)
    .where(
      and(
        eq(markers.runId, runId),
        eq(markers.source, 'auto'),
        like(markers.description, `${ENVIRONMENT_MARKER_PREFIX}%`),
      ),
    );

  for (const change of environmentChangeMarkers(before, after)) {
    if (marked.some((m) => m.description === change.description)) continue;
    await db.insert(markers).values({
      projectId: run.projectId,
      label: change.label,
      description: change.description,
      occurredAt: run.startTime,
      category: change.category,
      environment: run.environment ?? null,
      environmentId: run.environmentId ?? null,
      source: 'auto',
      runId: run.id,
    });
  }
}

/** The app setting that records the instance removed the automatic markers the current rules do not create. */
export const SUPERSEDED_AUTO_MARKERS_SETTING = 'superseded_auto_markers_removed_at';

/**
 * How much later than its creation a marker's last update must be to read as an edit: the two stamps of one insert can
 * fall on two seconds.
 */
const EDITED_AFTER_MS = 1000;

/** The auto markers read per query while looking for the superseded ones. */
const SUPERSEDED_BATCH = 200;

/** A stored auto marker as `isSupersededAutoMarker` reads it. */
interface StoredAutoMarker {
  label: string;
  description: string | null;
  runId: number;
}

/**
 * Whether the current rules would not create a stored auto marker. A tooling marker (no description, labeled
 * `Playwright …` or `Reporter …`) is superseded when its run, compared again with the runs stored before it, is not
 * one the `tooling-markers` use reads or changes no version (`storedRunToolingChanges`). A server environment marker is
 * superseded when every change its label lists is an app version whose build metadata alone changed
 * (`serverMarkerChanges`); a label cut at its length limit also needs its run and the previous run of its lineage
 * compared again with no server change left. Any other marker, and one whose run is gone, is kept.
 */
async function isSupersededAutoMarker(db: DrizzleDB, marker: StoredAutoMarker): Promise<boolean> {
  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, marker.runId));
  if (!run) return false;
  if (marker.description == null) {
    if (!/^(Playwright|Reporter) /.test(marker.label)) return false;
    return !isEligibleRun(run, 'tooling-markers') || (await storedRunToolingChanges(db, run)).length === 0;
  }
  if (marker.description !== environmentMarkerDescription('server')) return false;
  const listed = serverMarkerChanges(marker.label);
  if (listed !== 'cut') return listed === 'build-only';
  const prev = await previousEnvironmentRun(db, run);
  if (!prev) return false;
  const snapshots = await loadRunsSnapshots(db, [prev.id, run.id], ['server']);
  const before = snapshots.get(prev.id) ?? [];
  const after = snapshots.get(run.id) ?? [];
  if (before.length === 0 || after.length === 0) return false;
  return !environmentChangeMarkers(before, after).some((change) => change.kind === 'server');
}

/**
 * Delete the stored auto markers the current rules would not create (`isSupersededAutoMarker`): the tooling markers
 * of a version a branch and environment lineage already ran, and the server environment markers of a new build of the
 * same app version. A manual marker, an incident marker and an auto marker someone edited (`EDITED_AFTER_MS`) stay.
 * Idempotent; returns how many markers it deleted.
 */
export async function removeSupersededAutoMarkers(db: DrizzleDB): Promise<number> {
  let removed = 0;
  let afterId = 0;
  for (;;) {
    const rows = await db
      .select({
        id: markers.id,
        label: markers.label,
        description: markers.description,
        runId: markers.runId,
        createdAt: markers.createdAt,
        updatedAt: markers.updatedAt,
      })
      .from(markers)
      .where(
        and(
          gt(markers.id, afterId),
          eq(markers.source, 'auto'),
          ne(markers.category, 'incident'),
          isNotNull(markers.runId),
          or(isNull(markers.description), eq(markers.description, environmentMarkerDescription('server'))),
        ),
      )
      .orderBy(asc(markers.id))
      .limit(SUPERSEDED_BATCH);
    if (rows.length === 0) break;
    afterId = rows[rows.length - 1]!.id;
    for (const marker of rows) {
      if (marker.updatedAt.getTime() - marker.createdAt.getTime() > EDITED_AFTER_MS) continue;
      if (!(await isSupersededAutoMarker(db, { ...marker, runId: marker.runId! }))) continue;
      // An edit made since the read keeps the marker.
      const deleted = await db
        .delete(markers)
        .where(and(eq(markers.id, marker.id), eq(markers.updatedAt, marker.updatedAt)))
        .returning({ id: markers.id });
      removed += deleted.length;
    }
  }
  return removed;
}

/**
 * `removeSupersededAutoMarkers`, once per instance (`SUPERSEDED_AUTO_MARKERS_SETTING`): null when an earlier start
 * finished it. An interrupted pass runs again whole at the next start.
 */
export async function removeSupersededAutoMarkersOnce(db: DrizzleDB): Promise<number | null> {
  if (await getAppSetting(db, SUPERSEDED_AUTO_MARKERS_SETTING)) return null;
  const removed = await removeSupersededAutoMarkers(db);
  await setAppSetting(db, SUPERSEDED_AUTO_MARKERS_SETTING, new Date().toISOString());
  return removed;
}
