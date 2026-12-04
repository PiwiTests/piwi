import { getTraceAttachmentFromBlob, resolveCaseTraceBlobPath } from '../../../utils/trace-evidence';
import { servedTraceAttachmentType, traceAttachmentLimit } from '../../../utils/trace-attachment-type';
import {
  requireResolvedProjectAccess,
  requireRouteId,
  resolveTestRunCaseProjectId,
} from '../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Test Run Cases'],
    summary: "The body of an attachment the execution's stored trace keeps",
    description:
      "Serves the body of an attachment an action made (`testInfo.attach`) that the trace keeps, addressed by the `sha1` the trace model lists on the action's attachment. A raster image is served as itself, a text or JSON attachment as `text/plain`, anything else as a download; 32 MB at most. 404 when the trace keeps no such body; 413 when it is longer than `limit`.",
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'integer' }, description: 'Test run case id' },
      {
        name: 'sha1',
        in: 'query',
        required: true,
        schema: { type: 'string' },
        description: "The attachment's `sha1` (40 lowercase hex characters), as the trace model lists it",
      },
      {
        name: 'limit',
        in: 'query',
        required: false,
        schema: { type: 'integer' },
        description: 'The most bytes to serve: a longer body answers 413, for a preview that shows a short one only',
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

  const sha1 = getQuery(event).sha1;
  if (typeof sha1 !== 'string' || !/^[0-9a-f]{40}$/.test(sha1)) {
    throw apiError({ statusCode: 400, message: 'sha1 must be 40 lowercase hex characters' });
  }

  const limit = traceAttachmentLimit(getQuery(event).limit);
  if (limit === undefined) throw apiError({ statusCode: 400, message: 'limit must be a whole number of bytes' });

  const blobPath = await resolveCaseTraceBlobPath(db, id);
  const body = blobPath ? await getTraceAttachmentFromBlob(blobPath, sha1) : null;
  if (!body) throw apiError({ statusCode: 404, message: 'Attachment not found' });
  if (limit !== null && body.bytes.length > limit) {
    throw apiError({ statusCode: 413, message: `The attachment is longer than ${limit} bytes` });
  }

  const { contentType, inline } = servedTraceAttachmentType(body.contentType);
  setResponseHeader(event, 'Content-Type', contentType);
  setResponseHeader(event, 'Content-Disposition', inline ? 'inline' : 'attachment');
  setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
  setResponseHeader(event, 'Content-Security-Policy', "default-src 'none'; sandbox");
  // A trace's bodies never change, so the browser may cache them hard.
  setResponseHeader(event, 'Cache-Control', 'private, max-age=31536000, immutable');
  return body.bytes;
});
