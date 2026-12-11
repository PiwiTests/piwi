import type { TestInfo } from '@playwright/test';
import type { TestCase } from '@playwright/test/reporter';
import { PIWI_ENV_KEYS, PIWI_TEST_RETRIES_ENV } from '../config/env.js';
import { detectCi } from '../support/ci.js';
import { readPrivateFile } from '../support/private-file.js';

/**
 * Shared gate for Piwi's failure-time overlay. Both `inspectOnFailure`
 * (`PIWI_INSPECT_ON_FAIL`) and `pickLocatorOnFailure` (`PIWI_PICK_LOCATOR_ON_FAIL`)
 * open Piwi's own in-page overlay (see `pick-on-failure.ts`) — never
 * Playwright's native inspector — so the experience is fully ours and a
 * confirmed pick flows back into the dashboard.
 *
 * Local-only by design: the overlay needs a human and a visible browser, so the
 * gate requires a headed browser and refuses to run under CI regardless of the
 * flag. It also waits for the final attempt when retries are configured — an
 * attempt that is about to be retried closes without opening the overlay.
 */

/** Everything the gate reads, as plain values so it stays unit-testable. */
export interface InspectionGate {
  /** Raw `PIWI_INSPECT_ON_FAIL` env value — only the string `'true'` enables. */
  enabled: string | undefined;
  /** Whether the run is a CI job, as `detectCi` reads the environment. */
  ci: boolean;
  /** `testInfo.status` at teardown. */
  status: string | undefined;
  /** `testInfo.expectedStatus` — an expected failure (test.fail()) never pauses. */
  expectedStatus: string | undefined;
  /** `testInfo.project.use.headless` — must be explicitly `false` (headed). */
  headless: unknown;
  /** Zero-based attempt index (`testInfo.retry`). */
  retry: number;
  /** The retries the test gives this failure (`retriesForFailure`): its own rules, else its project's. */
  retries: number;
}

/**
 * The retries a project gives a failure with these errors, as Playwright decides them: with a list of rules
 * (`retries: [{ count, condition }]`, Playwright 1.66+), the largest `count` among the rules without a `condition` or
 * whose `condition` matches the message of one of the errors; otherwise `fallback`, the project's `retries`.
 */
export function retriesForFailure(
  rules: unknown,
  fallback: number,
  errors: ReadonlyArray<{ message?: string }>,
): number {
  if (!Array.isArray(rules)) return fallback;
  let retries = 0;
  for (const rule of rules as Array<{ count?: unknown; condition?: unknown }>) {
    if (typeof rule?.count !== 'number') continue;
    const condition = rule.condition;
    const applies =
      !(condition instanceof RegExp) || errors.some((error) => (error.message ?? '').match(condition) !== null);
    if (applies) retries = Math.max(retries, rule.count);
  }
  return retries;
}

/** Whether a failure-time overlay may open in this run: one of the two flags is on, outside CI. */
export function failureOverlayArmed(env: NodeJS.ProcessEnv): boolean {
  if (detectCi(env)) return false;
  return env[PIWI_ENV_KEYS.inspectOnFailure] === 'true' || env[PIWI_ENV_KEYS.pickLocatorOnFailure] === 'true';
}

/** The name every file of `PIWI_TEST_RETRIES` starts with, in the private temporary folder. */
export const TEST_RETRIES_PREFIX = 'piwi-test-retries-';

/** A retry rule of a test as the reporter writes it for the workers: its count, and its condition's pattern. */
export interface WrittenRetryRule {
  count: number;
  condition?: { source: string; flags: string };
}

/**
 * Each test's own retry rules, by test id, as Playwright's loader gives them: those of its nearest
 * `test.describe.configure({ retries })`, else its project's. Before Playwright 1.66 a test has a count alone.
 */
export function testRetryRules(tests: readonly TestCase[]): Record<string, WrittenRetryRule[]> {
  const out: Record<string, WrittenRetryRule[]> = {};
  for (const test of tests) {
    const own = (test as TestCase & { _retries?: unknown })._retries;
    const rules = Array.isArray(own)
      ? (own as Array<{ count?: unknown; condition?: unknown }>)
      : [{ count: test.retries }];
    out[test.id] = rules
      .filter((rule) => typeof rule?.count === 'number')
      .map((rule) =>
        rule.condition instanceof RegExp
          ? { count: rule.count as number, condition: { source: rule.condition.source, flags: rule.condition.flags } }
          : { count: rule.count as number },
      );
  }
  return out;
}

/** The rules of the `PIWI_TEST_RETRIES` file, read once per worker; null when it cannot be read. */
let written: { file: string; rules: Record<string, WrittenRetryRule[]> | null } | undefined;

/** The test's own retry rules, as `testRetryRules` wrote them for the workers, or null when none were written. */
function ownRetryRules(testId: string): Array<{ count: number; condition?: RegExp }> | null {
  const file = process.env[PIWI_TEST_RETRIES_ENV];
  if (!file) return null;
  if (written?.file !== file) {
    written = { file, rules: null };
    try {
      const read = readPrivateFile(file);
      if (read && 'text' in read) written.rules = JSON.parse(read.text) as Record<string, WrittenRetryRule[]>;
    } catch {
      /* the project's rules decide */
    }
  }
  const rules = written.rules?.[testId];
  if (!Array.isArray(rules)) return null;
  try {
    return rules.map((rule) => ({
      count: rule.count,
      ...(rule.condition ? { condition: new RegExp(rule.condition.source, rule.condition.flags) } : {}),
    }));
  } catch {
    return null;
  }
}

/** Decide whether the failing page should be handed to the Inspector. */
export function shouldInspectOnFailure(gate: InspectionGate): boolean {
  if (gate.enabled !== 'true') return false;
  if (gate.ci) return false;
  if (gate.headless !== false) return false;
  if (gate.status !== 'failed' && gate.status !== 'timedOut') return false;
  if (gate.status === gate.expectedStatus) return false;
  // Another attempt is coming — inspect the final failure, not each retry.
  return gate.retry >= gate.retries;
}

/**
 * When a failure-time feature is *enabled* on a *real* failure but the gate
 * still refused for an environmental reason (headless / CI), return a
 * one-line human explanation so "nothing happened" is never a silent mystery.
 * Returns null when the feature is off, the test didn't really fail, or the
 * gate would actually pass (the feature ran, so there is nothing to explain).
 */
export function environmentalSkipReason(gate: InspectionGate): string | null {
  if (gate.enabled !== 'true') return null;
  if (gate.status !== 'failed' && gate.status !== 'timedOut') return null;
  if (gate.status === gate.expectedStatus) return null;
  if (gate.ci) return 'running under CI — this is a headed, local-only feature';
  if (gate.headless !== false) {
    return 'the browser is headless — re-run with --headed (or set use: { headless: false })';
  }
  return null;
}

/**
 * Project the live TestInfo + process env into the plain gate shape. The gate
 * conditions are shared by every failure-time affordance that needs a live
 * headed page; `enabled` selects which opt-in flag arms this one (defaults to
 * the Inspector's `PIWI_INSPECT_ON_FAIL`).
 */
export function inspectionGateFromTestInfo(
  testInfo: TestInfo,
  enabled: string | undefined = process.env.PIWI_INSPECT_ON_FAIL,
): InspectionGate {
  const use = (testInfo.project?.use ?? {}) as { headless?: unknown };
  const errors = testInfo.errors ?? [];
  const own = ownRetryRules(testInfo.testId);
  // Without the test's own rules, the project's, as Playwright 1.66 and later keep them on the worker's project.
  const rules = (testInfo as { _projectInternal?: { retries?: unknown } })._projectInternal?.retries;
  return {
    enabled,
    ci: detectCi(process.env),
    status: testInfo.status,
    expectedStatus: testInfo.expectedStatus,
    headless: use.headless,
    retry: testInfo.retry,
    retries: own ? retriesForFailure(own, 0, errors) : retriesForFailure(rules, testInfo.project?.retries ?? 0, errors),
  };
}
