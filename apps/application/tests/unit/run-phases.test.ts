import { describe, expect, test } from 'vitest';
import { isRunPhaseStep, layOutRunRows, runPhaseDurations } from '#shared/run-phases';
import type { SetupStepEvent } from '../../types/api';
// The reporter's source, not its build: what it sends is what these helpers read.
import type { SetupStep } from '../../../../packages/reporter/src/types/wire';
import { runStepColumns } from '../../server/utils/run-steps';

const T0 = 1_793_000_000_000;

function phase(name: 'setup' | 'tests' | 'teardown' | 'reporters', at: number, duration: number, shardIndex?: number) {
  return {
    title: name,
    category: 'phase',
    phase: name,
    startedAt: T0 + at,
    duration,
    status: 'passed',
    workerIndex: null,
    shardIndex: shardIndex ?? null,
  } satisfies SetupStep & SetupStepEvent;
}

function named(title: string, at: number, duration: number) {
  return { ...phase('setup', at, duration), title, category: 'step' as const };
}

const beforeAll: SetupStepEvent = {
  title: 'beforeAll hook',
  category: 'hook',
  startedAt: T0,
  duration: 40,
  status: 'passed',
  workerIndex: 0,
};

describe('runPhaseDurations', () => {
  test('reads each phase the run names, null for the others', () => {
    const steps = [phase('setup', -2800, 2800), named('Seed', -2500, 2000), phase('tests', 0, 9000), beforeAll];
    expect(runPhaseDurations(steps)).toEqual({ setup: 2800, tests: 9000, teardown: null, reporters: null });
  });

  test('counts each phase of a sharded run as its longest shard', () => {
    const steps = [
      phase('setup', 0, 2000, 1),
      phase('teardown', 9000, 300, 1),
      phase('setup', 0, 5000, 2),
      phase('teardown', 9000, 100, 2),
    ];
    expect(runPhaseDurations(steps)).toMatchObject({ setup: 5000, teardown: 300 });
  });

  test('reads nothing from what is not a phase with a duration', () => {
    const none = { setup: null, tests: null, teardown: null, reporters: null };
    expect(runPhaseDurations(null)).toEqual(none);
    expect(runPhaseDurations('setup')).toEqual(none);
    expect(
      runPhaseDurations([
        null,
        7,
        { category: 'phase' },
        { category: 'phase', phase: 'warmup', duration: 5 },
        { category: 'phase', phase: 'setup', duration: '5' },
        { category: 'phase', phase: 'setup', duration: -5 },
        { category: 'phase', phase: 'setup', duration: Number.NaN },
      ]),
    ).toEqual(none);
  });

  test('tells a phase and its steps from a hook of a worker', () => {
    expect([phase('setup', 0, 1), named('Seed', 0, 1), beforeAll].map(isRunPhaseStep)).toEqual([true, true, false]);
  });
});

describe('runStepColumns', () => {
  test('stores the steps with the time of the setup and of the teardown, in whole milliseconds a column holds', () => {
    const steps = [phase('setup', 0, 2800.6), phase('teardown', 9000, 5e12)];
    expect(runStepColumns(steps)).toEqual({ setupSteps: steps, setupDuration: 2801, teardownDuration: 2_147_483_647 });
  });

  test('writes null for a run that sent only hooks, and nothing for one that sent no step', () => {
    expect(runStepColumns([beforeAll])).toEqual({
      setupSteps: [beforeAll],
      setupDuration: null,
      teardownDuration: null,
    });
    expect(runStepColumns(null)).toEqual({});
    expect(runStepColumns(undefined)).toEqual({});
  });

  test('takes nothing that is no list, and drops what is no step', () => {
    expect(runStepColumns({ a: 1 })).toEqual({});
    expect(runStepColumns([null, 7, beforeAll]).setupSteps).toEqual([beforeAll]);
  });

  test('stores a title PostgreSQL refuses without what it refuses', () => {
    const [step] = runStepColumns([named('Seed\0 \ud83d', 0, 1)]).setupSteps as SetupStepEvent[];
    expect(step!.title).toBe('Seed \ufffd');
  });
});

describe('layOutRunRows', () => {
  test('puts the steps that run at the same time on lanes of their own', () => {
    const steps = [
      phase('setup', -1000, 1000),
      named('Migrate', -400, 300),
      named('Seed', -1000, 600),
      named('Seed users', -900, 200),
      beforeAll,
    ];
    const { byShard, start } = layOutRunRows(steps, T0);
    expect(start).toBe(T0 - 1000);
    expect([...byShard.keys()]).toEqual([null]);
    const row = byShard.get(null)!;
    expect(row.phases.map((step) => step.title)).toEqual(['setup']);
    expect(row.steps.map(({ step, lane }) => [step.title, lane])).toEqual([
      ['Seed', 0],
      ['Seed users', 1],
      ['Migrate', 0],
    ]);
    expect(row.stepLanes).toBe(2);
  });

  test('keeps the phases of each shard apart', () => {
    const { byShard } = layOutRunRows([phase('setup', 0, 10, 2), phase('setup', 5, 10, 1)], T0);
    expect(byShard.get(1)!.phases).toHaveLength(1);
    expect(byShard.get(2)!.phases).toHaveLength(1);
  });

  test('goes by the first phase for a run stopped before its tests', () => {
    expect(layOutRunRows([phase('setup', 0, 10)], Infinity).start).toBe(T0);
    expect(layOutRunRows([], Infinity)).toEqual({ byShard: new Map(), start: Infinity });
  });

  const HOUR = 60 * 60 * 1000;

  test('leaves out a step of another clock, and a phase in another unit of time', () => {
    const seconds = Math.round(T0 / 1000);
    const { byShard, start } = layOutRunRows(
      [
        phase('setup', -100, 100),
        { ...phase('teardown', 0, 10), startedAt: seconds },
        { ...named('In seconds', 0, 10), startedAt: seconds },
        named('Another time zone', -HOUR, 10),
        named('Yet to come', 2 * HOUR, 10),
      ],
      T0,
    );
    expect(start).toBe(T0 - 100);
    expect(byShard.get(null)!.phases).toHaveLength(1);
    expect(byShard.get(null)!.steps).toEqual([]);
  });

  test('keeps a step that began long before the run and ended in it', () => {
    const { byShard, start } = layOutRunRows([phase('setup', -100, 100), named('Build', -2 * HOUR, 2 * HOUR - 50)], T0);
    expect(start).toBe(T0 - 2 * HOUR);
    expect(byShard.get(null)!.steps).toHaveLength(1);
  });

  test('keeps the teardown of a run of more than a day, with its steps', () => {
    const row = layOutRunRows(
      [phase('tests', 0, 25 * HOUR), phase('teardown', 25 * HOUR, 1000), named('Drop database', 25 * HOUR + 10, 500)],
      T0,
    ).byShard.get(null)!;
    expect(row.phases.map((step) => step.title)).toEqual(['tests', 'teardown']);
    expect(row.steps).toHaveLength(1);
  });

  test('shares the lane that frees up first past the most lanes it may take', () => {
    const steps = [named('a', 0, 300), named('b', 10, 100), named('c', 20, 200), named('d', 150, 10)];
    const row = layOutRunRows(steps, T0, 2).byShard.get(null)!;
    expect(row.stepLanes).toBe(2);
    expect(row.steps.map(({ lane }) => lane)).toEqual([0, 1, 1, 1]);
    expect(layOutRunRows(steps, T0).byShard.get(null)!.stepLanes).toBe(3);
  });
});
