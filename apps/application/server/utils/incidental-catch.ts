/**
 * *Incidental catch*, read from a recorded fix: the change that fixed a failure
 * cluster names its cause, and when none of the tests that caught it is about
 * that cause, they caught it by accident. A refactor of those tests would lose
 * the catch, so the gap asks for a test of the cause itself.
 *
 * The cause is the diagnosed patch's files the fixing change touched, else the
 * files the fixing change touched, when there are few enough to name a cause.
 * A fixing change that touched a test file raises nothing: the fix came with
 * its test, or the failure was the test's own.
 */

import { and, eq, inArray, isNull } from 'drizzle-orm';
import { graphEdges, graphNodes, testCases } from '../database/schema';
import type { DbClient } from '../database';
import { detectIncidentalCatch, rankGap, upsertScenarioGaps } from '#shared/handlers/scenario-gaps';
import { filePageTarget, fileRouteTarget, pageKeyMatchesTarget, routeKeyMatchesTarget } from '#shared/graph';
import { causeNamedByTests, incidentalCatchCauses, testIdentity } from '#shared/incidental-catch-rule';

export interface FixCatchInput {
  projectId: number;
  runId: number;
  clusterId: number;
  /** The tests the cluster covers: the ones that caught it. */
  caseIds: number[];
  /** The diagnosed patch's files, when the fix verified the diagnosis. */
  diagnosedFiles: string[];
  /** The files the fixing change touched; null when the range could not be read. */
  changedFiles: string[] | null;
}

/**
 * Raise *incidental catch* for a recorded fix whose cause none of the catching
 * tests is about, by name (title, suite, tags, feature, file) or by reach (the
 * route or page the cause file serves). Returns whether it raised the gap.
 */
export async function recordIncidentalCatch(db: DbClient, input: FixCatchInput): Promise<boolean> {
  const causes = incidentalCatchCauses(input.changedFiles ?? [], input.diagnosedFiles);
  if (causes.length === 0 || input.caseIds.length === 0) return false;

  const tests = await db
    .select({
      id: testCases.id,
      title: testCases.title,
      suitePath: testCases.suitePath,
      tags: testCases.tags,
      feature: testCases.feature,
      filePath: testCases.filePath,
    })
    .from(testCases)
    .where(and(eq(testCases.projectId, input.projectId), inArray(testCases.id, input.caseIds)));
  if (tests.length === 0) return false;
  const named = causeNamedByTests(causes, tests.map(testIdentity));
  if (named || (await testsReachCauses(db, input.projectId, input.caseIds, causes))) return false;

  const gaps = detectIncidentalCatch([
    {
      clusterId: input.clusterId,
      causeFile: causes[0]!,
      catcherTitle: tests[0]!.title,
      causeInAffectedIdentity: false,
    },
  ]).map((gap) => rankGap(gap, {}));
  await upsertScenarioGaps(db, input.projectId, gaps, { runId: input.runId });
  return true;
}

/** True when one of the tests reaches a route or page a cause file serves. */
async function testsReachCauses(
  db: DbClient,
  projectId: number,
  caseIds: number[],
  causes: string[],
): Promise<boolean> {
  const routeTargets = causes.map(fileRouteTarget).filter((t) => t != null);
  const pageTargets = causes.map(filePageTarget).filter((t) => t != null);
  if (routeTargets.length === 0 && pageTargets.length === 0) return false;
  const nodes = await db
    .select({ kind: graphNodes.kind, key: graphNodes.key })
    .from(graphNodes)
    .where(
      and(eq(graphNodes.projectId, projectId), isNull(graphNodes.branch), inArray(graphNodes.kind, ['route', 'page'])),
    );
  const served = nodes.filter((n) =>
    n.kind === 'route'
      ? routeTargets.some((t) => routeKeyMatchesTarget(t, n.key))
      : pageTargets.some((t) => pageKeyMatchesTarget(t, n.key)),
  );
  if (served.length === 0) return false;
  const reached = await db
    .select({ toKind: graphEdges.toKind, toKey: graphEdges.toKey })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.projectId, projectId),
        eq(graphEdges.kind, 'reaches'),
        eq(graphEdges.fromKind, 'test'),
        isNull(graphEdges.branch),
        inArray(
          graphEdges.fromKey,
          caseIds.map((id) => String(id)),
        ),
      ),
    );
  return reached.some((e) => served.some((n) => n.kind === e.toKind && n.key === e.toKey));
}
