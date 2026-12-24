/**
 * What the demo's runs did beside their tests, as the reporter sends it (`setupSteps`): a global setup that resets and
 * seeds the test database and warms the app up, then a global teardown that drops the database. The seed and the
 * simulator share it.
 */

/** The parts of the global setup, by the share of its time each takes; the last two run at the same time. */
const SETUP_STEPS = [
  { title: 'Reset the test database', from: 0, to: 0.18 },
  { title: 'Seed the catalog', from: 0.18, to: 0.92 },
  { title: 'Sign in the test users', from: 0.55, to: 1 },
];

/**
 * @param {{
 *   startMs: number,
 *   setupMs: number,
 *   testsEndMs: number,
 *   endMs: number,
 *   testsFailed?: boolean,
 *   shardIndex?: number | null,
 * }} run `startMs` is when its tests began, `endMs` when it ended: the setup is before the first, the teardown takes
 *   what is between the last test and the second.
 */
export function demoRunPhases({ startMs, setupMs, testsEndMs, endMs, testsFailed = false, shardIndex = null }) {
  const step = (title, category, phase, from, to, status = 'passed') => ({
    title,
    category,
    phase,
    startedAt: Math.round(from),
    duration: Math.max(0, Math.round(to) - Math.round(from)),
    status,
    workerIndex: null,
    shardIndex,
  });
  const setupStart = startMs - setupMs;
  return [
    step('Global setup', 'phase', 'setup', setupStart, startMs),
    ...SETUP_STEPS.map(({ title, from, to }) =>
      step(title, 'step', 'setup', setupStart + from * setupMs, setupStart + to * setupMs),
    ),
    step('Tests', 'phase', 'tests', startMs, testsEndMs, testsFailed ? 'failed' : 'passed'),
    step('Global teardown', 'phase', 'teardown', testsEndMs, endMs),
    step('Drop the test database', 'step', 'teardown', testsEndMs, testsEndMs + (endMs - testsEndMs) * 0.8),
  ];
}
