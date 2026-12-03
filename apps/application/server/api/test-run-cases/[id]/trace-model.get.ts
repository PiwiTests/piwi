import { getTraceModelFromBlob, resolveCaseTraceBlobPath } from '../../../utils/trace-evidence';
import {
  requireResolvedProjectAccess,
  requireRouteId,
  resolveTestRunCaseProjectId,
} from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Test Run Cases'],
    summary: 'What the stored trace holds: its actions, pages and events',
    description:
      "Reads the stored trace alone, without the reporter's data: each action with its kind, title, times, error, source location, the moments its page was captured at and its page's address at each (credentials hidden), the names and types of the attachments it made, where it acted at its input (the box of its element and the point it clicked, in viewport pixels, from Playwright 1.63), and when a try of it did not succeed and it tried again (`retriedAt`, at most 1,000: its first and last); the pages, each with its browser context (an index into `contexts`), the page that opened it and when it was closed; the console messages and uncaught page errors with the page they came from, what the test wrote to stdout and stderr, the dialogs and downloads, the pages opened and closed, and each page's navigations (the document requests of its main frame, with their status), as events; the errors the test raised; the test's timeout the runner recorded; how many requests and screencast frames it holds; and what it was recorded without (`snapshots`, `screenshots`, `sources`, `aria`). Times are epoch milliseconds. Typed text, the values the trace's secret fields held and anything shaped like a secret are hidden, and a context's options are limited to how the page was emulated. It lists at most 10,000 actions and 2,000 events, of which at most 500 lines the test wrote and 500 of the pages' openings, closings, navigations, dialogs and downloads (their first and last of each), the console messages and page errors taking the rest, `counts` saying how many the trace holds. No page document or body is included: one action's details come from `trace-action`. Returns `status: no-trace` (HTTP 200) when the execution has no trace.",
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

  const blobPath = await resolveCaseTraceBlobPath(db, id);
  if (!blobPath) return { status: 'no-trace' as const };
  return getTraceModelFromBlob(blobPath);
});
