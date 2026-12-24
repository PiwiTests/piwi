/**
 * The phases of a run beside its tests: the config's own global setup, its teardown, and what the reporters listed
 * before Piwi do once the run ended, with the steps `piwiStep` names in them.
 *
 * Playwright reports none of them, so Piwi's modules around the config's own mark their bounds. `wrapConfig` puts
 * `global-setup-module` first in `globalSetup`, `global-setup-end-module` after each of the config's own, and
 * `global-teardown-module` last in `globalTeardown`. Playwright tears down in the opposite order of the setup: the
 * functions the global setups that began returned, the last one's first, then the global teardowns. The first of
 * Piwi's functions it calls is therefore where the teardown begins, and where a setup still open was stopped, by an
 * error, an interruption or the global timeout. A reporter hears of the error of a stopped setup only once the run is
 * torn down, so the phases never rest on it.
 *
 * Playwright runs those modules, the config and the reporters in one process, where each of Piwi's is a bundle of
 * its own: they share what they measured on `globalThis`.
 */
import { hideSecretsInText } from '@piwitests/core/mask';
import type { RunPhaseName, SetupStep } from '../../types/wire.js';

const STORE = Symbol.for('piwi.runPhases');

/** The steps kept, the latest ones: a loop that names a step per item fills the run's record no further. */
export const MAX_RUN_STEPS = 500;
/** The longest title a step is sent with. */
const MAX_TITLE_LENGTH = 200;
/** A phase shorter than this ran nothing worth a line, unless a step ran in it or it failed. */
export const MIN_PHASE_MS = 10;

const PHASE_TITLES: Record<RunPhaseName, string> = {
  setup: 'Global setup',
  tests: 'Tests',
  teardown: 'Global teardown',
  reporters: 'Other reporters',
};

interface Span {
  startedAt: number;
  endedAt: number;
  failed: boolean;
}

/** A step `piwiStep` recorded. */
interface RunStep {
  title: string;
  startedAt: number;
  /** Null while the step runs. */
  duration: number | null;
  failed: boolean;
  /** When `piwiStep` was called, which tells the run the step belongs to. */
  recordedAt: number;
  /** The measured phase that was running then; null when none was, or for a step that says when it started. */
  phase: RunPhaseName | null;
  /** The time that tells its phase when `phase` does not. */
  at: number;
}

interface RunPhases {
  /** The config's own global setups that have yet to end, while the setup is measured. */
  setupsLeft: number;
  /** When the config's own global setup began, while it runs. */
  setupOpenedAt: number | null;
  setup: Span | null;
  /** When Piwi's own part of the global setup stopped the run, before the config's. */
  stoppedAt: number | null;
  /** The teardown, its end null until the last of Piwi's modules marks it. */
  teardown: { startedAt: number; endedAt: number | null; failed: boolean } | null;
  /** The errors of the run outside its workers, by when Playwright reported each. */
  errors: Map<unknown, number>;
  steps: RunStep[];
}

function store(): RunPhases {
  const holder = globalThis as Record<symbol, unknown>;
  return (holder[STORE] ??= {
    setupsLeft: 0,
    setupOpenedAt: null,
    setup: null,
    stoppedAt: null,
    teardown: null,
    errors: new Map(),
    steps: [],
  } satisfies RunPhases) as RunPhases;
}

/** A run begins: the phases an earlier run of this process measured go. Its steps stay, told apart by their time. */
export function beginRunPhases(): void {
  Object.assign(store(), { setupsLeft: 0, setupOpenedAt: null, setup: null, stoppedAt: null, teardown: null });
  store().errors.clear();
}

/** The config's own global setup begins, made of `setups` of them; with none, it ends at once. */
export function openSetup(setups: number): void {
  const phases = store();
  phases.setupOpenedAt = Date.now();
  phases.setupsLeft = setups;
  if (setups === 0) endSetup();
}

/** Whether a global setup is being measured. */
export function setupIsOpen(): boolean {
  return store().setupOpenedAt !== null;
}

/** One of the config's own global setups ended: the last one ends the setup, and so does one that failed. */
export function endSetup(failed = false): void {
  const phases = store();
  if (phases.setupOpenedAt === null) return;
  phases.setupsLeft -= 1;
  if (phases.setupsLeft > 0 && !failed) return;
  phases.setup = { startedAt: phases.setupOpenedAt, endedAt: Date.now(), failed };
  phases.setupOpenedAt = null;
}

/** Piwi's own part of the global setup stops the run, before any global setup of the config's. */
export function stopBeforeSetup(): void {
  store().stoppedAt = Date.now();
}

/** The teardown begins, unless it began already. A setup still open was stopped here. */
export function openTeardown(): void {
  endSetup(true);
  store().teardown ??= { startedAt: Date.now(), endedAt: null, failed: false };
}

/** The teardown ended. */
export function closeTeardown(failed = false): void {
  const { teardown } = store();
  if (!teardown) return;
  teardown.endedAt = Date.now();
  teardown.failed ||= failed;
}

/** Playwright reported an error of the run outside its workers. It hands the same one to each reporter in turn. */
export function noteRunError(error: unknown): void {
  const { errors } = store();
  if (!errors.has(error) && errors.size < MAX_RUN_STEPS) errors.set(error, Date.now());
}

/** The measured phase that runs now, or null. */
function phaseNow(): RunPhaseName | null {
  const { setupOpenedAt, teardown } = store();
  if (setupOpenedAt !== null) return 'setup';
  return teardown?.endedAt === null ? 'teardown' : null;
}

function keepStep(step: RunStep): RunStep {
  const { steps } = store();
  steps.push(step);
  if (steps.length > MAX_RUN_STEPS) steps.shift();
  return step;
}

/** Keep a step measured elsewhere, which ends now unless it says when it started. */
export function recordRunStep(title: string, duration: number, startedAt: number | null, failed: boolean): void {
  const now = Date.now();
  keepStep({
    title,
    startedAt: startedAt ?? now - duration,
    duration,
    failed,
    recordedAt: now,
    phase: startedAt === null ? phaseNow() : null,
    at: startedAt ?? now,
  });
}

/** Run `fn` and keep how long it took as a step. What it throws goes on to the caller, the step kept as failed. */
export async function timeRunStep<T>(title: string, fn: () => T | Promise<T>): Promise<T> {
  const now = Date.now();
  const from = performance.now();
  const step = keepStep({
    title,
    startedAt: now,
    duration: null,
    failed: false,
    recordedAt: now,
    phase: phaseNow(),
    at: now,
  });
  try {
    return await fn();
  } catch (error) {
    step.failed = true;
    throw error;
  } finally {
    step.duration = performance.now() - from;
  }
}

/** What the reporter knows of the run as its `onEnd` is called. */
export interface RunBounds {
  /** When Playwright began the run, before any global setup: an earlier run of this process measured nothing here. */
  startedAt: number;
  /** When Playwright handed the run's end to its first reporter. */
  endedAt: number;
  /** When it reached Piwi's. */
  reachedAt: number;
  /** Whether a signal stopped the run, which Playwright reports no error for. */
  interrupted: boolean;
  /** From `onBegin` to the last test's end; null for a run that ran none. */
  tests: Span | null;
  /** The shard of the run, whose phases are its own. */
  shardIndex: number | null;
}

/** `title` as a step is sent with: what may be a secret hidden, then cut, never inside a character. */
function sentTitle(title: string): string {
  const hidden = hideSecretsInText(title);
  return hidden.length <= MAX_TITLE_LENGTH ? hidden : hidden.slice(0, MAX_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
}

/** The phases and steps this process measured for the run, in the order they started, as the dashboard takes them. */
export function collectRunPhases(run: RunBounds): SetupStep[] {
  const { setupOpenedAt, stoppedAt, errors, steps, ...measured } = store();
  const inRun = (at: number | null | undefined): at is number => typeof at === 'number' && at >= run.startedAt;
  const teardown = inRun(measured.teardown?.startedAt) ? measured.teardown : null;
  // Playwright times a run on a clock that a suspended machine can stop: it ended no earlier than what it ran.
  const endedAt = Math.max(run.endedAt, teardown?.endedAt ?? 0, run.tests?.endedAt ?? 0);

  let setup = inRun(measured.setup?.startedAt) ? measured.setup : null;
  // One that nothing closed ran until the run was stopped.
  if (inRun(setupOpenedAt)) setup = { startedAt: setupOpenedAt, endedAt: teardown?.startedAt ?? endedAt, failed: true };
  /** When the global setup stopped the run, before its tests; null when it did not. */
  const stopped = setup?.failed ? setup.endedAt : inRun(stoppedAt) ? stoppedAt : null;

  const spans: Array<Span & { phase: RunPhaseName }> = [];
  if (setup) spans.push({ phase: 'setup', ...setup });
  if (run.tests) spans.push({ phase: 'tests', ...run.tests });
  if (teardown) {
    const until = teardown.endedAt ?? endedAt;
    const errorsAt = [...errors.values()].filter(inRun);
    // Playwright reports the errors of a run stopped in its setup once it is torn down, the setup's own first.
    const threw =
      stopped === null
        ? errorsAt.some((at) => at >= teardown.startedAt && at <= until)
        : errorsAt.length > (run.interrupted ? 0 : 1);
    const failed = teardown.failed || teardown.endedAt === null || threw;
    spans.push({ phase: 'teardown', startedAt: teardown.startedAt, endedAt: until, failed });
  }
  spans.push({ phase: 'reporters', startedAt: endedAt, endedAt: Math.max(endedAt, run.reachedAt), failed: false });

  /** The phase that ran at `at`: a phase nothing measured is told by the ones around it. */
  const phaseAt = (at: number): RunPhaseName => {
    if (at >= endedAt) return 'reporters';
    if (at >= (teardown?.startedAt ?? stopped ?? Infinity)) return 'teardown';
    const afterSetup = setup !== null && at > setup.endedAt;
    if (!run.tests) return afterSetup ? 'teardown' : 'setup';
    if (at < run.tests.startedAt) return afterSetup ? 'tests' : 'setup';
    return at < run.tests.endedAt ? 'tests' : 'teardown';
  };
  const named = steps
    .filter((step) => inRun(step.recordedAt))
    .flatMap((step) => {
      const phase = step.phase ?? phaseAt(step.at);
      if (step.duration !== null) return [{ ...step, phase, duration: step.duration }];
      // Still running: what stopped its phase stopped it.
      const span = spans.find((candidate) => candidate.phase === phase);
      return span?.failed
        ? [{ ...step, phase, duration: Math.max(0, span.endedAt - step.startedAt), failed: true }]
        : [];
    });

  const kept = spans.filter(
    (span) =>
      span.endedAt - span.startedAt >= MIN_PHASE_MS || span.failed || named.some((step) => step.phase === span.phase),
  );
  // The tests alone say nothing the run's own duration does not.
  if (kept.every((span) => span.phase === 'tests') && named.length === 0) return [];

  const own = { workerIndex: null, shardIndex: run.shardIndex };
  return [
    ...kept.map((span) => ({
      title: PHASE_TITLES[span.phase],
      category: 'phase',
      phase: span.phase,
      startedAt: Math.round(span.startedAt),
      duration: Math.max(0, Math.round(span.endedAt - span.startedAt)),
      status: span.failed ? 'failed' : 'passed',
      ...own,
    })),
    ...named.map((step) => ({
      title: sentTitle(step.title),
      category: 'step',
      phase: step.phase,
      startedAt: Math.round(step.startedAt),
      duration: Math.round(step.duration),
      status: step.failed ? 'failed' : 'passed',
      ...own,
    })),
  ].sort((a, b) => a.startedAt - b.startedAt);
}
