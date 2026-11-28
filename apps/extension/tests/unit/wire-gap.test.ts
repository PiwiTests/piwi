import { beforeEach, describe, expect, test, vi } from 'vitest';
import { WIRE_VERSION } from '@piwitests/core/wire-version';
import { getWireGap, noteWireAnswer, WIRE_GAPS_KEY } from '../../src/shared/wire-gap.js';
import { wireGapSentence } from '../../src/shared/connection-health.js';

// The gap between Piwi Picker's wire version and a dashboard's: kept by the dashboard's origin from its answers that
// succeeded, and told on a line of its own in the popup.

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
    await noteWireAnswer('https://piwi.example.com/api/projects/menu', answer('0; min=0', 502));
    expect(store[WIRE_GAPS_KEY]).toBeUndefined();

    // A dashboard released before the header speaks the first version, Piwi Picker's.
    await noteWireAnswer('https://piwi.example.com/api/projects/menu', answer(null));
    expect(store[WIRE_GAPS_KEY]).toBeUndefined();

    await noteWireAnswer('https://piwi.example.com/api/projects/menu', answer('0; min=0'));
    expect(await getWireGap('https://piwi.example.com/')).toBe('dashboard-too-old');
    expect(await getWireGap('https://other.example.com')).toBeNull();

    const newer = `${WIRE_VERSION + 2}; min=${WIRE_VERSION + 1}`;
    await noteWireAnswer('https://piwi.example.com/api/test-runs/recent', answer(newer));
    expect(await getWireGap('https://piwi.example.com')).toBe('tool-too-old');

    await noteWireAnswer('https://piwi.example.com/api/test-runs/recent', answer(`${WIRE_VERSION}; min=1`));
    expect(await getWireGap('https://piwi.example.com')).toBeNull();
  });

  test('two answers at once both keep their gap', async () => {
    await Promise.all([
      noteWireAnswer('https://piwi.example.com/api/test-runs/recent', answer('0; min=0')),
      noteWireAnswer('http://127.0.0.1:7494/api/desktop/live', answer(`${WIRE_VERSION + 2}; min=${WIRE_VERSION + 1}`)),
    ]);
    expect(await getWireGap('https://piwi.example.com')).toBe('dashboard-too-old');
    expect(await getWireGap('http://127.0.0.1:7494')).toBe('tool-too-old');
  });

  test('is told on a line of its own, naming which side to update', () => {
    expect(wireGapSentence('dashboard-too-old', 'https://piwi.example.com/')).toBe(
      'piwi.example.com is older than this Piwi Picker: update the dashboard, or it may not read all that Piwi Picker sends.',
    );
    expect(wireGapSentence('tool-too-old', 'https://piwi.example.com/')).toBe(
      'piwi.example.com expects a newer Piwi Picker: update Piwi Picker, or piwi.example.com may not read all that Piwi Picker sends.',
    );
  });
});
