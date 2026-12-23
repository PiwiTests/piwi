import { describe, expect, it } from 'vitest';
import { refusedAnswer } from '../src/internal/support/dashboard-request.js';

const said = async (response: Response, apiKey?: string) => (await refusedAnswer(response, apiKey)).message;

describe('what a refusal says on a command’s line', () => {
  it('is the dashboard’s own sentence, with the code it names', async () => {
    const answer = Response.json(
      { statusCode: 409, message: 'This instance is read-only.', data: { errorCode: 'READ_ONLY' } },
      { status: 409 },
    );
    const error = await refusedAnswer(answer);
    expect(error.message).toBe('the dashboard answered 409: This instance is read-only.');
    expect(error).toMatchObject({ status: 409, errorCode: 'READ_ONLY', unavailable: false, retryAfterMs: null });
  });

  it('is the first line of a plain text body', async () => {
    expect(await said(new Response('Insufficient permissions\nmore', { status: 403 }))).toBe(
      'the dashboard answered 403: Insufficient permissions',
    );
  });

  it('is the status alone for a page, such as a proxy’s, or no body', async () => {
    expect(await said(new Response('<html><head><title>502 Bad Gateway</title></head></html>', { status: 502 }))).toBe(
      'the dashboard answered 502',
    );
    expect(await said(new Response('', { status: 500 }))).toBe('the dashboard answered 500');
  });

  it('says what to do about the key on a 401', async () => {
    const refused = () => Response.json({ message: 'Unauthorized' }, { status: 401 });
    expect(await said(refused())).toContain('401: Unauthorized (pass --api-key or set PIWI_API_KEY)');
    expect(await said(refused(), 'pd_key')).toContain('401: Unauthorized (check the API key)');
  });

  it('waits as long as the answer asks for, up to a limit, where another try may come to more', async () => {
    const answer = (status: number, after?: string) =>
      refusedAnswer(new Response('', { status, headers: after ? { 'Retry-After': after } : {} }));
    expect((await answer(429, '5')).retryAfterMs).toBe(5_000);
    expect((await answer(503, '3600')).retryAfterMs).toBe(30_000);
    expect((await answer(502)).retryAfterMs).toBe(0);
    expect((await answer(500)).retryAfterMs).toBeNull();
  });
});
