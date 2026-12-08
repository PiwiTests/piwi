import { getTestRunCase } from '#shared/handlers/test-cases';
import { executionNextStepSignals } from '#shared/handlers/next-step-signals';
import { requireResolvedProjectAccess, requireRouteId, resolveTestRunCaseProjectId } from '../../utils/project-access';
import { resolveWastedSettings } from '../../utils/wasted-settings';
import { codeownersOwnerResolver } from '../../utils/scm/ownership';
import { serverNextStepSignalSources } from '../../utils/next-step-signals';

defineRouteMeta({
  openAPI: {
    tags: ['Test Run Cases'],
    summary: 'Get test run case detail',
    description:
      'Returns detailed information about a test run case (one execution in a test run) including test run data, failure cluster context, reports, and attachments.',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run case ID');
  const { db, projectId, user } = await requireResolvedProjectAccess(
    event,
    id,
    resolveTestRunCaseProjectId,
    'Test run case',
  );

  // Only custom patterns force a recompute; with the defaults the stored
  // wasted_time_ms is served as-is.
  const wasted = await resolveWastedSettings(db);

  // The next-step policy reads whether AI diagnosis, a CI re-run and a Flake Lab CI run are available.
  const signals = await executionNextStepSignals(db, id, await serverNextStepSignalSources(event, db, projectId, user));

  const result = (await getTestRunCase(db, id, wasted.isDefault ? null : wasted.patterns, {
    ...signals,
    // A test with no `piwi:owner` annotation still has an owner when the
    // repository's CODEOWNERS names one for its spec file.
    resolveOwner: codeownersOwnerResolver(db, projectId),
  })) as any;
  if (!result) {
    throw apiError({
      statusCode: 404,
      message: 'Test run case not found',
    });
  }

  return result;
});
