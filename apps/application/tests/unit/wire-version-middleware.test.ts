import { afterEach, describe, expect, test, vi } from 'vitest';
import { OLDEST_WIRE_VERSION, WIRE_VERSION } from '@piwitests/core/wire-version';

// The wire version middleware: each answer names the dashboard's wire versions, and a tool outside them is logged
// once per side, never refused.

const sent = vi.hoisted(() => ({ headers: new Map<string, string>() }));
vi.mock('h3', async (original) => ({
  ...(await original<typeof import('h3')>()),
  setResponseHeader: (_event: unknown, name: string, value: string) => sent.headers.set(name, value),
  getRequestHeader: (event: { headers: Record<string, string> }, name: string) => event.headers[name.toLowerCase()],
}));
vi.stubGlobal('defineEventHandler', (handler: unknown) => handler);

const middleware = (await import('../../server/middleware/wire-version')).default as unknown as (event: {
  path: string;
  headers: Record<string, string>;
}) => void;
const request = (wire?: string) => ({
  path: '/api/test-runs/submit',
  headers: (wire ? { 'piwi-wire': wire } : {}) as Record<string, string>,
});

afterEach(() => {
  sent.headers.clear();
  vi.restoreAllMocks();
});

describe('the wire version on every answer', () => {
  test('names the dashboard’s version and the oldest it reads, whatever the tool sent', () => {
    middleware(request());
    expect(sent.headers.get('Piwi-Wire')).toBe(`${WIRE_VERSION}; min=${OLDEST_WIRE_VERSION}`);
  });

  test('logs a tool below the range once and one above it once, and one inside it or naming none not at all', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    middleware(request(String(WIRE_VERSION)));
    middleware(request());
    middleware(request('nonsense'));
    expect(warn).not.toHaveBeenCalled();

    middleware(request(String(WIRE_VERSION + 1)));
    middleware(request(String(WIRE_VERSION + 1)));
    // Another newer version logs nothing more, whoever sends it.
    middleware(request(String(WIRE_VERSION + 2)));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('Update this dashboard');

    middleware(request(String(OLDEST_WIRE_VERSION - 1)));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]![0]).toContain('Update that tool');
  });
});
