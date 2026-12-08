import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { projects, testCases, testRuns, testRunsCases } from '../../../server/database/schema';
import type { DrizzleDB } from '../db';
import { percentile } from '../../utils/stats';
import type { AnalyticsScope } from '../../analytics/scope';
import type { AnalyticsMover, AnalyticsMoverKind, AnalyticsMovers } from '../../analytics/types';
import { MOVERS_MAX_ROWS, moversOptionsSchema } from '../../analytics/registry';
import {
  analyticsFlakySql,
  contextRunConditions,
  getAnalyticsContext,
  type AnalyticsContext,
  type ProjectAccess,
} from './common';

/** A duration moves when it changes by more than this share. */
export const MOVER_DURATION_CHANGE = 0.25;
/** Executions a test needs in each period before its duration is compared. */
const MIN_EXECUTIONS = 2;
/** Durations under this are noise at any ratio. */
const MIN_DURATION_MS = 200;
/** Passed executions a test needs in each period before its p95 is compared. */
const MIN_TAIL_EXECUTIONS = 10;
/** The most tests whose durations are read to compare their p95: the largest rises of their slowest pass first. */
const MAX_TAIL_CANDIDATES = 200;

/** The movers' group labels; a report translates them. */
export const MOVER_LABELS: Record<AnalyticsMoverKind, string> = {
  'became-flaky': 'Became flaky',
  'stopped-flaky': 'Stopped being flaky',
  slower: 'Got slower',
  'p95-slower': 'p95 got slower',
  faster: 'Got faster',
};

interface TestStability {
  projectId: number;
  testCaseId: number;
  executions: number;
  flaky: number;
  /** Average duration of the passing executions; null without one. */
  avgPassedMs: number | null;
  passed: number;
  /** The slowest passing execution; null without one. */
  maxPassedMs: number | null;
}

/** Per test, over `[fromMs, toMs)`: executions, flaky executions and the average passed duration. */
async function loadStability(
  db: DrizzleDB,
  ctx: AnalyticsContext,
  fromMs: number,
  toMs: number,
): Promise<Map<string, TestStability>> {
  const out = new Map<string, TestStability>();
  if (ctx.allowed !== 'all' && ctx.allowed.length === 0) return out;
  const conditions: SQL[] = [...contextRunConditions(ctx, fromMs, toMs)];
  if (ctx.testFilter?.browsers) conditions.push(inArray(testRunsCases.browserName, ctx.testFilter.browsers));
  const rows: Array<{
    projectId: number;
    testCaseId: number;
    executions: number;
    flaky: number;
    avgPassedMs: number | null;
    passed: number;
    maxPassedMs: number | null;
  }> = await db
    .select({
      projectId: testRuns.projectId,
      testCaseId: testRunsCases.testCaseId,
      executions: sql<number>`count(*)`,
      flaky: sql<number>`sum(case when ${analyticsFlakySql()} then 1 else 0 end)`,
      avgPassedMs: sql<
        number | null
      >`avg(case when ${testRunsCases.status} = 'passed' then ${testRunsCases.duration} end)`,
      passed: sql<number>`sum(case when ${testRunsCases.status} = 'passed' then 1 else 0 end)`,
      maxPassedMs: sql<
        number | null
      >`max(case when ${testRunsCases.status} = 'passed' then ${testRunsCases.duration} end)`,
    })
    .from(testRunsCases)
    .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
    .where(and(...conditions))
    .groupBy(testRuns.projectId, testRunsCases.testCaseId);
  const ids = ctx.testFilter?.testCaseIds;
  for (const row of rows) {
    if (ids && !ids.get(row.projectId)?.has(row.testCaseId)) continue;
    out.set(`${row.projectId}:${row.testCaseId}`, {
      projectId: row.projectId,
      testCaseId: row.testCaseId,
      executions: Number(row.executions),
      flaky: Number(row.flaky ?? 0),
      avgPassedMs: row.avgPassedMs == null ? null : Math.round(Number(row.avgPassedMs)),
      passed: Number(row.passed ?? 0),
      maxPassedMs: row.maxPassedMs == null ? null : Number(row.maxPassedMs),
    });
  }
  return out;
}

/**
 * The tests whose 95th-percentile passed duration may have risen: enough
 * passes in both periods, an average that did not move (a moved average is
 * already *Got slower*), and a slowest pass that rose by more than the change
 * threshold. The largest rises first, at most `MAX_TAIL_CANDIDATES`.
 */
function tailCandidates(current: Map<string, TestStability>, previous: Map<string, TestStability>): string[] {
  const rises: Array<{ key: string; rise: number }> = [];
  for (const [key, now] of current) {
    const before = previous.get(key);
    if (!before || now.passed < MIN_TAIL_EXECUTIONS || before.passed < MIN_TAIL_EXECUTIONS) continue;
    if (now.maxPassedMs == null || before.maxPassedMs == null || before.maxPassedMs <= 0) continue;
    if (now.avgPassedMs != null && before.avgPassedMs != null && before.avgPassedMs > 0) {
      if (Math.abs(now.avgPassedMs - before.avgPassedMs) / before.avgPassedMs > MOVER_DURATION_CHANGE) continue;
    }
    if ((now.maxPassedMs - before.maxPassedMs) / before.maxPassedMs > MOVER_DURATION_CHANGE) {
      rises.push({ key, rise: now.maxPassedMs - before.maxPassedMs });
    }
  }
  return rises
    .sort((a, b) => b.rise - a.rise)
    .slice(0, MAX_TAIL_CANDIDATES)
    .map((r) => r.key);
}

/** The 95th-percentile passed duration of each of `keys` (`projectId:testCaseId`) over `[fromMs, toMs)`. */
async function loadPassedP95(
  db: DrizzleDB,
  ctx: AnalyticsContext,
  fromMs: number,
  toMs: number,
  keys: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (keys.length === 0) return out;
  const testCaseIds = [...new Set(keys.map((key) => Number(key.split(':')[1])))];
  const conditions: SQL[] = [
    ...contextRunConditions(ctx, fromMs, toMs),
    inArray(testRunsCases.testCaseId, testCaseIds),
    sql`${testRunsCases.status} = 'passed'`,
  ];
  if (ctx.testFilter?.browsers) conditions.push(inArray(testRunsCases.browserName, ctx.testFilter.browsers));
  const rows: Array<{ projectId: number; testCaseId: number; duration: number | null }> = await db
    .select({ projectId: testRuns.projectId, testCaseId: testRunsCases.testCaseId, duration: testRunsCases.duration })
    .from(testRunsCases)
    .innerJoin(testRuns, eq(testRunsCases.testRunId, testRuns.id))
    .where(and(...conditions));
  const durations = new Map<string, number[]>();
  for (const row of rows) {
    if (row.duration == null) continue;
    const key = `${row.projectId}:${row.testCaseId}`;
    const list = durations.get(key) ?? [];
    list.push(Number(row.duration));
    durations.set(key, list);
  }
  for (const [key, list] of durations)
    out.set(
      key,
      percentile(
        [...list].sort((a, b) => a - b),
        95,
      ),
    );
  return out;
}

/** The tests whose p95 passed duration rose by more than the change threshold. */
function findTailMovers(
  keys: string[],
  current: Map<string, TestStability>,
  nowP95: Map<string, number>,
  beforeP95: Map<string, number>,
): Move[] {
  const moves: Move[] = [];
  for (const key of keys) {
    const now = nowP95.get(key);
    const before = beforeP95.get(key);
    const test = current.get(key);
    if (now == null || before == null || !test || before <= 0 || Math.max(now, before) < MIN_DURATION_MS) continue;
    const change = (now - before) / before;
    if (change <= MOVER_DURATION_CHANGE) continue;
    moves.push({
      testCaseId: test.testCaseId,
      projectId: test.projectId,
      kind: 'p95-slower',
      before,
      after: now,
      changePct: Math.round(change * 100),
      rank: now - before,
    });
  }
  return moves;
}

type Move = Omit<AnalyticsMover, 'projectName' | 'title' | 'filePath'> & { kind: AnalyticsMoverKind; rank: number };

/**
 * The tests that moved against the comparison period: pure over the two
 * periods' per-test numbers. A test became flaky when it flaked now and never
 * before (having run before), stopped when the reverse; it got slower or
 * faster when its average passed duration changed by more than 25 %.
 */
export function findMovers(current: Map<string, TestStability>, previous: Map<string, TestStability>): Move[] {
  const moves: Move[] = [];
  for (const [key, now] of current) {
    const before = previous.get(key);
    if (!before) continue;
    const base = { testCaseId: now.testCaseId, projectId: now.projectId };
    const rateNow = now.flaky / now.executions;
    const rateBefore = before.flaky / before.executions;
    if (now.flaky > 0 && before.flaky === 0) {
      moves.push({
        ...base,
        kind: 'became-flaky',
        before: 0,
        after: round2(rateNow),
        changePct: null,
        rank: now.flaky,
      });
    } else if (now.flaky === 0 && before.flaky > 0) {
      moves.push({
        ...base,
        kind: 'stopped-flaky',
        before: round2(rateBefore),
        after: 0,
        changePct: null,
        rank: before.flaky,
      });
    }
    if (
      now.avgPassedMs !== null &&
      before.avgPassedMs !== null &&
      now.executions >= MIN_EXECUTIONS &&
      before.executions >= MIN_EXECUTIONS &&
      Math.max(now.avgPassedMs, before.avgPassedMs) >= MIN_DURATION_MS &&
      before.avgPassedMs > 0
    ) {
      const change = (now.avgPassedMs - before.avgPassedMs) / before.avgPassedMs;
      if (Math.abs(change) > MOVER_DURATION_CHANGE) {
        moves.push({
          ...base,
          kind: change > 0 ? 'slower' : 'faster',
          before: before.avgPassedMs,
          after: now.avgPassedMs,
          changePct: Math.round(change * 100),
          // The biggest absolute time moved first.
          rank: Math.abs(now.avgPassedMs - before.avgPassedMs),
        });
      }
    }
  }
  return moves;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Tests that became flaky, stopped being flaky, got slower or faster by more
 * than 25 % against the comparison period, on average or, with the average
 * flat, at their 95th percentile. Read from the stored runs, so the
 * two periods reach back only as far as retention keeps them; each direction
 * keeps its top rows, at most 25.
 */
export async function getAnalyticsMovers(
  db: DrizzleDB,
  scope: AnalyticsScope,
  access: ProjectAccess = 'all',
  rawOptions: unknown = {},
): Promise<AnalyticsMovers> {
  const { limit } = moversOptionsSchema.parse(rawOptions ?? {});
  const ctx = await getAnalyticsContext(db, scope, access);
  const kinds = Object.keys(MOVER_LABELS) as AnalyticsMoverKind[];
  const comparison = ctx.comparison;
  if (!comparison) return { groups: [], comparisonLabel: null };

  const [current, previous] = await Promise.all([
    loadStability(db, ctx, ctx.period.from.getTime(), ctx.period.to.getTime()),
    loadStability(db, ctx, comparison.from.getTime(), comparison.to.getTime()),
  ]);
  const candidates = tailCandidates(current, previous);
  const [nowP95, beforeP95] = await Promise.all([
    loadPassedP95(db, ctx, ctx.period.from.getTime(), ctx.period.to.getTime(), candidates),
    loadPassedP95(db, ctx, comparison.from.getTime(), comparison.to.getTime(), candidates),
  ]);
  const moves = [...findMovers(current, previous), ...findTailMovers(candidates, current, nowP95, beforeP95)];
  const cap = Math.min(limit, MOVERS_MAX_ROWS);
  const kept = kinds.flatMap((kind) =>
    moves
      .filter((m) => m.kind === kind)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, cap),
  );

  const caseIds = [...new Set(kept.map((m) => m.testCaseId))];
  const details: Array<{
    id: number;
    title: string;
    filePath: string;
    projectName: string;
    projectLabel: string | null;
  }> =
    caseIds.length > 0
      ? await db
          .select({
            id: testCases.id,
            title: testCases.title,
            filePath: testCases.filePath,
            projectName: projects.name,
            projectLabel: projects.label,
          })
          .from(testCases)
          .innerJoin(projects, eq(testCases.projectId, projects.id))
          .where(inArray(testCases.id, caseIds))
      : [];
  const byId = new Map(details.map((d) => [d.id, d]));

  return {
    comparisonLabel: comparison.label,
    groups: kinds
      .map((kind) => ({
        kind,
        label: MOVER_LABELS[kind],
        items: kept
          .filter((m) => m.kind === kind)
          .map(({ kind: _kind, rank: _rank, ...m }) => {
            const d = byId.get(m.testCaseId);
            return {
              ...m,
              projectName: d ? d.projectLabel || d.projectName : `Project ${m.projectId}`,
              title: d?.title ?? `Test ${m.testCaseId}`,
              filePath: d?.filePath ?? '',
            };
          }),
      }))
      .filter((g) => g.items.length > 0),
  };
}
