import { describe, expect, it } from 'vitest';
import { servedTraceAttachmentType, traceAttachmentLimit } from '../../server/utils/trace-attachment-type';

describe('an attachment body served out of a trace', () => {
  it('shows a raster image and a text as themselves, and saves anything that would render or run', () => {
    expect(servedTraceAttachmentType('image/PNG')).toEqual({ contentType: 'image/png', inline: true });
    expect(servedTraceAttachmentType('text/markdown; charset=utf-8')).toEqual({
      contentType: 'text/plain; charset=utf-8',
      inline: true,
    });
    expect(servedTraceAttachmentType('application/vnd.api+json').contentType).toBe('text/plain; charset=utf-8');
    // An HTML page reads as its text.
    expect(servedTraceAttachmentType('text/html').contentType).toBe('text/plain; charset=utf-8');
    for (const type of ['image/svg+xml', 'application/xhtml+xml', 'application/pdf', 'video/webm']) {
      expect(servedTraceAttachmentType(type)).toEqual({ contentType: 'application/octet-stream', inline: false });
    }
  });
});

describe('the limit a preview asks for', () => {
  it('is a whole number of bytes, or none', () => {
    expect(traceAttachmentLimit(undefined)).toBeNull();
    expect(traceAttachmentLimit('65536')).toBe(65_536);
    for (const value of ['-1', '1.5', 'abc', '9999999999', ['1']]) expect(traceAttachmentLimit(value)).toBeUndefined();
  });
});
