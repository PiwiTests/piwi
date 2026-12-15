import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { getAppSetting } from '../app-settings';
import {
  DEFAULT_PR_FEEDBACK,
  PR_FEEDBACK_KEY,
  resolvePrFeedbackSettings,
  type PrFeedbackSettings,
} from '#shared/pr-feedback';
import { projects } from '../../database/schema';
import type { DbClient } from '../../database';
import { sameRepository } from './git-url';

/** Read the resolved settings, falling back to the (disabled) defaults. */
export async function getPrFeedbackSettings(db: DbClient): Promise<PrFeedbackSettings> {
  const stored = await getAppSetting<Partial<PrFeedbackSettings>>(db, PR_FEEDBACK_KEY);
  return stored ? resolvePrFeedbackSettings(stored) : { ...DEFAULT_PR_FEEDBACK };
}

/**
 * What a run's commit status contexts and check run name carry after the names of the settings (`withSuite`): the
 * project's name when another project of the instance pins the same repository, then the run's suite (`web / smoke`).
 * Null when neither applies.
 */
export async function feedbackNameScope(db: DbClient, projectId: number, suite: string | null): Promise<string | null> {
  const [project] = await db
    .select({ name: projects.name, repositoryUrl: projects.repositoryUrl })
    .from(projects)
    .where(eq(projects.id, projectId));
  let shared = false;
  if (project?.repositoryUrl) {
    const others = await db
      .select({ repositoryUrl: projects.repositoryUrl })
      .from(projects)
      .where(and(isNotNull(projects.repositoryUrl), ne(projects.id, projectId)));
    shared = others.some((other) => sameRepository(other.repositoryUrl, project.repositoryUrl));
  }
  const name = shared ? project!.name.replace(/\s+/g, ' ').trim().slice(0, 100) : null;
  return [name, suite].filter(Boolean).join(' / ') || null;
}
