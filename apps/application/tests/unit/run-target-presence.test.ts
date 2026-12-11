import { describe, expect, test } from 'vitest';
import { RUN_TARGET_ONLINE_MS, runTargetPresence } from '#shared/run-target-presence';

const NOW = Date.parse('2026-12-11T10:00:00Z');
const ago = (ms: number) => new Date(NOW - ms);

describe('how a connected app that runs tests stands', () => {
  test('online while its stream is open', () => {
    expect(runTargetPresence('runner', { online: true, lastSeenAt: ago(1000) }, NOW)).toEqual({
      tone: 'online',
      label: 'Online now',
      reason: null,
    });
  });

  test('polling while it calls without its stream, and says a request may wait', () => {
    const presence = runTargetPresence('runner', { online: false, lastSeenAt: ago(20_000) }, NOW);
    expect(presence.tone).toBe('polling');
    expect(presence.reason).toContain('every 15 seconds');
  });

  test('unreachable past the online window, with what to do for each app', () => {
    const runner = runTargetPresence('runner', { online: false, lastSeenAt: ago(RUN_TARGET_ONLINE_MS) }, NOW);
    expect(runner).toMatchObject({ tone: 'unreachable', label: 'Unreachable' });
    expect(runner.reason).toMatch(/^Piwi Runner has not called .*Start on login/);
    const desktop = runTargetPresence('desktop', { online: false, lastSeenAt: ago(3_600_000).toISOString() }, NOW);
    expect(desktop.reason).toMatch(/^The desktop app has not called/);
    expect(desktop.reason).not.toContain('Start on login');
  });

  test('never connected when it never called the instance', () => {
    expect(runTargetPresence('runner', { online: false, lastSeenAt: null }, NOW)).toMatchObject({
      tone: 'unreachable',
      label: 'Never connected',
    });
  });
});
