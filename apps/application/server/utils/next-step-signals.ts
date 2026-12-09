import type { H3Event } from 'h3';
import type { NextStepSignalSources } from '#shared/handlers/next-step-signals';
import type { DbClient } from '../database';
import { holdsProjectPermission } from './project-access';
import { requestCredentialActor } from './credentials';
import { resolveAiConfig } from './ai-provider';
import { ciDispatchAvailability } from './ci-rerun';

/**
 * How the server answers the Next step's signals for a request on `projectId`: the instance's AI configuration, and
 * the CI dispatches the requesting user may start. An API key never starts an action on a per-user credential, so one
 * is offered to it as unavailable.
 */
export async function serverNextStepSignalSources(
  event: H3Event,
  db: DbClient,
  projectId: number,
  user: { id: number },
): Promise<NextStepSignalSources> {
  const actor = requestCredentialActor(event, user);
  return {
    aiConfigured: async () => (await resolveAiConfig(db)) != null,
    mayDispatch: await holdsProjectPermission(event, projectId, ['run:control']),
    ciAvailable: async (source) =>
      (await ciDispatchAvailability(db, projectId, source, user.id, actor))?.available ?? false,
  };
}
