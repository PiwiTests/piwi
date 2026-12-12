import { eq } from 'drizzle-orm';
import { projects } from '../../database/schema';
import { repositoryUrlFromRemote } from './git-url';
import type { DrizzleDB } from '#shared/handlers/db';

/**
 * The repository a link to a commit of the project points at: its pinned repository (`projects.repository_url`), or
 * null while it has none. A run's own `scm.remoteUrl` never picks the host a link opens.
 */
export async function projectLinkRepositoryUrl(db: DrizzleDB, projectId: number): Promise<string | null> {
  const [row] = await db
    .select({ pinned: projects.repositoryUrl })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return repositoryUrlFromRemote(row?.pinned);
}
