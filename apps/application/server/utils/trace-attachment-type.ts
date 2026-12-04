/**
 * How an attachment body out of a trace is served: as the image it is (a raster type), as plain text (a text or JSON
 * type), else as bytes to save. Nothing it serves renders as a document or runs: an HTML or SVG attachment is saved,
 * never shown. Node-free: the server's route and the demo's handler serve it alike.
 */
/** The largest attachment body served out of a trace. */
export const MAX_TRACE_ATTACHMENT_BYTES = 32 * 1024 * 1024;

const SHOWN_IMAGES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The type and disposition an attachment body is served with, from the type the action gave it. */
export function servedTraceAttachmentType(declared: string): { contentType: string; inline: boolean } {
  const type = declared.split(';')[0]!.trim().toLowerCase();
  if (SHOWN_IMAGES.has(type)) return { contentType: type, inline: true };
  if (type.startsWith('text/') || type === 'application/json' || type.endsWith('+json')) {
    return { contentType: 'text/plain; charset=utf-8', inline: true };
  }
  return { contentType: 'application/octet-stream', inline: false };
}

/** A `limit` asked for: null when none is, undefined when it is no whole number of bytes. */
export function traceAttachmentLimit(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : undefined;
}
