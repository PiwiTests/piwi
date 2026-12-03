import { and, eq } from 'drizzle-orm';
import { files, testRunsCases } from '../../../database/schema';
import { resolveCaseDomSnapshot } from '../../../utils/dom-snapshot';
import { snapshotMomentFromQuery } from '../../../utils/dom-snapshot-render';
import { resolveCasePayloadContents } from '../../../utils/case-payloads';
import { snapshotFrameDocument } from '../../../utils/dom-snapshot-frame';
import { snapshotFrameMode } from '../../../utils/snapshot-frame-html';
import {
  requireResolvedProjectAccess,
  requireRouteId,
  resolveTestRunCaseProjectId,
} from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Test Run Cases'],
    summary: 'Serve the failure-time DOM snapshot as a sandboxed picker/readonly frame',
    description:
      'Returns the failure-time DOM snapshot wrapped as a self-contained HTML document — the interactive locator picker (`mode=pick`, the default), the read-only render (`mode=readonly`), or the read-only render that finds the locator its host sends (`piwiLocate`) with Playwright’s matching rules, outlines its matches and answers their count, what each is and the chosen one’s accessibility tree (`mode=locate`) — served with a `Content-Security-Policy` that sandboxes it (`sandbox allow-scripts`), runs only its own nonce-marked script and loads nothing from the network: the stylesheets and images captured in the trace are embedded as `data:` URIs and every other subresource reference is removed. It is loaded via an iframe `src` (not `srcdoc`) so the frame carries its own CSP instead of inheriting the dashboard page policy, which in the desktop shell blocks the inline picker script. Same snapshot resolution and rendering as `dom-snapshot`; the frame’s script then puts back the state the `data-piwi-*` attributes mark (scroll offsets, a modal dialog, an open popover, the action’s target outlined, a dot where the mouse was with the element under it styled as hovered; on the failure-time snapshot, the focused and hovered elements styled as `:focus` and `:hover`, a text selection highlighted, indeterminate checkboxes) and reports to the host, over `postMessage`, its content height and where to scroll (`piwiScrollTo`). A password field’s value is masked, inline handlers and script bodies are never included, and token-shaped strings are masked.',
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, description: 'Test run case id' },
      {
        name: 'mode',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['pick', 'readonly', 'locate'] },
        description:
          'Interactive locator picker (default) or the read-only render, or the read-only render that outlines the locator its host sends over `postMessage` (`locate`)',
      },
      {
        name: 'source',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['dom', 'aria'] },
        description: 'Which representation to render — trace-derived DOM (default) or the ARIA tree',
      },
      {
        name: 'callId',
        in: 'query',
        required: false,
        schema: { type: 'string' },
        description:
          'Render this trace action’s snapshot first (with `phase`; at most 200 characters), such as the one a trace screenshot was taken at; falls back to the failure-time snapshot when the trace holds none for it',
      },
      {
        name: 'phase',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['before', 'action', 'after'] },
        description: 'Which snapshot of the `callId` action: before it ran, at its input (`action`) or after it',
      },
      {
        name: 'exact',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['1'] },
        description:
          'With `callId` and `phase`, render that snapshot or none: no failure-time page and no ARIA tree in its place (`no-snapshot`, an empty frame)',
      },
    ],
    'x-required-permission': 'project:read',
  },
});

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run case ID');

  // Authorize by the execution's own project (as the JSON endpoint does): this
  // id may be opened from the cluster page, where it can belong to another project.
  const { db } = await requireResolvedProjectAccess(event, id, resolveTestRunCaseProjectId, 'Test run case');

  const query = getQuery(event);
  const sourceParam = query.source;
  const source = sourceParam === 'aria' || sourceParam === 'dom' ? sourceParam : undefined;
  const mode = snapshotFrameMode(query);

  // Same load as `dom-snapshot.get.ts` (kept in step with it): the case's trace
  // blob and its ARIA snapshot (content-addressed on new rows, inline on legacy).
  const [traceRows, caseRows] = await Promise.all([
    db
      .select({ path: files.path })
      .from(files)
      .where(and(eq(files.testRunsCaseId, id), eq(files.type, 'trace')))
      .limit(1),
    db
      .select({
        aria: testRunsCases.ariaSnapshot,
        ariaPayloadId: testRunsCases.ariaSnapshotPayloadId,
        pageState: testRunsCases.pageState,
      })
      .from(testRunsCases)
      .where(eq(testRunsCases.id, id))
      .limit(1),
  ]);
  const payloadContents = await resolveCasePayloadContents(db, [caseRows[0]?.ariaPayloadId]);
  const aria =
    (caseRows[0]?.ariaPayloadId != null ? payloadContents.get(caseRows[0].ariaPayloadId) : undefined) ??
    caseRows[0]?.aria ??
    null;

  // Both the picker and the read-only card render the page here, so embed the
  // trace's stylesheets and images for the opaque-origin, offline frame.
  const result = await resolveCaseDomSnapshot(traceRows[0]?.path ?? null, aria, undefined, {
    source,
    inlineStyles: true,
    at: snapshotMomentFromQuery(query),
    pageState: caseRows[0]?.pageState,
  });

  return snapshotFrameDocument(event, result.status === 'ok' ? (result.html ?? null) : null, mode);
});
