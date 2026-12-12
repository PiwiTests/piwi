import { and, asc, eq, isNull } from 'drizzle-orm';
import { environments, projects } from '../../server/database/schema';
import { storedRunVariables, type RunVariable } from '#shared/run-variables';
import { ciRunVariableOffers, type CiRunVariables } from '#shared/ci-run-variables';
import type { DrizzleDB } from './db';
import { projectDefaultBranch } from '../../server/utils/scm/stored-default-branch';
import { loadLatestCiRunner } from './environment-snapshots';

/** A project's run variables, in their order (`[]` for none), or null for a project that does not exist. */
export async function readProjectRunVariables(db: DrizzleDB, projectId: number): Promise<RunVariable[] | null> {
  const [row] = await db
    .select({ runVariables: projects.runVariables })
    .from(projects)
    .where(eq(projects.id, projectId));
  return row ? storedRunVariables(row.runVariables) : null;
}

/** The run variables of the project's environments still in its pickers, in their order. */
async function readEnvironmentRunVariables(db: DrizzleDB, projectId: number) {
  const rows = await db
    .select({ name: environments.name, runVariables: environments.runVariables })
    .from(environments)
    .where(and(eq(environments.projectId, projectId), isNull(environments.archivedAt)))
    .orderBy(asc(environments.position), asc(environments.id));
  return rows.map((row) => ({ name: row.name, runVariables: storedRunVariables(row.runVariables) }));
}

/**
 * CI's time zone and locale as the project's run variables could set them (`ciRunVariableOffers`): from the runner
 * snapshot of the project's latest CI run on its default branch (the stored one, else the branch most of its runs are
 * on), each offered only when the project's run variables do not already hold its value. Null for a project that does
 * not exist.
 */
export async function readCiRunVariables(db: DrizzleDB, projectId: number): Promise<CiRunVariables | null> {
  const current = await readProjectRunVariables(db, projectId);
  if (!current) return null;
  const branch = await projectDefaultBranch(db, projectId);
  const latest = await loadLatestCiRunner(db, projectId, branch);
  if (!latest) return { run: null, offers: [] };
  return {
    run: { id: latest.runId, branch, startTime: latest.startTime },
    offers: ciRunVariableOffers(latest.runner, current, await readEnvironmentRunVariables(db, projectId)),
  };
}
