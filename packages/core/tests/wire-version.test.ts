import { describe, expect, test } from 'vitest';
import {
  dashboardWireHeader,
  parseClientWire,
  parseDashboardWire,
  WIRE_VERSION,
  wireGap,
  wireGapWarning,
} from '../src/wire-version';

describe('the wire version headers', () => {
  test('a dashboard names its version and the oldest it reads, and a tool reads them back', () => {
    expect(dashboardWireHeader(3, 2)).toBe('3; min=2');
    expect(parseDashboardWire('3; min=2')).toEqual({ version: 3, min: 2 });
    expect(parseDashboardWire(' 3 ;min = 1 ')).toEqual({ version: 3, min: 1 });
    expect(parseDashboardWire('4')).toEqual({ version: 4, min: 4 });
    expect(parseDashboardWire(dashboardWireHeader())).toEqual({ version: WIRE_VERSION, min: WIRE_VERSION });
  });

  test('a header that cannot be read is none', () => {
    for (const value of [null, undefined, '', 'x', '2; min=3', '-1', '1.5', '1; max=2']) {
      expect(parseDashboardWire(value), String(value)).toBeNull();
    }
    expect(parseClientWire(' 2 ')).toBe(2);
    for (const value of [null, '', 'two', '2; min=1']) expect(parseClientWire(value), String(value)).toBeNull();
  });
});

describe('a gap between a tool and a dashboard', () => {
  test('is the tool’s below the oldest version, and the dashboard’s above its own or without one', () => {
    expect(wireGap({ version: 3, min: 2 }, 1)).toBe('tool-too-old');
    expect(wireGap({ version: 3, min: 2 }, 2)).toBeNull();
    expect(wireGap({ version: 3, min: 2 }, 3)).toBeNull();
    expect(wireGap({ version: 3, min: 2 }, 4)).toBe('dashboard-too-old');
    expect(wireGap(null, 1)).toBe('dashboard-too-old');
  });

  test('says which side to update', () => {
    expect(wireGapWarning('tool-too-old', '@piwitests/reporter', 'https://piwi.example')).toBe(
      'The dashboard at https://piwi.example expects a newer @piwitests/reporter: update @piwitests/reporter, or the dashboard may not read all of what is sent to it.',
    );
    expect(wireGapWarning('dashboard-too-old', 'Piwi Picker', 'https://piwi.example')).toBe(
      'The dashboard at https://piwi.example is older than this Piwi Picker: update the dashboard, or it may not read all of what is sent to it.',
    );
  });
});
