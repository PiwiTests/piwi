import { beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import * as schema from '../../server/database/schema.sqlite';
import { migrateToLatest } from './temp-db';

delete process.env.PIWI_DATABASE_URL;
delete process.env.PIWI_CI_MINUTE_COST;
const reports = await import('../../shared/handlers/reports');
const { backfillDailyRollups } = await import('../../shared/handlers/analytics/rollups');
const { collectReportBundle } = await import('../../shared/reports/collect');
const { parseAnalyticsScope } = await import('../../shared/analytics/scope');
const { reportWidgets } = await import('../../shared/reports/types');
const { runAnalyticsWidget } = await import('../../shared/handlers/analytics');
const { REPORT_READY_EVENT } = await import('../../shared/notification-events');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-09-24T12:00:00Z');
let db: ReturnType<typeof drizzle<typeof schema>>;

const admin = { id: null, isAdmin: true, authEnabled: false };

async function channels() {
  return reports.loadReportChannels(db as any);
}

beforeAll(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  await db.insert(schema.projects).values([
    { id: 1, name: 'checkout' },
    { id: 2, name: 'search', capabilities: { 'test-map': 'declined' } },
  ]);
  await db.insert(schema.users).values([
    { id: 10, username: 'admin', password: '', email: 'admin@example.test', role: 'administrator' },
    { id: 11, username: 'reporter', password: '', email: 'reporter@example.test', role: 'member' },
  ]);
  await db.insert(schema.notificationChannels).values([
    { id: 1, name: 'Team mail', type: 'email', config: { address: 'team@example.test' }, userId: null },
    { id: 2, name: 'Slack', type: 'slack', config: { webhookUrl: 'https://hooks.example.test/x' }, userId: null },
    { id: 3, name: 'My mail', type: 'email', config: { address: 'me@example.test' }, userId: 11 },
    { id: 4, name: 'Admin mail', type: 'email', config: { address: 'boss@example.test' }, userId: 10 },
  ]);
  const run = (projectId: number, daysAgo: number, passed: number) =>
    db.insert(schema.testRuns).values({
      projectId,
      status: passed === 10 ? 'passed' : 'failed',
      startTime: new Date(NOW - daysAgo * DAY_MS),
      duration: 60_000,
      totalTests: 10,
      passedTests: passed,
      failedTests: 10 - passed,
      isFullRun: 1,
    });
  await run(1, 3, 9);
  await run(2, 4, 10);
  await backfillDailyRollups(db as any);
  await db.insert(schema.scenarioGaps).values([
    {
      projectId: 1,
      detector: 'success-only',
      class: 'blind-spot',
      key: 'a',
      title: 'POST /api/orders only succeeds',
      score: 0.8,
      createdAt: new Date(NOW - 2 * DAY_MS),
    },
    {
      projectId: 2,
      detector: 'success-only',
      class: 'fragile',
      key: 'b',
      title: 'Search declined gap',
      score: 0.9,
      createdAt: new Date(NOW - 2 * DAY_MS),
    },
  ] as any);
});

beforeEach(async () => {
  await db.delete(schema.notificationDeliveries);
  await db.delete(schema.reportSnapshots);
  await db.delete(schema.reportSchedules);
});

async function createWeekly(extra: Partial<Parameters<typeof reports.createReportSchedule>[1]> = {}) {
  return reports.createReportSchedule(
    db as any,
    reports.parseScheduleBody(reports.reportScheduleInputSchema, {
      name: 'Weekly',
      dashboard: 'executive',
      cadence: 'weekly',
      anchor: 1,
      at: '08:00',
      channelIds: [1, 2],
      ...extra,
    }),
    {
      actor: admin,
      channels: await channels(),
      access: 'all',
      shareAccess: 'all',
      timeZone: 'UTC',
      now: NOW - 30 * DAY_MS,
    },
  );
}

describe('report schedules', () => {
  test('a new schedule fires at its next scheduled instant', async () => {
    const view = await createWeekly();
    expect(view.global).toBe(true);
    expect(view.dashboardName).toBe('Executive');
    expect(new Date(view.nextRunAt!).getUTCDay()).toBe(1);
    expect(view.channels.map((c) => c.name)).toEqual(['Team mail', 'Slack']);
  });

  test("each channel names who receives it and whose it is; another person's address shows to administrators", async () => {
    const reporter = { id: 11, isAdmin: false, authEnabled: true };
    const administrator = { id: 10, isAdmin: true, authEnabled: true };
    const ctx = {
      channels: await channels(),
      access: 'all' as const,
      shareAccess: 'all' as const,
      timeZone: 'UTC',
      now: NOW,
    };
    const created = await reports.createReportSchedule(
      db as any,
      reports.parseScheduleBody(reports.reportScheduleInputSchema, {
        name: 'Mine',
        dashboard: 'executive',
        cadence: 'daily',
        at: '08:00',
        channelIds: [3, 1],
      }),
      { ...ctx, actor: reporter },
    );
    expect(created.mine).toBe(true);
    expect(created.ownerName).toBe('reporter');
    expect(created.channels.map((c) => [c.recipient, c.owner])).toEqual([
      ['Email to me@example.test', { kind: 'viewer' }],
      ['Email to team@example.test', { kind: 'global' }],
    ]);

    // An administrator reads whose each channel is, and may add their own to the reporter's schedule.
    const edited = await reports.updateReportSchedule(
      db as any,
      created.id,
      reports.parseScheduleBody(reports.reportSchedulePatchSchema, { channelIds: [3, 4] }),
      { ...ctx, actor: administrator },
    );
    expect(edited.mine).toBe(false);
    expect(edited.ownerName).toBe('reporter');
    expect(edited.channels.map((c) => [c.recipient, c.owner])).toEqual([
      ['Email to me@example.test', { kind: 'user', name: 'reporter' }],
      ['Email to boss@example.test', { kind: 'viewer' }],
    ]);

    // The reporter sees whose the administrator's channel is, not its address.
    const seen = await reports.getReportSchedule(db as any, created.id, reporter, await channels());
    expect(seen.channels.map((c) => [c.recipient, c.owner])).toEqual([
      ['Email to me@example.test', { kind: 'viewer' }],
      ["Email to admin's address", { kind: 'user', name: 'admin' }],
    ]);
  });

  test('refuses file globs past the limits of a selection, naming the limit', async () => {
    const files = Array.from({ length: 101 }, (_, i) => `tests/${i}.spec.ts`).join(',');
    await expect(createWeekly({ scope: { files } })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid schedule: scope.files must hold at most 100 globs',
    });
    const view = await createWeekly({ scope: { files: 'tests/a.spec.ts' } });
    const ctx = {
      actor: admin,
      channels: await channels(),
      access: 'all' as const,
      shareAccess: 'all' as const,
      timeZone: 'UTC',
      now: NOW,
    };
    const patch = reports.parseScheduleBody(reports.reportSchedulePatchSchema, {
      scope: { files: `tests/${'*'.repeat(495)}` },
    });
    await expect(reports.updateReportSchedule(db as any, view.id, patch, ctx)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Invalid schedule: scope.files: a glob must be at most 500 characters',
    });
  });

  test('pausing a schedule drops a stored channel that takes no reports', async () => {
    await db
      .insert(schema.notificationChannels)
      .values({ id: 5, name: 'This browser', type: 'browser', config: {}, userId: null });
    const view = await createWeekly();
    await db
      .update(schema.reportSchedules)
      .set({ channelIds: [1, 5, 99] })
      .where(eq(schema.reportSchedules.id, view.id));
    const ctx = {
      actor: admin,
      channels: await channels(),
      access: 'all' as const,
      shareAccess: 'all' as const,
      timeZone: 'UTC',
      now: NOW,
    };
    const paused = await reports.updateReportSchedule(
      db as any,
      view.id,
      reports.parseScheduleBody(reports.reportSchedulePatchSchema, { active: false }),
      ctx,
    );
    expect(paused.active).toBe(false);
    expect(paused.channels.map((c) => c.id)).toEqual([1]);
    await db.delete(schema.notificationChannels).where(eq(schema.notificationChannels.id, 5));
  });

  test('a partial update keeps the scope and the comparison it does not name', async () => {
    // `.partial()` keeps a field's `.default()`: the PATCH schema must not bring `scope` or `comparison` back.
    expect(reports.reportSchedulePatchSchema.parse({ active: false })).toEqual({ active: false });

    const view = await createWeekly({ scope: { projects: '1', environments: 'ci' }, comparison: 'year-ago' });
    const ctx = {
      actor: admin,
      channels: await channels(),
      access: 'all' as const,
      shareAccess: 'all' as const,
      timeZone: 'UTC',
      now: NOW,
    };
    const paused = await reports.updateReportSchedule(
      db as any,
      view.id,
      reports.parseScheduleBody(reports.reportSchedulePatchSchema, { active: false }),
      ctx,
    );
    expect(paused.active).toBe(false);
    expect(paused.scope).toEqual(view.scope);
    expect(paused.scope.projects).toBe('1');
    expect(paused.comparison).toBe('year-ago');

    const muted = await reports.updateReportSchedule(
      db as any,
      view.id,
      reports.parseScheduleBody(reports.reportSchedulePatchSchema, { mutedUntil: '2026-10-01T00:00:00.000Z' }),
      ctx,
    );
    expect(muted.scope).toEqual(view.scope);
    expect(muted.comparison).toBe('year-ago');
  });

  test('the sweep stores a snapshot and queues one report.ready row per channel, once', async () => {
    const view = await createWeekly();
    const runAt = Date.parse('2026-09-21T08:00:00Z');
    await db
      .update(schema.reportSchedules)
      .set({ nextRunAt: new Date(runAt) })
      .where(eq(schema.reportSchedules.id, view.id));

    const ctx = { timeZone: 'UTC', deliver: true, now: NOW, accessFor: async () => 'all' as const };
    expect(await reports.sweepReportSchedules(db as any, ctx)).toEqual({ fired: 1, failed: 0 });
    const rows = await db.select().from(schema.notificationDeliveries);
    expect(rows.map((r) => r.dedupeKey).sort()).toEqual([
      `report:${view.id}:2026-09-20:1`,
      `report:${view.id}:2026-09-20:2`,
    ]);
    expect(rows.every((r) => r.event === REPORT_READY_EVENT && r.subscriptionId === null)).toBe(true);

    const [snapshot] = await db.select().from(schema.reportSnapshots);
    expect(snapshot!.scheduleId).toBe(view.id);
    expect(snapshot!.projectIds).toEqual([1, 2]);
    expect(new Date(snapshot!.periodFrom).toISOString()).toBe('2026-09-14T00:00:00.000Z');
    expect(new Date(snapshot!.periodTo).toISOString()).toBe('2026-09-21T00:00:00.000Z');

    // The next firing moved on; running the same period again queues nothing new.
    const [after] = await db.select().from(schema.reportSchedules);
    expect(new Date(after!.nextRunAt!).toISOString()).toBe('2026-09-28T08:00:00.000Z');
    await reports.runReportSchedule(db as any, after!, { ...ctx, access: 'all', runAt });
    expect(await db.select().from(schema.notificationDeliveries)).toHaveLength(2);
  });

  test('ahead of UTC, a firing waits until the last UTC day of its period has ended', async () => {
    const view = await createWeekly();
    // Monday 08:00 in Tokyo is Sunday 23:00 UTC: the week reported reads runs until Monday 00:00 UTC.
    const runAt = Date.parse('2026-09-20T23:00:00Z');
    await db
      .update(schema.reportSchedules)
      .set({ nextRunAt: new Date(runAt) })
      .where(eq(schema.reportSchedules.id, view.id));
    const ctx = { timeZone: 'Asia/Tokyo', deliver: false, accessFor: async () => 'all' as const };
    const weekEnd = Date.parse('2026-09-21T00:00:00Z');
    expect(await reports.sweepReportSchedules(db as any, { ...ctx, now: weekEnd - 1 })).toEqual({
      fired: 0,
      failed: 0,
    });
    expect(await db.select().from(schema.reportSnapshots)).toHaveLength(0);
    expect(await reports.sweepReportSchedules(db as any, { ...ctx, now: weekEnd })).toEqual({ fired: 1, failed: 0 });
    const [snapshot] = await db.select().from(schema.reportSnapshots);
    expect(new Date(snapshot!.periodTo).toISOString()).toBe('2026-09-21T00:00:00.000Z');
  });

  test('a failed firing is recorded and runs once more, for the same period, after the retry delay', async () => {
    const view = await createWeekly();
    const runAt = Date.parse('2026-09-21T08:00:00Z');
    await db
      .update(schema.reportSchedules)
      .set({ nextRunAt: new Date(runAt) })
      .where(eq(schema.reportSchedules.id, view.id));
    const failing = {
      timeZone: 'UTC',
      deliver: true,
      now: NOW,
      accessFor: async () => Promise.reject(new Error('boom')),
    };
    expect(await reports.sweepReportSchedules(db as any, failing)).toEqual({ fired: 0, failed: 1 });
    const failed = await reports.getReportSchedule(db as any, view.id, admin, await channels());
    expect(failed.failure).toMatchObject({ message: 'boom', retrying: true });
    expect(failed.nextRunAt).toBe(new Date(NOW + reports.SCHEDULE_RETRY_MS).toISOString());

    const later = NOW + reports.SCHEDULE_RETRY_MS;
    const ok = { timeZone: 'UTC', deliver: true, now: later, accessFor: async () => 'all' as const };
    expect(await reports.sweepReportSchedules(db as any, { ...ok, now: later - 1 })).toEqual({ fired: 0, failed: 0 });
    expect(await reports.sweepReportSchedules(db as any, ok)).toEqual({ fired: 1, failed: 0 });
    const [snapshot] = await db.select().from(schema.reportSnapshots);
    expect(new Date(snapshot!.periodTo).toISOString()).toBe('2026-09-21T00:00:00.000Z');
    const recovered = await reports.getReportSchedule(db as any, view.id, admin, await channels());
    expect(recovered.failure).toBeNull();
    expect(recovered.nextRunAt).toBe('2026-09-28T08:00:00.000Z');
  });

  test('a firing that fails twice moves on to the next one and keeps its failure', async () => {
    const view = await createWeekly();
    await db
      .update(schema.reportSchedules)
      .set({ nextRunAt: new Date(Date.parse('2026-09-21T08:00:00Z')) })
      .where(eq(schema.reportSchedules.id, view.id));
    const failing = { timeZone: 'UTC', deliver: true, accessFor: async () => Promise.reject(new Error('boom')) };
    await reports.sweepReportSchedules(db as any, { ...failing, now: NOW });
    await reports.sweepReportSchedules(db as any, { ...failing, now: NOW + reports.SCHEDULE_RETRY_MS });
    const after = await reports.getReportSchedule(db as any, view.id, admin, await channels());
    expect(after.failure).toMatchObject({ message: 'boom', retrying: false });
    expect(after.nextRunAt).toBe('2026-09-28T08:00:00.000Z');
  });

  test('two sweeps at once fire a schedule once', async () => {
    const view = await createWeekly();
    await db
      .update(schema.reportSchedules)
      .set({ nextRunAt: new Date(Date.parse('2026-09-21T08:00:00Z')) })
      .where(eq(schema.reportSchedules.id, view.id));
    const ctx = { timeZone: 'UTC', deliver: false, now: NOW, accessFor: async () => 'all' as const };
    const results = await Promise.all([
      reports.sweepReportSchedules(db as any, ctx),
      reports.sweepReportSchedules(db as any, ctx),
    ]);
    expect(results.reduce((sum, r) => sum + r.fired, 0)).toBe(1);
    expect(await db.select().from(schema.reportSnapshots)).toHaveLength(1);
  });

  test('schedules due at the same minute wait on their narratives side by side', async () => {
    const runAt = new Date(Date.parse('2026-09-21T08:00:00Z'));
    for (const name of ['One', 'Two', 'Three']) {
      const view = await createWeekly({ name, includeNarrative: true });
      await db.update(schema.reportSchedules).set({ nextRunAt: runAt }).where(eq(schema.reportSchedules.id, view.id));
    }
    let waiting = 0;
    let most = 0;
    const narrative = async () => {
      most = Math.max(most, ++waiting);
      await new Promise((resolve) => setTimeout(resolve, 20));
      waiting--;
      return null;
    };
    const ctx = { timeZone: 'UTC', deliver: false, now: NOW, narrative, accessFor: async () => 'all' as const };
    expect(await reports.sweepReportSchedules(db as any, ctx)).toEqual({ fired: 3, failed: 0 });
    expect(most).toBeGreaterThan(1);
  });

  test('a period without runs still sends', async () => {
    const view = await createWeekly();
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const result = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: true,
      now: NOW,
      runAt: Date.parse('2026-08-03T08:00:00Z'),
    });
    expect(result.queued).toBe(2);
    const snapshot = await reports.getReportSnapshot(db as any, result.snapshotId, 'all');
    expect(snapshot.verdict.sentence).toBe('No runs were recorded for this scope in the period.');
  });

  test('a muted schedule keeps its snapshot and sends nothing', async () => {
    const view = await createWeekly({ mutedUntil: new Date(NOW + DAY_MS).toISOString() });
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const result = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: true,
      now: NOW,
    });
    expect(result).toMatchObject({ muted: true, queued: 0 });
    expect(await db.select().from(schema.reportSnapshots)).toHaveLength(1);
  });

  test('a schedule with a share link mints one per snapshot and seals it into every delivery', async () => {
    const view = await createWeekly({ includeShareLink: true });
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const minted: Array<{ snapshotId: number; expiresAt: Date }> = [];
    const runAt = Date.parse('2026-09-21T08:00:00Z');
    const result = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: true,
      now: NOW,
      runAt,
      mintShareLink: async (snapshotId, expiresAt) => {
        minted.push({ snapshotId, expiresAt });
        return 'sealed';
      },
    });
    expect(minted).toEqual([{ snapshotId: result.snapshotId, expiresAt: expect.any(Date) }]);
    // A week after the next firing (2026-09-28 08:00).
    expect(minted[0]!.expiresAt.toISOString()).toBe('2026-10-05T08:00:00.000Z');
    const rows = await db.select().from(schema.notificationDeliveries);
    expect(rows.map((r) => (r.payload as { shareToken?: string }).shareToken)).toEqual(['sealed', 'sealed']);
  });

  test('a share link the minter refuses leaves the deliveries without one; it is asked about the covered projects', async () => {
    const view = await createWeekly({ includeShareLink: true });
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const asked: number[][] = [];
    await reports.runReportSchedule(db as any, row!, {
      access: new Set([1]),
      timeZone: 'UTC',
      deliver: true,
      now: NOW,
      runAt: Date.parse('2026-09-21T08:00:00Z'),
      mintShareLink: async (_snapshotId, _expiresAt, _createdBy, projectIds) => {
        asked.push(projectIds);
        return null;
      },
    });
    expect(asked).toEqual([[1]]);
    const rows = await db.select().from(schema.notificationDeliveries);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => !('shareToken' in (r.payload as object)))).toBe(true);
  });

  test('a monthly report compares with the month before, whatever its length', async () => {
    const view = await createWeekly({ cadence: 'monthly', anchor: 1 });
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const result = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: Date.parse('2026-10-01T09:00:00Z'),
      runAt: Date.parse('2026-10-01T08:00:00Z'),
    });
    expect(result.period).toEqual({ from: '2026-09-01', to: '2026-09-30', firstRun: false });
    const [snapshot] = await db.select().from(schema.reportSnapshots);
    const bundle = snapshot!.bundle as { comparison: { from: string; to: string } };
    expect(bundle.comparison).toMatchObject({ from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' });
  });

  test('a schedule with the AI narrative adds it, or falls back to the verdict', async () => {
    const view = await createWeekly({ includeNarrative: true });
    expect(view.includeNarrative).toBe(true);
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const written = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
      narrative: async () => ({ paragraphs: ['One.', 'Two.', 'Three.'], model: 'm' }),
    });
    const withText = await reports.getReportSnapshot(db as any, written.snapshotId, 'all');
    const narrative = withText.bundle.bands[0]!.widgets[0]!;
    expect(narrative.type).toBe('verdict');
    expect(narrative.blocks.slice(1).map((b) => (b.kind === 'text' ? b.text : ''))).toEqual(['One.', 'Two.', 'Three.']);

    const fallback = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
      narrative: async () => null,
    });
    const withVerdict = await reports.getReportSnapshot(db as any, fallback.snapshotId, 'all');
    const verdictBlock = withVerdict.bundle.bands[0]!.widgets[0]!.blocks[0]!;
    expect(verdictBlock).toMatchObject({ kind: 'text', tone: withVerdict.bundle.verdict.tone });

    await db
      .update(schema.reportSchedules)
      .set({ mutedUntil: new Date(NOW + DAY_MS) })
      .where(eq(schema.reportSchedules.id, view.id));
    const [muted] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    let asked = 0;
    await reports.runReportSchedule(db as any, muted!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
      narrative: async () => {
        asked++;
        return null;
      },
    });
    expect(asked).toBe(0);
  });

  test('run now delivers each click once, keyed by its snapshot', async () => {
    const view = await createWeekly();
    const ctx = { access: 'all' as const, timeZone: 'UTC', deliver: true, now: NOW };
    const first = await reports.runReportScheduleNow(db as any, view.id, admin, ctx);
    const second = await reports.runReportScheduleNow(db as any, view.id, admin, ctx);
    expect(first.period).toEqual({ from: '2026-09-14', to: '2026-09-20', firstRun: false });
    const keys = (await db.select().from(schema.notificationDeliveries)).map((r) => r.dedupeKey);
    expect(keys).toContain(`report:${view.id}:2026-09-20:1:run-${first.snapshotId}`);
    expect(keys).toContain(`report:${view.id}:2026-09-20:1:run-${second.snapshotId}`);
  });

  test('the first firing covers only the days since creation, and says so', async () => {
    const view = await reports.createReportSchedule(
      db as any,
      reports.parseScheduleBody(reports.reportScheduleInputSchema, {
        name: 'New',
        dashboard: 'executive',
        cadence: 'weekly',
        anchor: 1,
        at: '08:00',
        channelIds: [1],
      }),
      {
        actor: admin,
        channels: await channels(),
        access: 'all',
        shareAccess: 'all',
        timeZone: 'UTC',
        now: Date.parse('2026-09-16T15:00:00Z'),
      },
    );
    const [row] = await db.select().from(schema.reportSchedules).where(eq(schema.reportSchedules.id, view.id));
    const result = await reports.runReportSchedule(db as any, row!, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
      runAt: new Date(row!.nextRunAt!).getTime(),
    });
    expect(result.period).toEqual({ from: '2026-09-16', to: '2026-09-20', firstRun: true });
    const snapshot = await reports.getReportSnapshot(db as any, result.snapshotId, 'all');
    expect(snapshot.bundle.limits[0]).toMatch(/^This first scheduled quality report covers only the days since/);
  });
});

describe('the schedule preview', () => {
  const body = { name: 'Weekly', dashboard: 'executive', cadence: 'weekly', anchor: 1, at: '08:00' };
  const preview = (
    extra: Record<string, unknown> = {},
    ctx: Partial<Parameters<typeof reports.previewReportSchedule>[2]> = {},
  ) =>
    reports.previewReportSchedule(
      db as any,
      reports.parseScheduleBody(reports.reportSchedulePreviewSchema, { ...body, ...extra }),
      { actor: admin, access: 'all', timeZone: 'UTC', now: NOW, ...ctx },
    );

  test('is the report Run now would send, and stores and sends nothing', async () => {
    const view = await createWeekly();
    const run = await reports.runReportScheduleNow(db as any, view.id, admin, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
    });
    const sent = (await reports.getReportSnapshot(db as any, run.snapshotId, 'all')).bundle;
    const result = await preview();
    expect(result.period).toEqual(run.period);
    expect(result.bundle).toEqual(sent);
    expect(await db.select().from(schema.reportSnapshots)).toHaveLength(1);
    expect(await db.select().from(schema.notificationDeliveries)).toEqual([]);
  });

  test('needs no channel and no name yet; its links name the instance', async () => {
    const unnamed = await preview({ name: '' }, { baseUrl: 'https://piwi.example/' });
    expect(unnamed.siteUrl).toBe('https://piwi.example');
    const named = await preview();
    expect(named.bundle.title).toBe(`Weekly: ${unnamed.bundle.title}`);
    expect(named.siteUrl).toBeNull();
  });

  test('refuses what saving refuses: a project out of reach, the team dashboard without an owner', async () => {
    const reporter = { id: 11, isAdmin: false, authEnabled: true };
    await expect(
      preview({ scope: { projects: '2' } }, { actor: reporter, access: new Set([1]) }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(preview({ dashboard: 'team' })).rejects.toMatchObject({ statusCode: 400 });
    const team = await preview({ dashboard: 'team', scope: { owner: '@payments' } });
    expect(team.bundle.dashboard.ref).toBe('team');
  });

  test('with no environment picked, the schedule reads the default environments over an All environments dashboard', async () => {
    const { createDashboard, dashboardActorFor } = await import('../../shared/handlers/dashboards');
    const { getBuiltinDashboard } = await import('../../shared/analytics/dashboards');
    const { definition } = getBuiltinDashboard('executive');
    const everyEnvironment = await createDashboard(
      db as any,
      {
        name: 'Every environment',
        visibility: 'shared',
        definition: { ...definition, scope: { ...definition.scope, allEnvironments: true } },
      },
      dashboardActorFor(null, null),
    );
    const dashboard = String(everyEnvironment.id);
    expect(reports.scheduleFilters({})).toMatchObject({ allEnvironments: false });
    expect(reports.scheduleFilters({ environments: 'staging' })).not.toHaveProperty('allEnvironments');
    expect((await preview({ dashboard, scope: {} })).bundle.scope.allEnvironments).toBe(false);
    expect((await preview({ dashboard, scope: { allEnvironments: 'true' } })).bundle.scope.allEnvironments).toBe(true);

    // Stored filters that keep no `allEnvironments` read the default environments too.
    const view = await createWeekly({ dashboard });
    await db
      .update(schema.reportSchedules)
      .set({ scope: { defaultBranchOnly: true, fullRunsOnly: true } })
      .where(eq(schema.reportSchedules.id, view.id));
    const run = await reports.runReportScheduleNow(db as any, view.id, admin, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
    });
    expect((await reports.getReportSnapshot(db as any, run.snapshotId, 'all')).bundle.scope.allEnvironments).toBe(
      false,
    );
  });
});

describe('who may do what', () => {
  const reporter = { id: 11, isAdmin: false, authEnabled: true };

  test('a global schedule needs an administrator and global channels', async () => {
    const input = reports.parseScheduleBody(reports.reportScheduleInputSchema, {
      name: 'x',
      dashboard: 'executive',
      cadence: 'daily',
      at: '08:00',
      channelIds: [1],
      global: true,
    });
    const ctx = {
      actor: reporter,
      channels: await channels(),
      access: new Set([1]),
      shareAccess: new Set([1]),
      timeZone: 'UTC',
    };
    await expect(reports.createReportSchedule(db as any, input, ctx)).rejects.toMatchObject({ statusCode: 403 });
    const adminCtx = { ...ctx, actor: { id: 10, isAdmin: true, authEnabled: true } };
    await expect(
      reports.createReportSchedule(db as any, { ...input, channelIds: [3] }, adminCtx),
    ).rejects.toMatchObject({ statusCode: 400, message: 'Global schedules require global channels' });
  });

  test('a reporter schedules only over projects they can open', async () => {
    const input = reports.parseScheduleBody(reports.reportScheduleInputSchema, {
      name: 'x',
      dashboard: 'executive',
      cadence: 'daily',
      at: '08:00',
      channelIds: [3],
      scope: { projects: '2' },
    });
    const ctx = {
      actor: reporter,
      channels: await channels(),
      access: new Set([1]),
      shareAccess: new Set([1]),
      timeZone: 'UTC',
    };
    await expect(reports.createReportSchedule(db as any, input, ctx)).rejects.toMatchObject({ statusCode: 403 });
    const ok = await reports.createReportSchedule(db as any, { ...input, scope: { projects: '1' } }, ctx);
    expect(ok.global).toBe(false);
    expect(ok.ownerId).toBe(11);
  });

  test('a schedule whose reports carry a share link needs the right to share every project it covers', async () => {
    const input = reports.parseScheduleBody(reports.reportScheduleInputSchema, {
      name: 'x',
      dashboard: 'executive',
      cadence: 'daily',
      at: '08:00',
      channelIds: [3],
      includeShareLink: true,
    });
    const ctx = { actor: reporter, channels: await channels(), access: new Set([1, 2]), timeZone: 'UTC' };
    const refused = { statusCode: 403, message: expect.stringContaining('share link') };
    // Every project it reports on, with no project filter.
    await expect(
      reports.createReportSchedule(db as any, input, { ...ctx, shareAccess: new Set([1]) }),
    ).rejects.toMatchObject(refused);
    // The projects it lists.
    const listed = { ...input, scope: { projects: '2' } };
    await expect(
      reports.createReportSchedule(db as any, listed, { ...ctx, shareAccess: new Set([1]) }),
    ).rejects.toMatchObject(refused);
    const ok = await reports.createReportSchedule(
      db as any,
      { ...listed, scope: { projects: '1' } },
      {
        ...ctx,
        shareAccess: new Set([1]),
      },
    );
    expect(ok.includeShareLink).toBe(true);
    // Without the right, pausing it still works; changing what it covers is refused; turning the link off is allowed.
    const paused = await reports.updateReportSchedule(
      db as any,
      ok.id,
      { active: false },
      { ...ctx, shareAccess: new Set() },
    );
    expect(paused.active).toBe(false);
    await expect(
      reports.updateReportSchedule(db as any, ok.id, { scope: { projects: '1' } }, { ...ctx, shareAccess: new Set() }),
    ).rejects.toMatchObject(refused);
    const off = await reports.updateReportSchedule(
      db as any,
      ok.id,
      { includeShareLink: false },
      {
        ...ctx,
        shareAccess: new Set(),
      },
    );
    expect(off.includeShareLink).toBe(false);
    // Without a share link, no right to share is needed.
    await expect(
      reports.createReportSchedule(
        db as any,
        { ...input, includeShareLink: false },
        { ...ctx, shareAccess: new Set() },
      ),
    ).resolves.toMatchObject({ includeShareLink: false });
  });

  test('the team dashboard needs an owner', async () => {
    const input = reports.parseScheduleBody(reports.reportScheduleInputSchema, {
      name: 'x',
      dashboard: 'team',
      cadence: 'daily',
      at: '08:00',
      channelIds: [1],
    });
    const ctx = {
      actor: admin,
      channels: await channels(),
      access: 'all' as const,
      shareAccess: 'all' as const,
      timeZone: 'UTC',
    };
    await expect(reports.createReportSchedule(db as any, input, ctx)).rejects.toMatchObject({ statusCode: 400 });
    const ok = await reports.createReportSchedule(db as any, { ...input, scope: { owner: '@payments' } }, ctx);
    expect(ok.scope.owner).toBe('@payments');
  });

  test('a snapshot is readable only by who can open every project it covers', async () => {
    const view = await createWeekly();
    const { snapshotId } = await reports.runReportScheduleNow(db as any, view.id, admin, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
    });
    await expect(reports.getReportSnapshot(db as any, snapshotId, new Set([1]))).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(await reports.listReportSnapshots(db as any, new Set([1]))).toEqual([]);
    expect((await reports.listReportSnapshots(db as any, new Set([1, 2]))).map((s) => s.id)).toEqual([snapshotId]);
  });

  test('a schedule counts how many of its latest reports were opened, in Piwi or through a share link', async () => {
    const view = await createWeekly();
    const fire = async (days: number) =>
      (
        await reports.runReportScheduleNow(db as any, view.id, admin, {
          access: 'all',
          timeZone: 'UTC',
          deliver: false,
          now: NOW + days * DAY_MS,
        })
      ).snapshotId;
    const ids = [await fire(0), await fire(7), await fire(14), await fire(21)];
    const readership = async () =>
      (await reports.getReportSchedule(db as any, view.id, admin, await channels())).recentReports;
    expect(await readership()).toEqual({ count: 3, opened: 0 });

    // Reading the oldest changes nothing: it is not one of the latest three.
    await reports.getReportSnapshot(db as any, ids[0]!, 'all', { touch: true });
    // A check on the way to something else is not a read.
    await reports.getReportSnapshot(db as any, ids[3]!, 'all');
    expect(await readership()).toEqual({ count: 3, opened: 0 });

    await reports.getReportSnapshot(db as any, ids[3]!, 'all', { touch: true });
    await db.insert(schema.shareLinks).values({
      tokenHash: 'readership',
      tokenPrefix: 'psl_read',
      entityKind: 'report',
      entityId: ids[2]!,
      viewCount: 2,
    });
    expect(await readership()).toEqual({ count: 3, opened: 2 });
  });

  test('the list finds the snapshots of a reader behind more than a page of ones they cannot open', async () => {
    const view = await createWeekly();
    const { snapshotId } = await reports.runReportScheduleNow(db as any, view.id, admin, {
      access: 'all',
      timeZone: 'UTC',
      deliver: false,
      now: NOW,
    });
    const [global] = await db.select().from(schema.reportSnapshots).where(eq(schema.reportSnapshots.id, snapshotId));
    const { id: _id, ...row } = global!;
    // One older snapshot of project 1 alone, then 250 newer ones over projects 1 and 2.
    const [own] = await db
      .insert(schema.reportSnapshots)
      .values({ ...row, projectIds: [1], generatedAt: new Date(NOW - 10 * DAY_MS) })
      .returning({ id: schema.reportSnapshots.id });
    await db
      .insert(schema.reportSnapshots)
      .values(Array.from({ length: 250 }, (_, i) => ({ ...row, generatedAt: new Date(NOW - i * 60_000) })));

    const listed = await reports.listReportSnapshots(db as any, new Set([1]), { limit: 10 });
    expect(listed.map((s) => s.id)).toEqual([own!.id]);
    expect(await reports.listReportSnapshots(db as any, 'all', { limit: 10 })).toHaveLength(10);

    // Pages follow each other with no gap or repeat; a snapshot stored without a head reads it from its bundle.
    await db.update(schema.reportSnapshots).set({ summary: null }).where(eq(schema.reportSnapshots.id, own!.id));
    const first = await reports.listReportSnapshotPage(db as any, 'all', { limit: '100' });
    const second = await reports.listReportSnapshotPage(db as any, 'all', { limit: '100', before: first.nextBefore });
    const third = await reports.listReportSnapshotPage(db as any, 'all', { limit: '100', before: second.nextBefore });
    const ids = [...first.items, ...second.items, ...third.items].map((s) => s.id);
    expect(ids).toHaveLength(252);
    expect(new Set(ids).size).toBe(252);
    expect(third.nextBefore).toBeNull();
    expect(third.items.at(-1)!.id).toBe(own!.id);
    expect(third.items.at(-1)!.title).toBe(first.items[0]!.title);
    // A snapshot with no project list covers every project.
    expect(reports.canReadSnapshot(null, new Set([1]))).toBe(false);
    expect(reports.canReadSnapshot(null, 'all')).toBe(true);
  });
});

describe('the Test Map widgets', () => {
  test('a project that declined the Test Map is left out', async () => {
    const data = (await runAnalyticsWidget(db as any, 'scenario-gaps', parseAnalyticsScope({}), 'all')) as any;
    expect(data.projects).toBe(1);
    expect(data.declined).toBe(1);
    expect(data.byClass).toEqual([{ class: 'blind-spot', count: 1 }]);
  });

  test('the gaps digest lists the new gaps of each project in the period', async () => {
    const bundle = await collectReportBundle(db as any, {
      dashboard: 'gaps-digest',
      scope: parseAnalyticsScope({ period: 'last-7d' }),
      now: NOW,
    });
    const widget = reportWidgets(bundle).find((w) => w.type === 'new-gaps')!;
    const table = widget.blocks[0] as any;
    expect(table.rows.map((r: any) => r.cells.gap)).toEqual(['POST /api/orders only succeeds']);
  });

  test('no project with the Test Map: the engineering report has no scenario gaps widget', async () => {
    const bundle = await collectReportBundle(db as any, {
      dashboard: 'engineering',
      scope: parseAnalyticsScope({ projects: '2' }),
      now: NOW,
    });
    expect(reportWidgets(bundle).some((w) => w.type === 'scenario-gaps')).toBe(false);
    expect(bundle.bands.some((b) => b.title === 'Scenario gaps')).toBe(false);
  });
});

describe('scheduleShareLinkAllowed', () => {
  test('needs share:create on the listed projects, or on every project the owner reports on', async () => {
    const { scheduleShareLinkAllowed } = await import('../../shared/reports/schedule');
    expect(scheduleShareLinkAllowed(new Set([1, 2]), 'all', [])).toBe(true);
    expect(scheduleShareLinkAllowed(new Set([1, 2]), new Set([1]), [1])).toBe(true);
    expect(scheduleShareLinkAllowed(new Set([1, 2]), new Set([1]), [2])).toBe(false);
    expect(scheduleShareLinkAllowed(new Set([1, 2]), new Set([1]), null)).toBe(false);
    expect(scheduleShareLinkAllowed(new Set([1]), new Set([1, 2]), null)).toBe(true);
    expect(scheduleShareLinkAllowed('all', new Set([1, 2]), null)).toBe(false);
  });
});
