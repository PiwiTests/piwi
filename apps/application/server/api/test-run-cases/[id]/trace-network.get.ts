import { and, eq } from 'drizzle-orm';
import { files } from '../../../database/schema';
import { getTraceNetworkFromBlob } from '../../../utils/trace-evidence';
import { getCapturedRequestEvidence } from '#shared/handlers/test-cases';
import {
  requireResolvedProjectAccess,
  requireRouteId,
  resolveTestRunCaseProjectId,
} from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Test Run Cases'],
    summary: 'Full network activity recorded in the stored trace',
    description:
      "Parses the trace ZIP's HAR-like network stream into every request the page made — all resource types with status, sizes, timing phases, the page that made each (`pageId`, absent for a request of the test's API client), what the test's own `page.route` did with it (`route`: fulfilled, continued or aborted), `api` for a request of the test's API client, `startedDateTime`, a WebSocket's messages (`messages`, the first 200 with their text masked and cut, `messageCount` all of them; `messagesSkipped` for a socket past the trace's first 20 or whose messages file is over 2 MiB), the backend logs and spans the capture fixtures recorded for the same request (`serverLogs`, `serverTraces`), a request's posted data (`requestPostData`, masked and cut; read from the resource the trace keeps it in when it holds no text inline, as Playwright 1.65 records every request body (`_file`) and older traces some (`_sha1`), for the first 100 such requests, text alone and up to 1 MiB each),a relative waterfall timeline and the failing action's time window, and `origin`, the waterfall's zero on the clock the `trace-model` route gives its actions' times in (absent when the two clocks cannot be matched). Sensitive header values are masked and never returned, and the credentials in an address, a header value, posted data or a message (a URL's password, a query or form value named or shaped like a credential, a JSON field named like one) are hidden; response bodies are fetched separately via the trace-network-body endpoint. Returns `status: no-trace` / `empty` (HTTP 200) when the data is absent.",
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, description: 'Test run case id' },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run case ID');

  // Authorize by the execution's own project: this id may be opened from the
  // cluster page, where it can belong to a run in another project.
  const { db } = await requireResolvedProjectAccess(event, id, resolveTestRunCaseProjectId, 'Test run case');

  const traceRows = await db
    .select({ path: files.path })
    .from(files)
    .where(and(eq(files.testRunsCaseId, id), eq(files.type, 'trace')))
    .limit(1);

  const blobPath = traceRows[0]?.path;
  if (!blobPath) return { status: 'no-trace' as const };

  return getTraceNetworkFromBlob(blobPath, {
    captured: await getCapturedRequestEvidence(db, id),
    messages: true,
    requestBodies: true,
  });
});
