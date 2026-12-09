/**
 * The signals the Next step of an execution's page and of a cluster's page reads beyond the stored failure (whether
 * AI diagnosis is configured, whether a CI re-run and a Flake Lab CI run can start), gathered one way for the
 * server's routes and the demo's. Each side passes its own answers; a CI run is offered only to a viewer who may
 * start one, and an answer that fails reads as not available.
 */
import { eq } from 'drizzle-orm';
import { failureClusters, testRunsCases } from '../../server/database/schema';
import type { CiDispatchSource } from '#shared/ci-dispatch-request';
import type { DrizzleDB } from './db';

/** How a side answers the questions behind the signals. */
export interface NextStepSignalSources {
  /** Whether AI diagnosis is configured. */
  aiConfigured: () => Promise<boolean>;
  /** Whether the viewer holds `run:control` on the project. */
  mayDispatch: boolean;
  /** Whether a CI dispatch from `source` can be started. */
  ciAvailable: (source: CiDispatchSource) => Promise<boolean>;
}

const orFalse = (answer: Promise<boolean>) => answer.catch(() => false);

/** The signals `getTestRunCase` reads for execution `executionId`. */
export async function executionNextStepSignals(
  db: DrizzleDB,
  executionId: number,
  sources: NextStepSignalSources,
): Promise<{ aiConfigured: boolean; ciRerunAvailable: boolean; flakeLabCiAvailable: boolean }> {
  const [row] = await db
    .select({ testCaseId: testRunsCases.testCaseId })
    .from(testRunsCases)
    .where(eq(testRunsCases.id, executionId));
  const dispatch = row != null && sources.mayDispatch;
  const testCaseId = row?.testCaseId ?? null;
  const [aiConfigured, ciRerunAvailable, flakeLabCiAvailable] = await Promise.all([
    orFalse(sources.aiConfigured()),
    dispatch ? orFalse(sources.ciAvailable({ from: 'execution', executionId, scope: 'test' })) : false,
    dispatch && testCaseId != null
      ? orFalse(sources.ciAvailable({ from: 'flake-lab', testCaseId, flakeLab: 'reproduce' }))
      : false,
  ]);
  return { aiConfigured, ciRerunAvailable, flakeLabCiAvailable };
}

/** The signals `getFailureCluster` reads for cluster `clusterId`; the Flake Lab's is asked per affected test. */
export async function clusterNextStepSignals(
  db: DrizzleDB,
  clusterId: number,
  sources: NextStepSignalSources,
): Promise<{
  aiConfigured: boolean;
  ciRerunAvailable: boolean;
  flakeLabCiAvailable: ((testCaseId: number) => Promise<boolean>) | undefined;
}> {
  const [row] = await db
    .select({ id: failureClusters.id })
    .from(failureClusters)
    .where(eq(failureClusters.id, clusterId));
  const [aiConfigured, ciRerunAvailable] = await Promise.all([
    orFalse(sources.aiConfigured()),
    row && sources.mayDispatch ? orFalse(sources.ciAvailable({ from: 'cluster', clusterId })) : false,
  ]);
  return {
    aiConfigured,
    ciRerunAvailable,
    flakeLabCiAvailable: sources.mayDispatch
      ? (testCaseId) => orFalse(sources.ciAvailable({ from: 'flake-lab', testCaseId, flakeLab: 'reproduce' }))
      : undefined,
  };
}
