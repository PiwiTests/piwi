import { eq } from 'drizzle-orm';
import { testCases, testRunsCases } from '../../../database/schema';
import { getTraceActionFromBlob, resolveCaseTraceBlobPath } from '../../../utils/trace-evidence';
import { isTraceActionId } from '../../../utils/trace-model';
import {
  requireResolvedProjectAccess,
  requireRouteId,
  resolveTestRunCaseProjectId,
} from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Test Run Cases'],
    summary: 'One action of the stored trace in detail',
    description:
      'One action of the stored trace, by the `id` the `trace-model` route lists: its arguments, its call log with the moment each line was recorded (`logAt`) and what the log says (the state of its element, the value an assertion received, its retries), its whole error, what the call returned, the matcher of an assertion with what it expected and received, and its stack, each frame with a source window when the trace embeds the file. The text a fill or a typing typed, the value of a password field, what a call read from a field that holds a secret, the value of a secret request header in the call log, the value of an argument or a returned field named like a credential, what an assertion on a field that holds a secret expected, the values the secret fields of the trace held wherever they show, and anything shaped like a secret are hidden. Returns `status: no-trace` or `no-action` (HTTP 200) when the execution has no trace or the trace no such action.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, description: 'Test run case id' },
      {
        name: 'action',
        in: 'query',
        required: true,
        schema: { type: 'string' },
        description: "The action's id (`call@13`, `pw:api@44`), as `trace-model` lists it",
      },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run case ID');

  // Authorize by the execution's own project: this id may be opened from the
  // cluster page, where it can belong to a run in another project.
  const { db } = await requireResolvedProjectAccess(event, id, resolveTestRunCaseProjectId, 'Test run case');

  const action = String(getQuery(event).action ?? '');
  if (!isTraceActionId(action))
    throw apiError({ statusCode: 400, message: 'action must be an action id of the trace' });

  const [blobPath, caseRows] = await Promise.all([
    resolveCaseTraceBlobPath(db, id),
    db
      .select({ filePath: testCases.filePath })
      .from(testRunsCases)
      .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
      .where(eq(testRunsCases.id, id))
      .limit(1),
  ]);
  if (!blobPath) return { status: 'no-trace' as const };
  return getTraceActionFromBlob(blobPath, action, caseRows[0]?.filePath ?? null);
});
