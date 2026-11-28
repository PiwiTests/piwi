import { describe, expect, it } from 'vitest';
import { refusalText } from '../src/internal/support/connection.js';

describe('what a refusal says on a command’s line', () => {
  it('is the dashboard’s own sentence', async () => {
    const answer = Response.json(
      { statusCode: 409, message: 'This instance is read-only.', data: { errorCode: 'READ_ONLY' } },
      { status: 409 },
    );
    expect(await refusalText(answer)).toBe('This instance is read-only.');
  });

  it('is the first line of a plain text body', async () => {
    expect(await refusalText(new Response('Insufficient permissions\nmore', { status: 403 }))).toBe(
      'Insufficient permissions',
    );
  });

  it('is nothing for a page, such as a proxy’s, or no body', async () => {
    expect(
      await refusalText(new Response('<html><head><title>502 Bad Gateway</title></head></html>', { status: 502 })),
    ).toBeNull();
    expect(await refusalText(new Response('', { status: 500 }))).toBeNull();
  });
});
