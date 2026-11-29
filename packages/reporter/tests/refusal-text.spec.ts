import { describe, expect, it } from 'vitest';
import { failedAnswerText, refusalText } from '../src/internal/support/connection.js';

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

describe('a command’s error for a failed answer', () => {
  it('says what the answer says after the command’s own words, such as a page saying the instance is not running', async () => {
    const notRunning = Response.json(
      {
        statusCode: 503,
        message: 'This instance is not running: it is starting, or whoever runs it stopped it.',
        data: { errorCode: 'INSTANCE_NOT_RUNNING' },
      },
      { status: 503 },
    );
    expect(await failedAnswerText('Could not list projects (dashboard returned 503)', notRunning)).toBe(
      'Could not list projects (dashboard returned 503): This instance is not running: it is starting, or whoever runs it stopped it.',
    );
    expect(await failedAnswerText('the dashboard answered 502', new Response('<html></html>', { status: 502 }))).toBe(
      'the dashboard answered 502',
    );
  });
});
