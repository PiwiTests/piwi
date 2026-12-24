import { recordRunStep, timeRunStep } from '../internal/support/run-phases.js';

/** A step measured somewhere else, as by the server that seeded the database (`piwiStep`). */
export interface MeasuredStep {
  /** How long it took, in milliseconds. */
  duration: number;
  /** When it started, as a `Date` or in milliseconds since the epoch. Defaults to `duration` before now. */
  startedAt?: number | Date;
  /** How it ended. Defaults to `'passed'`. */
  status?: 'passed' | 'failed';
}

/**
 * Whether this process runs tests: what a worker does is the test's own, which `test.step` names. Playwright sets the
 * variable in each worker.
 */
function inWorker(): boolean {
  return process.env.TEST_WORKER_INDEX !== undefined;
}

/**
 * Name a step of the run outside its tests, so the run page shows how long it took: in a global setup, a global
 * teardown or another reporter listed before Piwi's.
 *
 * With a function, runs it, resolves to what it returns and rejects with what it throws, the step then shown as
 * failed. With a duration measured elsewhere, records that. In a worker it runs the function and records nothing:
 * `test.step` names a step of a test.
 *
 * @example
 * await piwiStep('Seed database', () => seed());
 * piwiStep('Run migrations', { duration: report.migrationsMs });
 */
export function piwiStep<T>(title: string, run: () => T | Promise<T>): Promise<T>;
export function piwiStep(title: string, measured: MeasuredStep): void;
export function piwiStep<T>(title: string, step: (() => T | Promise<T>) | MeasuredStep): Promise<T> | void {
  if (typeof step === 'function') return inWorker() ? (async () => step())() : timeRunStep(title, step);

  const { duration, startedAt, status } = step;
  if (!Number.isFinite(duration) || duration < 0) {
    throw new TypeError(`piwiStep('${title}'): duration must be a number of milliseconds of 0 or more.`);
  }
  if (inWorker()) return;
  const start = startedAt === undefined ? Date.now() - duration : Number(startedAt);
  if (!Number.isFinite(start)) {
    throw new TypeError(`piwiStep('${title}'): startedAt must be a Date or milliseconds since the epoch.`);
  }
  recordRunStep({ title, startedAt: start, duration, failed: status === 'failed' });
}
