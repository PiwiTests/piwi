import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RUN_STEPS,
  closeSetup,
  closeTeardown,
  collectRunPhases,
  noteRunError,
  openSetup,
  openTeardown,
  setSetupClosed,
} from '../src/internal/support/run-phases.js';
import { createGlobalSetup } from '../src/public/global-setup.js';
import { piwiStep } from '../src/public/step.js';

/** The clock the tests move by hand, which the phases and the steps are both measured on. */
const T0 = Date.parse('2026-03-01T10:00:00.000Z');
const at = (ms: number): void => void vi.setSystemTime(T0 + ms);
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Drop all this process measured: every run of these tests begins at the same instant. */
const forget = (): void => void delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.runPhases')];

/** The bounds of a run that began at 0 and whose tests ran from 5 s to 20 s. */
const run = (over: Partial<Parameters<typeof collectRunPhases>[0]> = {}) => ({
  startedAt: T0,
  endedAt: T0 + 23_000,
  reachedAt: T0 + 23_000,
  tests: { startedAt: T0 + 5_000, endedAt: T0 + 20_000, failed: false },
  shardIndex: null,
  ...over,
});
const brief = (steps: ReturnType<typeof collectRunPhases>) =>
  steps.map((step) => [step.category, step.phase, step.title, step.startedAt - T0, step.duration, step.status]);

describe('the phases of a run', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    at(0);
    setSetupClosed(true);
  });
  afterEach(() => {
    forget();
    vi.useRealTimers();
  });

  it('measures the global setup, the tests, the teardown and the reporters listed before Piwi', () => {
    at(1_000);
    openSetup();
    at(4_000);
    closeSetup();
    at(20_500);
    openTeardown();
    at(21_000);
    closeTeardown();
    at(22_500);
    closeTeardown();
    expect(brief(collectRunPhases(run({ reachedAt: T0 + 24_200 })))).toEqual([
      ['phase', 'setup', 'Global setup', 1_000, 3_000, 'passed'],
      ['phase', 'tests', 'Tests', 5_000, 15_000, 'passed'],
      ['phase', 'teardown', 'Global teardown', 20_500, 2_000, 'passed'],
      ['phase', 'reporters', 'Other reporters', 23_000, 1_200, 'passed'],
    ]);
  });

  it('sends nothing for a run whose tests are all it did', () => {
    at(20_500);
    openTeardown();
    closeTeardown();
    expect(collectRunPhases(run({ reachedAt: T0 + 23_004 }))).toEqual([]);
  });

  it('ends a global setup that throws at its error, where the teardown begins', () => {
    at(1_000);
    openSetup();
    at(3_000);
    const error = new Error('no database');
    noteRunError(error);
    // Playwright hands one error to each reporter: a second Piwi entry notes the same one.
    at(3_001);
    noteRunError(error);
    at(4_000);
    closeTeardown();
    expect(brief(collectRunPhases(run({ tests: null, endedAt: T0 + 4_000, reachedAt: T0 + 4_000 })))).toEqual([
      ['phase', 'setup', 'Global setup', 1_000, 2_000, 'failed'],
      ['phase', 'teardown', 'Global teardown', 3_000, 1_000, 'passed'],
    ]);
  });

  it('marks a teardown failed by the error reported while it ran, not by one reported after it', () => {
    at(20_500);
    openTeardown();
    at(21_000);
    noteRunError(new Error('drop database'));
    at(22_000);
    closeTeardown();
    expect(brief(collectRunPhases(run()))[1]).toEqual([
      'phase',
      'teardown',
      'Global teardown',
      20_500,
      1_500,
      'failed',
    ]);

    openSetup();
    at(20_500);
    openTeardown();
    at(22_000);
    closeTeardown();
    at(22_500);
    noteRunError(new Error('web server'));
    expect(collectRunPhases(run()).find((step) => step.phase === 'teardown')?.status).toBe('passed');
  });

  it('leaves out a setup no module of Piwi closes, whatever error follows it', () => {
    setSetupClosed(false);
    at(1_000);
    openSetup();
    at(4_000);
    noteRunError(new Error('a spec did not load'));
    expect(collectRunPhases(run({ tests: null, endedAt: T0 + 4_000, reachedAt: T0 + 4_000 }))).toEqual([]);
  });

  it('leaves out what an earlier run of the same process measured', () => {
    at(1_000);
    openSetup();
    at(4_000);
    closeSetup();
    piwiStep('Seed database', { duration: 1_000 });
    const later = 60_000;
    expect(
      collectRunPhases({
        startedAt: T0 + later,
        endedAt: T0 + later + 9_000,
        reachedAt: T0 + later + 9_000,
        tests: { startedAt: T0 + later + 100, endedAt: T0 + later + 9_000, failed: false },
        shardIndex: null,
      }),
    ).toEqual([]);
  });

  it('names the shard of each phase and step', () => {
    at(1_000);
    openSetup();
    piwiStep('Seed database', { duration: 100 });
    at(4_000);
    closeSetup();
    expect(collectRunPhases(run({ shardIndex: 2 })).map((step) => step.shardIndex)).toEqual([2, 2, 2]);
    expect(collectRunPhases(run({ shardIndex: 2 })).every((step) => step.workerIndex === null)).toBe(true);
  });

  it('times the setup and the teardown of createGlobalSetup by itself', async () => {
    setSetupClosed(false);
    const setup = createGlobalSetup({ enabled: false }, async () => {
      await sleep(2_000);
      return () => sleep(700);
    });
    const running = setup({ reporter: [] });
    await advance(2_000);
    const teardown = await running;
    at(20_500);
    const ending = teardown();
    await advance(700);
    await ending;
    expect(brief(collectRunPhases(run())).filter(([, phase]) => phase !== 'tests')).toEqual([
      ['phase', 'setup', 'Global setup', 0, 2_000, 'passed'],
      ['phase', 'teardown', 'Global teardown', 20_500, 700, 'passed'],
    ]);
  });

  it('marks the setup of createGlobalSetup failed when it throws, and throws on', async () => {
    const setup = createGlobalSetup({ enabled: false }, async () => {
      await sleep(500);
      throw new Error('no database');
    });
    const running = expect(setup({ reporter: [] })).rejects.toThrow('no database');
    await advance(500);
    await running;
    expect(brief(collectRunPhases(run({ tests: null })))).toEqual([
      ['phase', 'setup', 'Global setup', 0, 500, 'failed'],
    ]);
  });
});

describe('piwiStep', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    at(0);
    setSetupClosed(true);
  });
  afterEach(() => {
    forget();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const steps = (over: Parameters<typeof run>[0] = {}) =>
    brief(collectRunPhases(run(over))).filter(([category]) => category === 'step');

  it('times a function and hands back what it returns', async () => {
    at(1_000);
    const seeded = piwiStep('Seed database', async () => {
      await sleep(250);
      return 42;
    });
    await advance(250);
    expect(await seeded).toBe(42);
    expect(await piwiStep('Read the settings', () => 'sync')).toBe('sync');
    expect(steps()).toEqual([
      ['step', 'setup', 'Seed database', 1_000, 250, 'passed'],
      ['step', 'setup', 'Read the settings', 1_250, 0, 'passed'],
    ]);
  });

  it('keeps a step that throws as failed, and throws on', async () => {
    at(1_000);
    const failing = expect(
      piwiStep('Seed database', async () => {
        await sleep(100);
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    await advance(100);
    await failing;
    expect(steps()).toEqual([['step', 'setup', 'Seed database', 1_000, 100, 'failed']]);
  });

  it('records a duration measured elsewhere, as ending now unless it says when it started', () => {
    at(4_000);
    piwiStep('Run migrations', { duration: 1_500 });
    piwiStep('Warm the cache', { duration: 300, startedAt: new Date(T0 + 1_000), status: 'failed' });
    piwiStep('Start the queue', { duration: 200, startedAt: T0 + 1_500 });
    expect(steps()).toEqual([
      ['step', 'setup', 'Warm the cache', 1_000, 300, 'failed'],
      ['step', 'setup', 'Start the queue', 1_500, 200, 'passed'],
      ['step', 'setup', 'Run migrations', 2_500, 1_500, 'passed'],
    ]);
  });

  it('refuses a duration or a start that is no time', () => {
    expect(() => piwiStep('Seed', { duration: Number.NaN })).toThrow(/duration/);
    expect(() => piwiStep('Seed', { duration: -1 })).toThrow(/duration/);
    expect(() => piwiStep('Seed', { duration: 1, startedAt: new Date('never') })).toThrow(/startedAt/);
  });

  it('puts a step in the phase it starts in', () => {
    at(20_500);
    openTeardown();
    at(22_000);
    closeTeardown();
    for (const [title, start] of [
      ['a', 2_000],
      ['b', 6_000],
      ['c', 20_100],
      ['d', 21_000],
      ['e', 23_000],
    ] as const) {
      piwiStep(title, { duration: 10, startedAt: T0 + start });
    }
    expect(steps({ reachedAt: T0 + 23_500 }).map(([, phase, title]) => [title, phase])).toEqual([
      ['a', 'setup'],
      ['b', 'tests'],
      ['c', 'teardown'],
      ['d', 'teardown'],
      ['e', 'reporters'],
    ]);
  });

  it('hides a credential in a title', () => {
    at(1_000);
    piwiStep('Seed postgres://app:hunter2@db/app', { duration: 10, startedAt: T0 + 500 });
    expect(steps()[0]![2]).not.toContain('hunter2');
  });

  it('runs the function in a worker without recording a step', async () => {
    vi.stubEnv('TEST_WORKER_INDEX', '0');
    at(1_000);
    expect(await piwiStep('Seed database', () => 7)).toBe(7);
    await expect(
      piwiStep('Seed database', () => {
        throw new Error('refused');
      }),
    ).rejects.toThrow('refused');
    piwiStep('Run migrations', { duration: 10 });
    expect(steps()).toEqual([]);
  });

  it('keeps the latest steps of a run that names too many', () => {
    at(4_000);
    for (let i = 0; i < MAX_RUN_STEPS + 5; i++) piwiStep(`step ${i}`, { duration: 0, startedAt: T0 + 1_000 + i });
    const kept = steps();
    expect(kept).toHaveLength(MAX_RUN_STEPS);
    expect(kept[0]![2]).toBe('step 5');
  });
});
