import { describe, test, expect, beforeEach } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import * as schema from '../../server/database/schema.sqlite';
import { getMarkerCategory, MARKER_CATEGORY_IDS } from '../../shared/marker-categories';
import { migrateToLatest } from './temp-db';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set;
// clear it before importing the handler (which imports the barrel).
delete process.env.PIWI_DATABASE_URL;
const {
  createMarker,
  updateMarker,
  deleteMarker,
  listProjectMarkers,
  syncAutoMarkersForRun,
  toolingVersionChanges,
  removeSupersededAutoMarkers,
  removeSupersededAutoMarkersOnce,
} = await import('../../shared/handlers/markers');
const { serverMarkerChanges } = await import('../../shared/environment-snapshots');
const { saveEnvironmentSnapshots } = await import('../../shared/handlers/environment-snapshots');
const { runOrigin } = await import('../../shared/run-eligibility');

let db: ReturnType<typeof drizzle<typeof schema>>;

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60 * 1000);

async function seedRun(
  id: number,
  opts: {
    environment?: string | null;
    environmentId?: number | null;
    branch?: string | null;
    playwrightVersion?: string;
    reporterVersion?: string;
    metadata?: Record<string, unknown>;
    startTime: Date;
  },
) {
  await db.insert(schema.testRuns).values({
    id,
    projectId: 1,
    status: 'passed',
    startTime: opts.startTime,
    environment: opts.environment ?? null,
    environmentId: opts.environmentId ?? null,
    branch: opts.branch ?? null,
    playwrightVersion: opts.playwrightVersion,
    reporterVersion: opts.reporterVersion,
    metadata: opts.metadata ?? null,
    origin: runOrigin(opts.metadata ?? null),
  });
}

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values({ id: 1, name: 'marker-project' });
  delete process.env.PIWI_AUTO_MARKERS;
});

describe('marker categories', () => {
  test('resolves known categories and falls back to the generic event', () => {
    expect(getMarkerCategory('deploy').label).toBe('Deploy');
    expect(getMarkerCategory('incident').color).toBe('error');
    // Unknown / empty → default "event".
    expect(getMarkerCategory('nope').id).toBe('event');
    expect(getMarkerCategory(null).id).toBe('event');
  });

  test('every category exposes a hex color for the chart lines', () => {
    for (const id of MARKER_CATEGORY_IDS) {
      expect(getMarkerCategory(id).hex).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });
});

describe('marker CRUD', () => {
  test('create normalizes an unknown category to "event" and lists ordered by time', async () => {
    await createMarker(db, 1, { label: 'Later', occurredAt: at(1), category: 'deploy' });
    const { marker } = await createMarker(db, 1, { label: 'Earlier', occurredAt: at(10), category: 'bogus' });
    expect(marker.category).toBe('event');
    expect(marker.source).toBe('manual');

    const { markers } = await listProjectMarkers(db, 1);
    expect(markers.map((m) => m.label)).toEqual(['Earlier', 'Later']);
  });

  test('update changes fields; delete removes the row', async () => {
    const { marker } = await createMarker(db, 1, { label: 'Original', occurredAt: at(5) });
    const { marker: updated } = await updateMarker(db, marker.id, { label: 'Renamed', environment: 'staging' });
    expect(updated.label).toBe('Renamed');
    expect(updated.environment).toBe('staging');

    await deleteMarker(db, marker.id);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers).toHaveLength(0);
  });

  test('a marker names its environment by id, listed with its name, and a deploy keeps its commit', async () => {
    const [staging] = await db
      .insert(schema.environments)
      .values({ projectId: 1, key: 'staging', keyFold: 'staging', name: 'Staging', aliases: ['stg'] })
      .returning();
    await createMarker(db, 1, {
      label: 'Deploy 4.2',
      occurredAt: at(5),
      category: 'deploy',
      environment: 'STG',
      commit: ' 3F9C2A1 ',
    });
    await createMarker(db, 1, { label: 'Everywhere', occurredAt: at(4) });
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers.map((m) => [m.environment, m.environmentId, m.environmentName, m.commit])).toEqual([
      ['STG', staging!.id, 'Staging', '3f9c2a1'],
      [null, null, null, null],
    ]);
  });

  test('update/delete on a missing marker throws not-found', async () => {
    await expect(updateMarker(db, 999, { label: 'x' })).rejects.toThrow('Marker not found');
    await expect(deleteMarker(db, 999)).rejects.toThrow('Marker not found');
  });
});

describe('syncAutoMarkersForRun', () => {
  test('creates one marker when the Playwright version changes from the previous run', async () => {
    await seedRun(1, { startTime: at(60), playwrightVersion: '1.49.0', reporterVersion: '1.0.0' });
    await seedRun(2, { startTime: at(30), playwrightVersion: '1.50.0', reporterVersion: '1.0.0' });

    await syncAutoMarkersForRun(db, 2);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.source).toBe('auto');
    expect(markers[0]!.category).toBe('config');
    expect(markers[0]!.label).toContain('Playwright 1.49.0 → 1.50.0');
    expect(markers[0]!.runId).toBe(2);
  });

  test('is idempotent — re-running does not create a duplicate', async () => {
    await seedRun(1, { startTime: at(60), reporterVersion: '1.0.0' });
    await seedRun(2, { startTime: at(30), reporterVersion: '2.0.0' });

    await syncAutoMarkersForRun(db, 2);
    await syncAutoMarkersForRun(db, 2);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers).toHaveLength(1);
  });

  test('creates nothing when versions are unchanged', async () => {
    await seedRun(1, { startTime: at(60), playwrightVersion: '1.50.0', reporterVersion: '1.0.0' });
    await seedRun(2, { startTime: at(30), playwrightVersion: '1.50.0', reporterVersion: '1.0.0' });

    await syncAutoMarkersForRun(db, 2);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers).toHaveLength(0);
  });

  test('compares within the same environment lineage', async () => {
    // prod runs keep 1.50; staging bumps to 1.51 — only the staging run marks.
    await seedRun(1, { startTime: at(90), environment: 'production', playwrightVersion: '1.50.0' });
    await seedRun(2, { startTime: at(60), environment: 'staging', playwrightVersion: '1.50.0' });
    await seedRun(3, { startTime: at(30), environment: 'staging', playwrightVersion: '1.51.0' });

    await syncAutoMarkersForRun(db, 3);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.environment).toBe('staging');
  });

  test('follows the environment the runs resolved to, whatever label they reported, and writes it', async () => {
    const [staging] = await db
      .insert(schema.environments)
      .values({ projectId: 1, key: 'staging', keyFold: 'staging', name: 'Staging', aliases: ['stg'] })
      .returning();
    await seedRun(1, {
      startTime: at(90),
      environment: 'staging',
      environmentId: staging!.id,
      playwrightVersion: '1.50.0',
    });
    // Another environment in between, with the same version as the new run: not this lineage.
    await seedRun(2, { startTime: at(60), environment: 'production', playwrightVersion: '1.51.0' });
    await seedRun(3, {
      startTime: at(30),
      environment: 'stg',
      environmentId: staging!.id,
      playwrightVersion: '1.51.0',
    });

    await syncAutoMarkersForRun(db, 3);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers.map((m) => [m.label, m.environment, m.environmentId])).toEqual([
      ['Playwright 1.50.0 → 1.51.0', 'stg', staging!.id],
    ]);
  });

  test('reads labels ignoring case for runs with no environment', async () => {
    await seedRun(1, { startTime: at(60), environment: 'QA', reporterVersion: '1.0.0' });
    await seedRun(2, { startTime: at(30), environment: 'qa', reporterVersion: '2.0.0' });
    await syncAutoMarkersForRun(db, 2);
    expect((await listProjectMarkers(db, 1)).markers).toHaveLength(1);
  });

  test('marks a version once on a lineage that goes back and forth between two versions', async () => {
    const versions = ['0.6.0', '0.7.0', '0.6.0', '0.7.0', '0.6.0'];
    for (const [i, version] of versions.entries()) {
      await seedRun(i + 1, { startTime: at(100 - i * 10), branch: 'main', reporterVersion: version });
      await syncAutoMarkersForRun(db, i + 1);
    }
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers.map((m) => [m.runId, m.label])).toEqual([[2, 'Reporter 0.6.0 → 0.7.0']]);
  });

  test('compares a run with the runs of its own branch, so branches on two versions mark nothing', async () => {
    const runs: Array<[string | null, string]> = [
      ['main', '1.50.0'],
      ['feature/a', '1.49.0'],
      ['main', '1.50.0'],
      ['feature/a', '1.49.0'],
      [null, '1.48.0'],
      [null, '1.50.0'],
      ['main', '1.51.0'],
    ];
    for (const [i, [branch, version]] of runs.entries()) {
      await seedRun(i + 1, { startTime: at(100 - i * 10), branch, playwrightVersion: version });
      await syncAutoMarkersForRun(db, i + 1);
    }
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers.map((m) => [m.runId, m.label])).toEqual([
      [6, 'Playwright 1.48.0 → 1.50.0'],
      [7, 'Playwright 1.50.0 → 1.51.0'],
    ]);
  });

  test('leaves private runs out on both sides', async () => {
    const request = { piwiOrigin: { kind: 'request' } };
    await seedRun(1, { startTime: at(60), playwrightVersion: '1.50.0' });
    await seedRun(2, { startTime: at(40), playwrightVersion: '1.51.0', metadata: request });
    await seedRun(3, { startTime: at(20), playwrightVersion: '1.51.0' });
    await syncAutoMarkersForRun(db, 2);
    await syncAutoMarkersForRun(db, 3);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers.map((m) => [m.runId, m.label])).toEqual([[3, 'Playwright 1.50.0 → 1.51.0']]);
  });

  test('compares with the latest run that reported a version, and marks nothing for a project that declines markers', async () => {
    await seedRun(1, { startTime: at(60), reporterVersion: '1.0.0' });
    await seedRun(2, { startTime: at(40) });
    await seedRun(3, { startTime: at(20), reporterVersion: '2.0.0' });
    await db.update(schema.projects).set({ capabilities: { markers: 'declined' } });
    await syncAutoMarkersForRun(db, 3);
    expect((await listProjectMarkers(db, 1)).markers).toHaveLength(0);
    await db.update(schema.projects).set({ capabilities: null });
    await syncAutoMarkersForRun(db, 3);
    expect((await listProjectMarkers(db, 1)).markers.map((m) => m.label)).toEqual(['Reporter 1.0.0 → 2.0.0']);
  });

  test('a version the earlier runs reported is no change, whichever came last', () => {
    const run = (playwrightVersion: string | null, reporterVersion: string | null = null) => ({
      playwrightVersion,
      reporterVersion,
    });
    expect(toolingVersionChanges(run('1.50.0', '2.0.0'), [run('1.49.0', '1.0.0')])).toEqual([
      'Playwright 1.49.0 → 1.50.0',
      'Reporter 1.0.0 → 2.0.0',
    ]);
    expect(toolingVersionChanges(run('1.49.0'), [run('1.50.0'), run('1.49.0')])).toEqual([]);
    expect(toolingVersionChanges(run('1.50.0'), [])).toEqual([]);
    expect(toolingVersionChanges(run(null), [run('1.49.0')])).toEqual([]);
  });

  test('respects PIWI_AUTO_MARKERS=false', async () => {
    process.env.PIWI_AUTO_MARKERS = 'false';
    await seedRun(1, { startTime: at(60), reporterVersion: '1.0.0' });
    await seedRun(2, { startTime: at(30), reporterVersion: '2.0.0' });

    await syncAutoMarkersForRun(db, 2);
    const { markers } = await listProjectMarkers(db, 1);
    expect(markers).toHaveLength(0);
  });
});

describe('bringing the stored auto markers in line with the marker rules', () => {
  /** A stored marker on `runId`, automatic unless `source` says otherwise, unedited unless `editedAfterMs`. */
  async function storedMarker(
    runId: number,
    label: string,
    opts: { description?: string; category?: string; source?: string; editedAfterMs?: number } = {},
  ) {
    const createdAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 86_400_000);
    await db.insert(schema.markers).values({
      projectId: 1,
      label,
      occurredAt: at(1),
      category: opts.category ?? 'config',
      description: opts.description ?? null,
      source: opts.source ?? 'auto',
      runId,
      createdAt,
      updatedAt: new Date(createdAt.getTime() + (opts.editedAfterMs ?? 0)),
    });
  }

  const labels = async () =>
    (await listProjectMarkers(db, 1)).markers
      .map((m) => [m.runId, m.label] as const)
      .sort((a, b) => a[0]! - b[0]! || a[1].localeCompare(b[1]));

  test('removes the tooling markers of a version the branch and environment already ran, and keeps the others', async () => {
    const runs: Array<[string, string]> = [
      ['main', '0.6.0'],
      ['feature/a', '0.7.0'],
      ['main', '0.6.0'],
      ['feature/a', '0.7.0'],
      ['main', '0.6.0'],
      ['main', '0.8.0'],
    ];
    for (const [i, [branch, version]] of runs.entries()) {
      await seedRun(i + 1, { startTime: at(100 - i * 10), branch, reporterVersion: version });
    }
    await storedMarker(2, 'Reporter 0.6.0 → 0.7.0');
    await storedMarker(3, 'Reporter 0.7.0 → 0.6.0');
    await storedMarker(4, 'Reporter 0.6.0 → 0.7.0');
    await storedMarker(5, 'Reporter 0.7.0 → 0.6.0', { editedAfterMs: 3_600_000 });
    await storedMarker(6, 'Reporter 0.6.0 → 0.8.0');
    await storedMarker(3, 'Reporter 0.7.0 → 0.6.0', { source: 'manual' });
    await storedMarker(3, 'Environment incident: app.example.test', { category: 'incident' });

    // Run 2 is its branch's first run: nothing stored before it on its lineage tells whether 0.7.0 was new.
    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 2, added: 0 });
    expect(await labels()).toEqual([
      [2, 'Reporter 0.6.0 → 0.7.0'],
      [3, 'Environment incident: app.example.test'],
      [3, 'Reporter 0.7.0 → 0.6.0'],
      [5, 'Reporter 0.7.0 → 0.6.0'],
      [6, 'Reporter 0.6.0 → 0.8.0'],
    ]);
    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 0, added: 0 });
  });

  test('keeps a tooling marker whose branch and environment have no earlier run left to compare with', async () => {
    await seedRun(2, { startTime: at(40), branch: 'main', playwrightVersion: '1.50.0' });
    await storedMarker(2, 'Playwright 1.49.0 → 1.50.0');
    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 0, added: 0 });
    expect(await labels()).toEqual([[2, 'Playwright 1.49.0 → 1.50.0']]);
  });

  test('marks a version again on the run that brought it to its branch when no marker names it any more', async () => {
    const runs: Array<[string, string, Record<string, unknown>?]> = [
      ['feature/a', '1.50.0'],
      ['main', '1.49.0'],
      ['feature/a', '1.50.0'],
      ['main', '1.50.0'],
      ['main', '1.51.0', { piwiOrigin: { kind: 'request' } }],
      ['main', '1.51.0'],
    ];
    for (const [i, [branch, version, metadata]] of runs.entries()) {
      await seedRun(i + 1, { startTime: at(100 - i * 10), branch, playwrightVersion: version, metadata });
    }
    await storedMarker(3, 'Playwright 1.49.0 → 1.50.0');
    await storedMarker(5, 'Playwright 1.50.0 → 1.51.0');

    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 2, added: 2 });
    expect(await labels()).toEqual([
      [4, 'Playwright 1.49.0 → 1.50.0'],
      [6, 'Playwright 1.50.0 → 1.51.0'],
    ]);
    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 0, added: 0 });
  });

  test('keeps the tooling markers of a project that declines markers, or when automatic markers are off', async () => {
    await seedRun(1, { startTime: at(60), branch: 'main', reporterVersion: '0.6.0' });
    await seedRun(2, { startTime: at(40), branch: 'main', reporterVersion: '0.6.0' });
    await storedMarker(2, 'Reporter 0.7.0 → 0.6.0');
    process.env.PIWI_AUTO_MARKERS = 'false';
    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 0, added: 0 });
    delete process.env.PIWI_AUTO_MARKERS;
    await db.update(schema.projects).set({ capabilities: { markers: 'declined' } });
    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 0, added: 0 });
    expect(await labels()).toHaveLength(1);
  });

  test('removes the server markers whose every change is a new build of the same app version', async () => {
    const server = 'Environment change: server';
    for (let id = 1; id <= 4; id++) await seedRun(id, { startTime: at(100 - id * 10), branch: 'main' });
    await storedMarker(1, 'Server: App version · http://app 2.3.0+main+1a2b3c4d → 2.3.0+main+5e6f7a8b', {
      description: server,
    });
    await storedMarker(
      2,
      'Server: App version · http://app 2.3.0+main+1a2b3c4d → 2.3.0+main+5e6f7a8b, App version · http://api 1.0.0+x → 1.0.0+y',
      { description: server },
    );
    await storedMarker(3, 'Server: App version · http://app 2.3.0+main+1a2b3c4d → 2.4.0+main+9c0d1e2f', {
      description: server,
    });
    await storedMarker(
      4,
      'Server: Runtime · http://app .NET 9.0.0 → .NET 10.0.0, App version · http://app 2.3.0+a → 2.3.0+b',
      {
        description: server,
      },
    );
    await storedMarker(4, 'Runner: CI runner image ubuntu24 1 → ubuntu24 2', {
      description: 'Environment change: runner',
      category: 'infra',
    });

    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 2, added: 0 });
    expect((await labels()).map(([runId]) => runId)).toEqual([3, 4, 4]);
  });

  test('a label cut at its length limit is removed only when its runs, compared again, show no server change', async () => {
    const server = { kind: 'server', v: 1 };
    const entry = (origin: string) => `App version · ${origin} 2.3.0+main+1a2b3c4d → 2.3.0+main+5e6f7a8b`;
    const cutLabel = (origins: string[]) => `${`Server: ${origins.map(entry).join(', ')}`.slice(0, 299)}…`;
    const origins = ['one', 'two', 'three', 'four'].map((name) => `https://${name}.portal.example.test`);
    for (let id = 1; id <= 4; id++) await seedRun(id, { startTime: at(100 - id * 10), branch: 'main' });
    for (const [runId, appVersion] of [
      [1, '2.3.0+main+1a2b3c4d'],
      [2, '2.3.0+main+5e6f7a8b'],
    ] as const) {
      await saveEnvironmentSnapshots(
        db as never,
        runId,
        origins.map((origin) => ({ ...server, origin, appVersion })),
      );
    }
    await saveEnvironmentSnapshots(db as never, 3, [
      ...origins.slice(0, 3).map((origin) => ({ ...server, origin, appVersion: '2.3.0+main+1a2b3c4d' })),
      { ...server, origin: origins[3], appVersion: '2.3.0+main+1a2b3c4d', runtime: '.NET 9.0.0' },
    ]);
    await saveEnvironmentSnapshots(db as never, 4, [
      ...origins.slice(0, 3).map((origin) => ({ ...server, origin, appVersion: '2.3.0+main+5e6f7a8b' })),
      { ...server, origin: origins[3], appVersion: '2.3.0+main+5e6f7a8b', runtime: '.NET 10.0.0' },
    ]);
    expect(serverMarkerChanges(cutLabel(origins))).toBe('cut');
    await storedMarker(2, cutLabel(origins), { description: 'Environment change: server' });
    await storedMarker(4, cutLabel(origins), { description: 'Environment change: server' });

    expect(await removeSupersededAutoMarkers(db)).toEqual({ removed: 1, added: 0 });
    expect((await labels()).map(([runId]) => runId)).toEqual([4]);
  });

  test('reads a server marker label as build-only, cut or another change', () => {
    expect(serverMarkerChanges('Server: App version · http://app 2.3.0+main+1a2b3c4d → 2.3.0+main+5e6f7a8b')).toBe(
      'build-only',
    );
    expect(serverMarkerChanges('Server: App version · http://app 2.3.0 → 2.4.0')).toBe('other');
    expect(serverMarkerChanges('Server: Time zone · http://app UTC → Europe/Paris')).toBe('other');
    expect(serverMarkerChanges('Runner: App version · http://app 1.0+a → 1.0+b')).toBe('other');
    expect(serverMarkerChanges('Server: App version · http://app → 1.0+b')).toBe('other');
  });

  test('runs once per instance', async () => {
    await seedRun(1, { startTime: at(60), branch: 'main', reporterVersion: '0.6.0' });
    await seedRun(2, { startTime: at(40), branch: 'main', reporterVersion: '0.6.0' });
    await storedMarker(2, 'Reporter 0.7.0 → 0.6.0');
    expect(await removeSupersededAutoMarkersOnce(db)).toEqual({ removed: 1, added: 0 });
    await storedMarker(2, 'Reporter 0.7.0 → 0.6.0');
    expect(await removeSupersededAutoMarkersOnce(db)).toBeNull();
    expect(await labels()).toHaveLength(1);
  });
});

describe('which runs and filters a marker applies to', () => {
  const marker = (environment: string | null, environmentId: number | null) => ({ environment, environmentId });

  test('a marker applies to the runs of its environment, by id, else by label ignoring case', async () => {
    const { markerAppliesToRun } = await import('../../shared/marker-environments');
    expect(markerAppliesToRun(marker(null, null), { environment: 'prod', environmentId: 2 })).toBe(true);
    expect(markerAppliesToRun(marker('stg', 1), { environment: 'staging', environmentId: 1 })).toBe(true);
    expect(markerAppliesToRun(marker('staging', 1), { environment: 'staging', environmentId: 2 })).toBe(false);
    expect(markerAppliesToRun(marker('QA', null), { environment: 'qa', environmentId: null })).toBe(true);
    expect(markerAppliesToRun(marker('qa', 3), { environment: 'Qa', environmentId: null })).toBe(true);
    expect(markerAppliesToRun(marker('qa', null), { environment: null, environmentId: null })).toBe(false);
  });

  test('a filter shows a marker through its environment’s key or its label, and one of every environment always', async () => {
    const { markerInEnvironmentFilter } = await import('../../shared/marker-environments');
    const keyOf = (id: number) => (id === 1 ? 'staging' : null);
    expect(markerInEnvironmentFilter(marker('stg', 1), ['Staging'], keyOf)).toBe(true);
    expect(markerInEnvironmentFilter(marker('stg', 1), ['production'], keyOf)).toBe(false);
    expect(markerInEnvironmentFilter(marker('Nightly', null), ['nightly'], keyOf)).toBe(true);
    expect(markerInEnvironmentFilter(marker(null, null), ['production'], keyOf)).toBe(true);
    expect(markerInEnvironmentFilter(marker('stg', 1), [], keyOf)).toBe(true);
  });

  test('Analytics counts the period markers of a filter’s environments the same way', async () => {
    const { markerEnvironmentScopeSql } = await import('../../shared/handlers/environment-scope');
    const [staging] = await db
      .insert(schema.environments)
      .values({ projectId: 1, key: 'staging', keyFold: 'staging', name: 'Staging', aliases: ['stg'] })
      .returning();
    await createMarker(db, 1, { label: 'Staging deploy', occurredAt: at(5), environment: 'stg' });
    await db.insert(schema.markers).values([
      { projectId: 1, label: 'Nightly', occurredAt: at(4), environment: 'Nightly' },
      { projectId: 1, label: 'Everywhere', occurredAt: at(3) },
      { projectId: 1, label: 'Production', occurredAt: at(2), environment: 'production' },
    ]);
    const labels = async (names: string[]) =>
      (await db.select({ label: schema.markers.label }).from(schema.markers).where(markerEnvironmentScopeSql(names)!))
        .map((m) => m.label)
        .sort();
    expect(staging).toBeDefined();
    expect(await labels(['STAGING'])).toEqual(['Everywhere', 'Staging deploy']);
    expect(await labels(['nightly'])).toEqual(['Everywhere', 'Nightly']);
    expect(markerEnvironmentScopeSql([])).toBeNull();
  });
});
