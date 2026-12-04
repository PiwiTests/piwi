import { describe, expect, it } from 'vitest';
import { servedTraceAttachmentType } from '../../server/utils/trace-attachment-type';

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
