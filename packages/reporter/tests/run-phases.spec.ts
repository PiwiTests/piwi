import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RUN_STEPS,
  beginRunPhases,
  closeTeardown,
  collectRunPhases,
  endSetup,
  noteRunError,
  openSetup,
  openTeardown,
} from '../src/internal/support/run-phases.js';
import globalSetupEnd from '../src/global-setup-end-module.js';
import globalTeardownEnd from '../src/global-teardown-module.js';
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
  interrupted: false,
  shardIndex: null,
  ...over,
});
const brief = (steps: ReturnType<typeof collectRunPhases>) =>
  steps.map((step) => [step.category, step.phase, step.title, step.startedAt - T0, step.duration, step.status]);

/** A config as Playwright hands it to a global setup, its own lists of the global modules under its private symbol. */
const config = (globalSetups: string[], globalTeardowns: string[] = []) => ({
  reporter: [],
  [Symbol('configInternalSymbol')]: { globalSetups, globalTeardowns },
});
const START = '/piwi/dist/global-setup-module.js';
const MARK = '/piwi/dist/global-setup-end-module.js';
const END = '/piwi/dist/global-teardown-module.js';

describe('the phases of a run', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    at(0);
  });
  afterEach(() => {
    forget();
    vi.useRealTimers();
  });

  /** The run of a config stopped in its setup, which ran no test. */
  const stopped = (over: Parameters<typeof run>[0] = {}) => run({ tests: null, ...over });
  const phases = (over: Parameters<typeof run>[0] = {}) =>
    brief(collectRunPhases(run(over))).filter(([category]) => category === 'phase');

  it('measures the global setup, the tests, the teardown and the reporters listed before Piwi', () => {
    at(1_000);
    openSetup(2);
    at(2_000);
    endSetup();
    at(4_000);
    endSetup();
    at(20_500);
    openTeardown();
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

  it('ends a setup that stopped the run where the teardown begins, whenever its error is reported', () => {
    at(1_000);
    openSetup(2);
    at(2_000);
    endSetup();
    at(3_000);
    openTeardown();
    at(4_000);
    closeTeardown();
    // Playwright reports the errors of a run that ran no test at its end, each to every reporter in turn.
    at(4_100);
    const error = new Error('no database');
    noteRunError(error);
    noteRunError(error);
    const end = { endedAt: T0 + 4_100, reachedAt: T0 + 4_100 };
    expect(brief(collectRunPhases(stopped(end)))).toEqual([
      ['phase', 'setup', 'Global setup', 1_000, 2_000, 'failed'],
      ['phase', 'teardown', 'Global teardown', 3_000, 1_000, 'passed'],
    ]);

    noteRunError(new Error('the teardown threw too'));
    expect(brief(collectRunPhases(stopped(end))).map((step) => step[5])).toEqual(['failed', 'failed']);
  });

  it('takes any error of a run interrupted in its setup for the teardown’s', () => {
    at(1_000);
    openSetup(1);
    at(3_000);
    openTeardown();
    at(4_000);
    closeTeardown();
    const end = { endedAt: T0 + 4_100, reachedAt: T0 + 4_100, interrupted: true };
    expect(brief(collectRunPhases(stopped(end))).map((step) => step[5])).toEqual(['failed', 'passed']);
    noteRunError(new Error('the teardown threw'));
    expect(brief(collectRunPhases(stopped(end))).map((step) => step[5])).toEqual(['failed', 'failed']);
  });

  it('marks a teardown failed by the error reported while it ran, not by one reported after it', () => {
    at(20_500);
    openTeardown();
    at(21_000);
    noteRunError(new Error('drop database'));
    at(22_000);
    closeTeardown();
    expect(phases()[1]).toEqual(['phase', 'teardown', 'Global teardown', 20_500, 1_500, 'failed']);

    beginRunPhases();
    at(20_500);
    openTeardown();
    at(22_000);
    closeTeardown();
    at(22_500);
    noteRunError(new Error('web server'));
    expect(phases()[1]![5]).toBe('passed');
  });

  it('runs a teardown that never ended to the end of the run, with the step it hung in, as failed', () => {
    at(20_500);
    openTeardown();
    at(21_000);
    void piwiStep('Drop database', () => new Promise(() => {}));
    expect(brief(collectRunPhases(run())).slice(1)).toEqual([
      ['phase', 'teardown', 'Global teardown', 20_500, 2_500, 'failed'],
      ['step', 'teardown', 'Drop database', 21_000, 2_000, 'failed'],
    ]);
  });

  it('leaves out a step still running at the end of a phase that ended well', () => {
    at(1_000);
    openSetup(1);
    void piwiStep('Watch the files', () => new Promise(() => {}));
    at(4_000);
    endSetup();
    expect(collectRunPhases(run()).map((step) => step.title)).toEqual(['Global setup', 'Tests']);
  });

  it('puts the reporters after the teardown when the clock Playwright times the run on fell behind', () => {
    at(20_500);
    openTeardown();
    at(22_000);
    closeTeardown();
    piwiStep('Write the report', { duration: 10 });
    expect(brief(collectRunPhases(run({ endedAt: T0 + 9_000, reachedAt: T0 + 22_500 }))).slice(2)).toEqual([
      ['step', 'reporters', 'Write the report', 21_990, 10, 'passed'],
      ['phase', 'reporters', 'Other reporters', 22_000, 500, 'passed'],
    ]);
  });

  it('leaves out what an earlier run of the same process measured', () => {
    at(1_000);
    openSetup(1);
    piwiStep('Seed database', { duration: 1_000 });
    at(4_000);
    endSetup();
    const later = T0 + 60_000;
    const bounds = run({
      startedAt: later,
      endedAt: later + 9_000,
      reachedAt: later + 9_000,
      tests: { startedAt: later + 100, endedAt: later + 9_000, failed: false },
    });
    expect(collectRunPhases(bounds)).toEqual([]);
  });

  it('names the shard of each phase and step', () => {
    at(1_000);
    openSetup(1);
    piwiStep('Seed database', { duration: 100 });
    at(4_000);
    endSetup();
    const steps = collectRunPhases(run({ shardIndex: 2 }));
    expect(steps.map((step) => step.shardIndex)).toEqual([2, 2, 2]);
    expect(steps.every((step) => step.workerIndex === null)).toBe(true);
  });

  describe('as Playwright calls the global setups and teardowns', () => {
    it('times each setup and teardown of a wrapped config from the first to the last', async () => {
      const wrapped = config([START, '/a.js', MARK, '/b.js', MARK], ['/t.js', END]);
      const first = await createGlobalSetup({ enabled: false })(wrapped);
      at(700);
      const afterA = globalSetupEnd();
      at(1_000);
      const afterB = globalSetupEnd();
      at(20_500);
      afterB();
      at(21_000);
      afterA();
      first();
      at(22_000);
      globalTeardownEnd();
      expect(phases()).toEqual([
        ['phase', 'setup', 'Global setup', 0, 1_000, 'passed'],
        ['phase', 'tests', 'Tests', 5_000, 15_000, 'passed'],
        ['phase', 'teardown', 'Global teardown', 20_500, 1_500, 'passed'],
      ]);
    });

    it('ends the teardown of a wrapped config without a global teardown after the setups’ own', async () => {
      const first = await createGlobalSetup({ enabled: false })(config([START, '/a.js', MARK]));
      at(700);
      const afterA = globalSetupEnd();
      at(20_500);
      afterA();
      at(21_300);
      first();
      expect(phases()[2]).toEqual(['phase', 'teardown', 'Global teardown', 20_500, 800, 'passed']);
    });

    it('measures a setup of createGlobalSetup within a wrapped config with the others', async () => {
      await createGlobalSetup({ enabled: false })(config([START, '/a.js', MARK, '/b.js', MARK]));
      at(700);
      globalSetupEnd();
      const inner = createGlobalSetup({ enabled: false }, () => at(1_000));
      await inner(config([START, '/a.js', MARK, '/b.js', MARK]));
      globalSetupEnd();
      expect(phases()[0]).toEqual(['phase', 'setup', 'Global setup', 0, 1_000, 'passed']);
    });

    it('measures nothing of a config that only names createGlobalSetup, but its steps', async () => {
      expect(await createGlobalSetup({ enabled: false })(config(['/gs.js', '/a.js'], ['/t.js']))).toBeUndefined();
      at(500);
      piwiStep('Seed database', { duration: 200 });
      at(21_000);
      piwiStep('Drop database', { duration: 200 });
      expect(brief(collectRunPhases(run())).map(([category, phase]) => [category, phase])).toEqual([
        ['step', 'setup'],
        ['phase', 'tests'],
        ['step', 'teardown'],
      ]);
    });

    it('files a step of another reporter’s onBegin under the tests of a config with no global setup', async () => {
      await createGlobalSetup({ enabled: false })(config([START]));
      at(4_900);
      piwiStep('Connect', { duration: 0 });
      expect(collectRunPhases(run())[0]).toMatchObject({ title: 'Connect', phase: 'tests' });
    });

    it('measures the teardown of a run Piwi’s own part of the global setup stopped', async () => {
      const checks = createGlobalSetup({ checkBaseUrl: { timeout: 1 } } as never);
      const wrapped = { ...config([START, '/a.js', MARK], ['/t.js', END]), projects: [] };
      Object.defineProperty(wrapped, 'reporter', {
        get: () => {
          throw new Error('stopped');
        },
      });
      at(1_000);
      await expect(checks(wrapped)).rejects.toThrow('stopped');
      at(1_500);
      piwiStep('Stop containers', { duration: 400 });
      at(2_000);
      globalTeardownEnd();
      noteRunError(new Error('stopped'));
      expect(brief(collectRunPhases(stopped({ endedAt: T0 + 2_100, reachedAt: T0 + 2_100 })))).toEqual([
        ['phase', 'teardown', 'Global teardown', 1_000, 1_000, 'passed'],
        ['step', 'teardown', 'Stop containers', 1_100, 400, 'passed'],
      ]);
    });

    it('times the setup and the teardown of createGlobalSetup by itself', async () => {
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
      expect(phases().filter(([, phase]) => phase !== 'tests')).toEqual([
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
      expect(brief(collectRunPhases(stopped()))).toEqual([['phase', 'setup', 'Global setup', 0, 500, 'failed']]);
    });

    it('marks the teardown of createGlobalSetup failed when it throws, however short, and throws on', async () => {
      const setup = createGlobalSetup({ enabled: false }, () => () => {
        throw new Error('still in use');
      });
      const teardown = await setup({ reporter: [] });
      at(20_500);
      await expect(teardown()).rejects.toThrow('still in use');
      expect(phases()[1]).toEqual(['phase', 'teardown', 'Global teardown', 20_500, 0, 'failed']);
    });
  });
});

describe('piwiStep', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    at(0);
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

  it('keeps a measured step that began before the run, in the phase that recorded it', () => {
    at(1_000);
    openSetup(1);
    at(1_200);
    piwiStep('Build the app', { duration: 41_200 });
    at(4_000);
    endSetup();
    at(20_500);
    openTeardown();
    at(20_600);
    piwiStep('Stop the containers', { duration: 900 });
    at(22_000);
    closeTeardown();
    expect(steps()).toEqual([
      ['step', 'setup', 'Build the app', -40_000, 41_200, 'passed'],
      ['step', 'teardown', 'Stop the containers', 19_700, 900, 'passed'],
    ]);
  });

  it('takes a title that is no string, and cuts one between two characters', () => {
    at(1_000);
    piwiStep(3 as never, { duration: 10 });
    piwiStep(undefined as never, { duration: 0 });
    piwiStep(`${'x'.repeat(199)}😀 catalog`, { duration: 0, startedAt: T0 + 1_001 });
    expect(steps().map((step) => step[2])).toEqual(['3', 'undefined', 'x'.repeat(199)]);
  });

  it('puts a step that says when it started in the phase that ran then', () => {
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
