import { requireResolvedProjectAccess, requireRouteId, resolveClusterProjectId } from '../../utils/project-access';
import { getFailureCluster } from '#shared/handlers/failure-clusters';
import { clusterNextStepSignals } from '#shared/handlers/next-step-signals';
import { resolveOwners } from '../../utils/scm/ownership';
import { serverNextStepSignalSources } from '../../utils/next-step-signals';

defineRouteMeta({
  openAPI: {
    tags: ['Failure Clusters'],
    summary: 'Get failure cluster detail',
    description:
      "Returns detailed information about a failure cluster including affected tests, last seen run status, project info, and diagnosis. `latestHeadline` is the one-line headline of the cluster's latest occurrence (`source: 'latest'`), or of its stored sample error (`source: 'first'`) when that execution has no error, with the run it comes from.",
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'cluster ID');
  const { db, projectId, user } = await requireResolvedProjectAccess(
    event,
    id,
    resolveClusterProjectId,
    'Failure cluster',
  );

  // The next-step policy reads whether AI diagnosis, a CI re-run and a Flake Lab CI run are available.
  const signals = await clusterNextStepSignals(db, id, await serverNextStepSignalSources(event, db, projectId, user));

  const result = (await getFailureCluster(db, id, signals)) as Awaited<ReturnType<typeof getFailureCluster>> & {
    owner: { name: string; source: 'annotation' | 'codeowners' } | null;
  };
  if (!result) throw apiError({ statusCode: 404, message: 'Failure cluster not found' });

  // No `piwi:owner` annotation on the tests? The repository's CODEOWNERS still
  // names one for the representative spec file.
  const repFilePath = result.affectedTestCases[0]?.filePath;
  if (!result.owner && repFilePath) {
    const test = { filePath: repFilePath, owner: null };
    const resolved = await resolveOwners(db, projectId, [test]).catch(() => new Map());
    const owner = resolved.get(test)?.owner;
    if (owner) result.owner = { name: owner, source: 'codeowners' };
  }

  return result;
});
