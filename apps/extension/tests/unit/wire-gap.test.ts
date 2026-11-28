import { beforeEach, describe, expect, test, vi } from 'vitest';
import { WIRE_VERSION } from '@piwitests/core/wire-version';
import { getWireGap, noteWireAnswer, WIRE_GAPS_KEY } from '../../src/shared/wire-gap.js';
import { healthSentence } from '../../src/shared/connection-health.js';

// The gap between Piwi Picker's wire version and a dashboard's: kept by the dashboard's origin from its answers that
// succeeded, and told after the connection's line in the popup.

const store: Record<string, unknown> = {};
beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  // The setup's `chrome`, its messages included, with a storage of this test's own.
  vi.stubGlobal('chrome', {
    ...(globalThis as unknown as { chrome: object }).chrome,
    storage: {
      local: {
        get: async (key: string) => (key in store ? { [key]: store[key] } : {}),
        set: async (values: Record<string, unknown>) => Object.assign(store, values),
      },
    },
  });
});

const answer = (wire: string | null, status = 200) =>
  new Response('{}', { status, headers: wire ? { 'Piwi-Wire': wire } : {} });

describe('the wire gap with a dashboard', () => {
  test('is kept from an answer that succeeded, by origin, and forgotten once the dashboard agrees', async () => {
    await noteWireAnswer('https://piwi.example.com/api/projects/menu', answer(null, 502));
    expect(store[WIRE_GAPS_KEY]).toBeUndefined();

    await noteWireAnswer('https://piwi.example.com/api/projects/menu', answer(null));
    expect(await getWireGap('https://piwi.example.com/')).toBe('dashboard-too-old');
    expect(await getWireGap('https://other.example.com')).toBeNull();

    await noteWireAnswer(
      'https://piwi.example.com/api/test-runs/recent',
      answer(`${WIRE_VERSION + 2}; min=${WIRE_VERSION + 1}`),
    );
    expect(await getWireGap('https://piwi.example.com')).toBe('tool-too-old');

    await noteWireAnswer(
      'https://piwi.example.com/api/test-runs/recent',
      answer(`${WIRE_VERSION}; min=${WIRE_VERSION}`),
    );
    expect(await getWireGap('https://piwi.example.com')).toBeNull();
  });

  test('is told after the connection’s line, only while the connection works', () => {
    const health = { instanceUrl: 'https://piwi.example.com', outcome: 'ok' as const, checkedAt: 0, since: 0 };
    expect(healthSentence(health, 0, undefined, 'dashboard-too-old').join('')).toContain(
      'piwi.example.com is older than this Piwi Picker',
    );
    expect(
      healthSentence({ ...health, outcome: 'unreachable' }, 0, undefined, 'dashboard-too-old').join(''),
    ).not.toContain('older than');
  });
});
