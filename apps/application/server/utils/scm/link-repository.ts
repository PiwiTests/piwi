import { eq } from 'drizzle-orm';
import { projects } from '../../database/schema';
import { normalizeGitUrl, repositoryUrlFromRemote } from './git-url';
import type { DrizzleDB } from '#shared/handlers/db';

/** A pinned repository as the address its pages open at: with the port an `http(s)` remote names. */
export function linkRepositoryUrl(pinned: string | null | undefined): string | null {
  const repository = repositoryUrlFromRemote(pinned);
  if (!repository) return null;
  try {
    const port = new URL(normalizeGitUrl(pinned) ?? '').port;
    if (!port) return repository;
    const url = new URL(repository);
    url.port = port;
    return url.toString().replace(/\/$/, '');
  } catch {
    return repository;
  }
}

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
  return linkRepositoryUrl(row?.pinned);
}
