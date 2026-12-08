import { scopeAllows, type ProjectScope } from '../project-access';

/**
 * Whether a caller whose projects are `scope` can open the project a notification event is about. An event naming no
 * project reaches nobody.
 */
export function opensEveryProject(scope: ProjectScope, event: Record<string, unknown>): boolean {
  return typeof event.projectId === 'number' && scopeAllows(scope, event.projectId);
}
