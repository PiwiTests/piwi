import { eq } from 'drizzle-orm';
import { projects, testRuns } from '../../database/schema';
import { repositoryUrlFromRemote } from './git-url';
import type { DrizzleDB } from '#shared/handlers/db';

/**
 * The repository a link to a commit of a run's project points at: the project's pinned repository
 * (`projects.repository_url`), or null while it has none. A run's own `scm.remoteUrl` never picks the host a link
 * opens.
 */
export async function runLinkRepositoryUrl(db: DrizzleDB, runId: number | null): Promise<string | null> {
  if (runId == null) return null;
  const [row] = await db
    .select({ pinned: projects.repositoryUrl })
    .from(testRuns)
    .innerJoin(projects, eq(projects.id, testRuns.projectId))
    .where(eq(testRuns.id, runId))
    .limit(1);
  return repositoryUrlFromRemote(row?.pinned);
}
