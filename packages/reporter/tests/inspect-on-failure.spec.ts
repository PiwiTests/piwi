import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  environmentalSkipReason,
  failureOverlayArmed,
  inspectionGateFromTestInfo,
  retriesForFailure,
  shouldInspectOnFailure,
  testRetryRules,
  type InspectionGate,
} from '../src/internal/capture/inspect-on-failure.js';
import { resolveOptions, applyOptionsToEnv, PIWI_ENV_KEYS, PIWI_TEST_RETRIES_ENV } from '../src/internal/config/env.js';
import { fakeConfig, fakeSuite, withoutCi } from './_helpers.js';
import { PiwiDashboardReporter } from '../src/public/reporter.js';

/** A gate that passes every check — each test flips exactly one field. */
function openGate(overrides: Partial<InspectionGate> = {}): InspectionGate {
  return {
    enabled: 'true',
    ci: false,
    status: 'failed',
    expectedStatus: 'passed',
    headless: false,
    retry: 0,
    retries: 0,
    ...overrides,
  };
}

describe('shouldInspectOnFailure', () => {
  it('opens for a headed local failure when enabled', () => {
    expect(shouldInspectOnFailure(openGate())).toBe(true);
  });

  it('opens for a timed-out test', () => {
    expect(shouldInspectOnFailure(openGate({ status: 'timedOut' }))).toBe(true);
  });

  it('stays closed unless the flag is exactly "true"', () => {
    expect(shouldInspectOnFailure(openGate({ enabled: undefined }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ enabled: 'false' }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ enabled: '1' }))).toBe(false);
  });

  it('never opens under CI, even when enabled', () => {
    expect(shouldInspectOnFailure(openGate({ ci: true }))).toBe(false);
  });

  it('reads CI as detectCi does: a provider that sets no CI counts, CI=0 or false does not', () => {
    const testInfo = { status: 'failed', expectedStatus: 'passed', retry: 0, project: { use: { headless: false } } };
    const saved = { ...process.env };
    const gateWith = (env: Record<string, string>) => {
      Object.assign(withoutCi(process.env), env);
      return inspectionGateFromTestInfo(testInfo as never, 'true');
    };
    try {
      expect(gateWith({ JENKINS_URL: 'https://jenkins.example' }).ci).toBe(true);
      expect(gateWith({ TEAMCITY_VERSION: '2025.03' }).ci).toBe(true);
      expect(gateWith({ CI: '1' }).ci).toBe(true);
      expect(gateWith({ CI: '0' }).ci).toBe(false);
      expect(gateWith({ CI: 'false' }).ci).toBe(false);
      expect(shouldInspectOnFailure(gateWith({}))).toBe(true);
    } finally {
      process.env = saved;
    }
  });

  it('requires an explicitly headed browser', () => {
    expect(shouldInspectOnFailure(openGate({ headless: true }))).toBe(false);
    // Unset headless means Playwright's default (headless) — stays closed.
    expect(shouldInspectOnFailure(openGate({ headless: undefined }))).toBe(false);
  });

  it('only opens for failed/timedOut outcomes', () => {
    expect(shouldInspectOnFailure(openGate({ status: 'passed' }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ status: 'skipped' }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ status: 'interrupted' }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ status: undefined }))).toBe(false);
  });

  it('skips an expected failure (test.fail())', () => {
    expect(shouldInspectOnFailure(openGate({ expectedStatus: 'failed' }))).toBe(false);
  });

  it('waits for the final attempt when retries are configured', () => {
    expect(shouldInspectOnFailure(openGate({ retry: 0, retries: 2 }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ retry: 1, retries: 2 }))).toBe(false);
    expect(shouldInspectOnFailure(openGate({ retry: 2, retries: 2 }))).toBe(true);
  });
});

describe('retriesForFailure', () => {
  const rules = [{ count: 1 }, { count: 3, condition: /Target crashed|worker process exited unexpectedly/ }];

  it('gives a failure the largest count of the rules that apply to its errors', () => {
    expect(retriesForFailure(rules, 3, [{ message: 'expect(locator).toBeVisible() failed' }])).toBe(1);
    expect(retriesForFailure(rules, 3, [{ message: 'page.click: Target crashed' }])).toBe(3);
    expect(
      retriesForFailure(rules, 3, [{ message: 'one' }, { message: 'Error: worker process exited unexpectedly' }]),
    ).toBe(3);
  });

  it('gives none when no rule applies, and the project’s retries without a list', () => {
    expect(retriesForFailure([{ count: 2, condition: /ECONNRESET/ }], 2, [{ message: 'timeout' }])).toBe(0);
    expect(retriesForFailure(undefined, 2, [{ message: 'timeout' }])).toBe(2);
  });

  it('reads the project’s rules off the worker’s TestInfo', () => {
    const testInfo = {
      status: 'failed',
      expectedStatus: 'passed',
      retry: 1,
      errors: [{ message: 'expect(received).toBe(expected)' }],
      project: { use: { headless: false }, retries: 3 },
      _projectInternal: { retries: rules },
    };
    expect(inspectionGateFromTestInfo(testInfo as never, 'true').retries).toBe(1);
  });

  it('reads the test’s own rules, as the reporter wrote them, over its project’s', () => {
    const tests = [
      { id: 'configured', retries: 2, _retries: [{ count: 2 }] },
      { id: 'conditional', retries: 3, _retries: [{ count: 1 }, { count: 3, condition: /Target crashed/i }] },
      { id: 'none', retries: 0, _retries: [{ count: 0 }] },
      { id: 'older', retries: 1 },
    ];
    const written = testRetryRules(tests as never);
    expect(written).toEqual({
      configured: [{ count: 2 }],
      conditional: [{ count: 1 }, { count: 3, condition: { source: 'Target crashed', flags: 'i' } }],
      none: [{ count: 0 }],
      older: [{ count: 1 }],
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-retries-'));
    const file = path.join(dir, 'retries.json');
    fs.writeFileSync(file, JSON.stringify(written), { mode: 0o600 });
    const gate = (testId: string, message: string, project = 0) =>
      inspectionGateFromTestInfo(
        {
          testId,
          status: 'failed',
          expectedStatus: 'passed',
          retry: 0,
          errors: [{ message }],
          project: { use: { headless: false }, retries: project },
        } as never,
        'true',
      ).retries;
    process.env[PIWI_TEST_RETRIES_ENV] = file;
    try {
      expect(gate('configured', 'timeout')).toBe(2);
      expect(gate('none', 'timeout', 2)).toBe(0);
      expect(gate('conditional', 'page.click: target crashed')).toBe(3);
      expect(gate('conditional', 'timeout')).toBe(1);
      expect(gate('unlisted', 'timeout', 2)).toBe(2);
    } finally {
      delete process.env[PIWI_TEST_RETRIES_ENV];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('failureOverlayArmed', () => {
  it('is on with either flag, outside CI', () => {
    expect(failureOverlayArmed({ PIWI_INSPECT_ON_FAIL: 'true' })).toBe(true);
    expect(failureOverlayArmed({ PIWI_PICK_LOCATOR_ON_FAIL: 'true' })).toBe(true);
    expect(failureOverlayArmed({ PIWI_INSPECT_ON_FAIL: 'true', CI: 'true' })).toBe(false);
    expect(failureOverlayArmed({})).toBe(false);
  });
});

describe('environmentalSkipReason', () => {
  it('is null when the feature is off (nothing was opted into)', () => {
    expect(environmentalSkipReason(openGate({ enabled: undefined, headless: true }))).toBeNull();
  });

  it('is null when the run would actually pass the gate (the feature ran)', () => {
    expect(environmentalSkipReason(openGate())).toBeNull();
  });

  it('is null for a non-failure or an expected failure', () => {
    expect(environmentalSkipReason(openGate({ status: 'passed', headless: true }))).toBeNull();
    expect(environmentalSkipReason(openGate({ expectedStatus: 'failed', headless: true }))).toBeNull();
  });

  it('explains a headless skip when enabled on a real failure', () => {
    const reason = environmentalSkipReason(openGate({ headless: true }));
    expect(reason).toMatch(/headless/);
    expect(environmentalSkipReason(openGate({ headless: undefined }))).toMatch(/headless/);
  });

  it('explains a CI skip, and CI wins over headless', () => {
    expect(environmentalSkipReason(openGate({ ci: true }))).toMatch(/CI/);
    expect(environmentalSkipReason(openGate({ ci: true, headless: true }))).toMatch(/CI/);
  });

  it('stays silent when the only reason to skip is a pending retry', () => {
    // The final attempt will produce the message; a mid-retry skip is expected.
    expect(environmentalSkipReason(openGate({ retry: 0, retries: 2 }))).toBeNull();
  });
});

describe('inspectOnFailure option plumbing', () => {
  it('reads PIWI_INSPECT_ON_FAIL as a boolean fallback', () => {
    const saved = process.env.PIWI_INSPECT_ON_FAIL;
    try {
      process.env.PIWI_INSPECT_ON_FAIL = 'true';
      expect(resolveOptions({}).inspectOnFailure).toBe(true);
      process.env.PIWI_INSPECT_ON_FAIL = 'false';
      expect(resolveOptions({}).inspectOnFailure).toBe(false);
      expect(resolveOptions({ inspectOnFailure: true }).inspectOnFailure).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.PIWI_INSPECT_ON_FAIL;
      else process.env.PIWI_INSPECT_ON_FAIL = saved;
    }
  });

  it('bridges the option into the worker env', () => {
    const saved = process.env.PIWI_INSPECT_ON_FAIL;
    try {
      delete process.env.PIWI_INSPECT_ON_FAIL;
      applyOptionsToEnv({ inspectOnFailure: true });
      expect(process.env[PIWI_ENV_KEYS.inspectOnFailure]).toBe('true');
      applyOptionsToEnv({ inspectOnFailure: false });
      expect(process.env[PIWI_ENV_KEYS.inspectOnFailure]).toBe('false');
      // Unset option leaves the env untouched (default-off lives in the gate).
      delete process.env.PIWI_INSPECT_ON_FAIL;
      applyOptionsToEnv({});
      expect(process.env[PIWI_ENV_KEYS.inspectOnFailure]).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.PIWI_INSPECT_ON_FAIL;
      else process.env.PIWI_INSPECT_ON_FAIL = saved;
    }
  });
});

describe("the reporter's handoff of each test's retry rules to the workers", () => {
  it('writes them in onBegin while a failure-time overlay is armed, and removes them in onEnd', async () => {
    const saved = { ...process.env };
    withoutCi(process.env);
    process.env.PIWI_INSPECT_ON_FAIL = 'true';
    delete process.env.PIWI_DASHBOARD_URL;
    delete process.env[PIWI_TEST_RETRIES_ENV];
    try {
      const tests = [{ id: 'configured', retries: 2, _retries: [{ count: 2 }] }];
      const reporter = new PiwiDashboardReporter({ captureResources: false });
      reporter.onBegin(fakeConfig(), { ...fakeSuite(), allTests: () => tests });
      const file = process.env[PIWI_TEST_RETRIES_ENV];
      expect(file).toBeTruthy();
      expect(JSON.parse(fs.readFileSync(file!, 'utf8'))).toEqual({ configured: [{ count: 2 }] });
      await reporter.onEnd({ status: 'passed' } as never);
      expect(fs.existsSync(file!)).toBe(false);
      expect(process.env[PIWI_TEST_RETRIES_ENV]).toBeUndefined();

      delete process.env.PIWI_INSPECT_ON_FAIL;
      new PiwiDashboardReporter({ captureResources: false }).onBegin(fakeConfig(), {
        ...fakeSuite(),
        allTests: () => tests,
      });
      expect(process.env[PIWI_TEST_RETRIES_ENV]).toBeUndefined();
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });
});
