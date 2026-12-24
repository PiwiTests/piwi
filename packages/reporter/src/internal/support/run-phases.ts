/**
 * The phases of a run beside its tests: the config's own global setup, its teardown, and what the reporters listed
 * before Piwi do once the run ended, with the steps `piwiStep` names in them.
 *
 * Playwright reports none of them, so Piwi's modules around the config's own mark their bounds. `wrapConfig` puts
 * `global-setup-module` first in `globalSetup` and `global-setup-end-module` last, and `global-teardown-module` last
 * in `globalTeardown`. Playwright tears down in the opposite order of the setup: the functions the global setups
 * returned, the last one's first, then the global teardowns. So the setup runs from the first module to the last,
 * and the teardown from the function the last one returned to the global teardown module.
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
  failed?: boolean;
}

/** A step `piwiStep` recorded: when it started, how long it took and how it ended. */
export interface RunStep {
  title: string;
  startedAt: number;
  duration: number;
  failed: boolean;
}

interface RunPhases {
  /** Whether the config puts `global-setup-end-module` after its own global setups. */
  setupIsClosed: boolean;
  /** When the config's own global setup began, while it runs. */
  setupOpenedAt: number | null;
  setup: Span | null;
  /** The teardown, its end moved by each module that marks one: the last mark is the end. */
  teardown: Span | null;
  /** When Playwright reported an error of the run once its global setup ended, outside its tests' own. */
  errorsAt: number[];
  /** The error noted last, which Playwright hands to each reporter in turn. */
  lastError: unknown;
  steps: RunStep[];
}

function store(): RunPhases {
  const holder = globalThis as Record<symbol, unknown>;
  return (holder[STORE] ??= {
    setupIsClosed: false,
    setupOpenedAt: null,
    setup: null,
    teardown: null,
    errorsAt: [],
    lastError: null,
    steps: [],
  } satisfies RunPhases) as RunPhases;
}

/** Say whether a module of Piwi's runs after the config's own global setups, as `wrapConfig` puts one. */
export function setSetupClosed(closed: boolean): void {
  store().setupIsClosed = closed;
}

/**
 * The run's global setup begins: what an earlier run of this process measured goes. `timed` when the caller times the
 * setup itself; otherwise the setup is measured only where a module of Piwi's runs after it.
 */
export function openSetup(timed = false): void {
  const phases = store();
  phases.setupOpenedAt = timed || phases.setupIsClosed ? Date.now() : null;
  phases.setup = null;
  phases.teardown = null;
  phases.errorsAt = [];
}

/** The config's own global setup ended. */
export function closeSetup(failed = false): void {
  const phases = store();
  const startedAt = phases.setupOpenedAt ?? phases.setup?.startedAt;
  if (startedAt === undefined) return;
  phases.setup = { startedAt, endedAt: Date.now(), failed };
  phases.setupOpenedAt = null;
}

/** The teardown begins, unless it began already. */
export function openTeardown(): void {
  const now = Date.now();
  store().teardown ??= { startedAt: now, endedAt: now };
}

/** The teardown ran until now, whatever runs after it moving its end. */
export function closeTeardown(): void {
  openTeardown();
  store().teardown!.endedAt = Date.now();
}

/**
 * Playwright reported an error of the run. The one that stops the config's global setup ends it, and the teardown
 * begins there.
 */
export function noteRunError(error: unknown): void {
  const phases = store();
  if (phases.lastError === error) return;
  phases.lastError = error;
  if (phases.setupOpenedAt !== null) closeSetup(true);
  if (phases.setup?.failed && !phases.teardown) openTeardown();
  else if (phases.errorsAt.length < MAX_RUN_STEPS) phases.errorsAt.push(Date.now());
}

/** Keep a step `piwiStep` measured. */
export function recordRunStep(step: RunStep): void {
  const { steps } = store();
  steps.push(step);
  if (steps.length > MAX_RUN_STEPS) steps.shift();
}

/** Run `fn` and keep how long it took as a step. What it throws goes on to the caller, the step kept as failed. */
export async function timeRunStep<T>(title: string, fn: () => T | Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const from = performance.now();
  let failed = true;
  try {
    const result = await fn();
    failed = false;
    return result;
  } finally {
    recordRunStep({ title, startedAt, duration: performance.now() - from, failed });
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
  /** From `onBegin` to the last test's end; null for a run that ran none. */
  tests: { startedAt: number; endedAt: number; failed: boolean } | null;
  /** The shard of the run, whose phases are its own. */
  shardIndex: number | null;
}

/** The phases and steps this process measured for the run, in the order they started, as the dashboard takes them. */
export function collectRunPhases(run: RunBounds): SetupStep[] {
  const { setup, teardown, errorsAt, steps } = store();
  const ofRun = <T extends { startedAt: number }>(span: T | null): T | null =>
    span && span.startedAt >= run.startedAt ? span : null;

  const spans: Array<Span & { phase: RunPhaseName }> = [];
  const measured = ofRun(setup);
  if (measured) spans.push({ phase: 'setup', ...measured });
  if (run.tests) spans.push({ phase: 'tests', ...run.tests });
  const torn = ofRun(teardown);
  if (torn) {
    const failed = errorsAt.some((at) => at >= torn.startedAt && at <= torn.endedAt);
    spans.push({ phase: 'teardown', ...torn, failed });
  }
  spans.push({ phase: 'reporters', startedAt: run.endedAt, endedAt: Math.max(run.endedAt, run.reachedAt) });

  /** The phase that ran at `at`: a phase nothing measured is told by the ones around it. */
  const phaseAt = (at: number): RunPhaseName => {
    if (at >= run.endedAt) return 'reporters';
    if (torn && at >= torn.startedAt) return 'teardown';
    if (!run.tests || at < run.tests.startedAt) return 'setup';
    return at < run.tests.endedAt ? 'tests' : 'teardown';
  };
  const named = steps
    .filter((step) => step.startedAt >= run.startedAt)
    .map((step) => ({ ...step, phase: phaseAt(step.startedAt) }));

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
      title: hideSecretsInText(step.title).slice(0, MAX_TITLE_LENGTH),
      category: 'step',
      phase: step.phase,
      startedAt: Math.round(step.startedAt),
      duration: Math.round(step.duration),
      status: step.failed ? 'failed' : 'passed',
      ...own,
    })),
  ].sort((a, b) => a.startedAt - b.startedAt);
}
