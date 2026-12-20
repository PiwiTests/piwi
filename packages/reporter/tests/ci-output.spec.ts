import { describe, it, beforeEach, afterEach, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  announceLiveRun,
  clearOutputFile,
  emitResourceSummary,
  emitRunOutputs,
  ciBuildUrlFromMetadata,
  SUMMARY_MAX_FAILURES,
  totalsLine,
  type RunOutput,
} from '../src/internal/support/ci-output.js';
import type { FailureLink } from '../src/internal/support/failure-links.js';
import { Logger } from '../src/internal/support/logger.js';
import { PiwiDashboardReporter } from '../src/public/reporter.js';
import { fakeConfig, fakeSuite } from './_helpers.js';

const OUTPUT: RunOutput = {
  runUrl: 'https://dash.example.com/test-runs/42',
  runId: 42,
  projectId: 7,
  projectName: 'checkout',
  status: 'passed',
  ciBuildUrl: 'https://ci.example.com/build/9',
  failures: [],
};

function failure(i: number): FailureLink {
  return {
    title: `test ${i}`,
    file: 'tests/checkout.spec.ts',
    retry: 1,
    browser: 'chromium',
    headline: null,
    url: `https://dash.example.com/test-runs/42/locate?file=tests%2Fcheckout.spec.ts&title=test%20${i}&retry=1&browser=chromium`,
  };
}

let tmpDir: string;
const silentLogger = new Logger(false);

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-ci-output-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('emitRunOutputs — universal output file', () => {
  it('writes a JSON file with the run identity when outputFile is set', () => {
    const file = path.join(tmpDir, 'nested', 'piwi-run.json');
    emitRunOutputs(OUTPUT, silentLogger, file, {});
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed).toEqual({
      runUrl: OUTPUT.runUrl,
      runId: 42,
      projectId: 7,
      projectName: 'checkout',
      status: 'passed',
      ciBuildUrl: 'https://ci.example.com/build/9',
      failedCount: 0,
      failures: [],
    });
  });

  it('lists the failed tests with their links in the file', () => {
    const file = path.join(tmpDir, 'piwi-run.json');
    emitRunOutputs({ ...OUTPUT, status: 'failed', failures: [failure(1)] }, silentLogger, file, {});
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.failedCount).toBe(1);
    expect(parsed.failures).toEqual([failure(1)]);
  });

  it('does not write a file when outputFile is not set', () => {
    emitRunOutputs(OUTPUT, silentLogger, undefined, {});
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it('never throws when the output file path is unwritable', () => {
    const badPath = path.join(tmpDir, 'a-file');
    fs.writeFileSync(badPath, 'x');
    // Treating an existing file as a directory parent must be swallowed.
    expect(() => emitRunOutputs(OUTPUT, silentLogger, path.join(badPath, 'child.json'), {})).not.toThrow();
  });

  it('removes the file an earlier run wrote, and nothing that is not a file', () => {
    const file = path.join(tmpDir, 'piwi-run.json');
    emitRunOutputs(OUTPUT, silentLogger, file, {});
    clearOutputFile(file, silentLogger);
    expect(fs.existsSync(file)).toBe(false);
    expect(() => clearOutputFile(file, silentLogger)).not.toThrow();
    const folder = path.join(tmpDir, 'folder');
    fs.mkdirSync(folder);
    clearOutputFile(folder, silentLogger);
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('is cleared by the reporter as a run begins, before any dashboard answers', () => {
    const file = path.join(tmpDir, 'piwi-run.json');
    emitRunOutputs(OUTPUT, silentLogger, file, {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const reporter = new PiwiDashboardReporter({ enabled: false, outputFile: file });
    reporter.onBegin(fakeConfig(), fakeSuite());
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe('emitRunOutputs — GitHub Actions', () => {
  it('appends step outputs and a job-summary link, and prints an annotation', () => {
    const outputFile = path.join(tmpDir, 'gh-output');
    const summaryFile = path.join(tmpDir, 'gh-summary');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    emitRunOutputs(OUTPUT, silentLogger, undefined, {
      GITHUB_ACTIONS: 'true',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    const outputs = fs.readFileSync(outputFile, 'utf8');
    expect(outputs).toContain('piwi_run_url=https://dash.example.com/test-runs/42');
    expect(outputs).toContain('piwi_run_id=42');
    expect(outputs).toContain('piwi_run_status=passed');
    expect(outputs).toContain('piwi_project_id=7');
    expect(outputs).toContain('piwi_failed_count=0');

    const summary = fs.readFileSync(summaryFile, 'utf8');
    expect(summary).toContain('[View run](https://dash.example.com/test-runs/42)');
    expect(summary).toContain('**passed**');
    expect(summary).not.toContain('❌');

    expect(stdout).toHaveBeenCalledWith('::notice title=Piwi test run::https://dash.example.com/test-runs/42\n');
  });

  it('lists each failed test with its link in the job summary and counts them in the outputs', () => {
    const outputFile = path.join(tmpDir, 'gh-output');
    const summaryFile = path.join(tmpDir, 'gh-summary');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    emitRunOutputs({ ...OUTPUT, status: 'failed', failures: [failure(1), failure(2)] }, silentLogger, undefined, {
      GITHUB_ACTIONS: 'true',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    expect(fs.readFileSync(outputFile, 'utf8')).toContain('piwi_failed_count=2');
    const summary = fs.readFileSync(summaryFile, 'utf8');
    expect(summary).toContain(`- ❌ [test 1](${failure(1).url}) — \`tests/checkout.spec.ts\``);
    expect(summary).toContain(`- ❌ [test 2](${failure(2).url})`);
    expect(summary).not.toContain('more');
  });

  it('puts the failure headline between the link and the file in the job summary', () => {
    const summaryFile = path.join(tmpDir, 'gh-summary');
    const withHeadline = { ...failure(1), headline: "Expected 26 rows, found 51 — getByRole('row') toHaveCount" };
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    emitRunOutputs({ ...OUTPUT, status: 'failed', failures: [withHeadline] }, silentLogger, undefined, {
      GITHUB_ACTIONS: 'true',
      GITHUB_STEP_SUMMARY: summaryFile,
    });
    const summary = fs.readFileSync(summaryFile, 'utf8');
    expect(summary).toContain(
      `- ❌ [test 1](${withHeadline.url}) — Expected 26 rows, found 51 — getByRole('row') toHaveCount — \`tests/checkout.spec.ts\``,
    );
  });

  it('caps the job summary list and counts the rest', () => {
    const summaryFile = path.join(tmpDir, 'gh-summary');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const failures = Array.from({ length: SUMMARY_MAX_FAILURES + 3 }, (_, i) => failure(i));

    emitRunOutputs({ ...OUTPUT, status: 'failed', failures }, silentLogger, undefined, {
      GITHUB_ACTIONS: 'true',
      GITHUB_STEP_SUMMARY: summaryFile,
    });

    const summary = fs.readFileSync(summaryFile, 'utf8');
    expect(summary.match(/- ❌ /g)).toHaveLength(SUMMARY_MAX_FAILURES);
    expect(summary).toContain('- +3 more');
  });

  it('escapes markdown in a test title', () => {
    const summaryFile = path.join(tmpDir, 'gh-summary');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);

    emitRunOutputs(
      { ...OUTPUT, status: 'failed', failures: [{ ...failure(1), title: 'renders [a] *b*' }] },
      silentLogger,
      undefined,
      { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile },
    );

    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('[renders \\[a\\] \\*b\\*](');
  });

  it('still prints the annotation when GITHUB_OUTPUT/SUMMARY files are absent', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    emitRunOutputs(OUTPUT, silentLogger, undefined, { GITHUB_ACTIONS: 'true' });
    expect(stdout).toHaveBeenCalledWith('::notice title=Piwi test run::https://dash.example.com/test-runs/42\n');
  });
});

describe('announceLiveRun', () => {
  it('names the run’s page as it starts, and on GitHub Actions links it from a notice too', () => {
    const info = vi.spyOn(silentLogger, 'info').mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    announceLiveRun(OUTPUT.runUrl, silentLogger, { GITHUB_ACTIONS: 'true' });
    expect(info).toHaveBeenCalledWith('View live progress: https://dash.example.com/test-runs/42');
    expect(stdout).toHaveBeenCalledWith('::notice title=Piwi live run::https://dash.example.com/test-runs/42\n');

    stdout.mockClear();
    announceLiveRun(OUTPUT.runUrl, silentLogger, { GITLAB_CI: 'true' });
    expect(stdout).not.toHaveBeenCalled();
  });

  it('makes the page a link in a terminal outside CI', () => {
    const info = vi.spyOn(silentLogger, 'info').mockImplementation(() => {});
    const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      announceLiveRun(OUTPUT.runUrl, silentLogger, {});
      announceLiveRun(OUTPUT.runUrl, silentLogger, { PIWI_TERMINAL_PROGRESS: 'off' });
    } finally {
      if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
    }
    expect(info.mock.calls.map(([line]) => line)).toEqual([
      `View live progress: \u001b]8;;${OUTPUT.runUrl}\u001b\\${OUTPUT.runUrl}\u001b]8;;\u001b\\`,
      `View live progress: ${OUTPUT.runUrl}`,
    ]);
  });

  it('escapes what a workflow command would read as its end', () => {
    vi.spyOn(silentLogger, 'info').mockImplementation(() => {});
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    announceLiveRun('https://dash.example.com/test-runs/42?q=100%\n::error::x', silentLogger, {
      GITHUB_ACTIONS: 'true',
    });
    expect(stdout).toHaveBeenCalledWith(
      '::notice title=Piwi live run::https://dash.example.com/test-runs/42?q=100%25%0A::error::x\n',
    );
  });
});

describe('emitResourceSummary', () => {
  const lines = [
    'Resources: 1 leak',
    '  leaked   context     tests/cart.spec.ts:4 · 1 test · open 2.0 s past its test',
  ];

  it('adds the resource summary to the GitHub job summary as preformatted text', () => {
    const summaryFile = path.join(tmpDir, 'gh-summary');
    emitResourceSummary(lines, silentLogger, { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile });
    expect(fs.readFileSync(summaryFile, 'utf8')).toBe(
      ['### Piwi resources', '', '```text', ...lines, '```', '', ''].join('\n'),
    );
  });

  it('writes nothing outside GitHub Actions, or with nothing to report', () => {
    const summaryFile = path.join(tmpDir, 'gh-summary');
    emitResourceSummary(lines, silentLogger, { GITHUB_STEP_SUMMARY: summaryFile });
    emitResourceSummary([], silentLogger, { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryFile });
    expect(fs.existsSync(summaryFile)).toBe(false);
  });
});

describe('emitRunOutputs — GitLab CI', () => {
  it('writes a dotenv report at the default path', () => {
    const cwd = process.cwd();
    process.chdir(tmpDir);
    try {
      emitRunOutputs(OUTPUT, silentLogger, undefined, { GITLAB_CI: 'true' });
      const dotenv = fs.readFileSync(path.join(tmpDir, 'piwi.env'), 'utf8');
      expect(dotenv).toContain('PIWI_RUN_URL=https://dash.example.com/test-runs/42');
      expect(dotenv).toContain('PIWI_RUN_ID=42');
      expect(dotenv).toContain('PIWI_RUN_STATUS=passed');
      expect(dotenv).toContain('PIWI_FAILED_COUNT=0');
      expect(dotenv).toContain('PIWI_PROJECT_ID=7');
      expect(dotenv).toContain('PIWI_CI_BUILD_URL=https://ci.example.com/build/9');
    } finally {
      process.chdir(cwd);
    }
  });

  it('honors PIWI_DOTENV_FILE for the dotenv path', () => {
    const file = path.join(tmpDir, 'custom.env');
    emitRunOutputs(OUTPUT, silentLogger, undefined, { GITLAB_CI: 'true', PIWI_DOTENV_FILE: file });
    expect(fs.readFileSync(file, 'utf8')).toContain('PIWI_RUN_URL=https://dash.example.com/test-runs/42');
  });
});

describe('emitRunOutputs — what the dashboard answered', () => {
  it('writes no output for a run id that is not a number, and no line a project id would add', () => {
    const githubOutput = path.join(tmpDir, 'github-output');
    const dotenv = path.join(tmpDir, 'piwi.env');
    const env = { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: githubOutput, GITLAB_CI: 'true', PIWI_DOTENV_FILE: dotenv };
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    emitRunOutputs({ ...OUTPUT, runId: '1\nNODE_OPTIONS=--require=/tmp/evil.js' }, silentLogger, undefined, env);
    expect(fs.existsSync(githubOutput)).toBe(false);
    expect(fs.existsSync(dotenv)).toBe(false);

    emitRunOutputs({ ...OUTPUT, runId: '42', projectId: '7\ndeploy_ok=true' }, silentLogger, undefined, env);
    expect(fs.readFileSync(githubOutput, 'utf8')).toContain('piwi_run_id=42\n');
    expect(fs.readFileSync(githubOutput, 'utf8')).not.toMatch(/deploy_ok|piwi_project_id/);
    expect(fs.readFileSync(dotenv, 'utf8')).not.toMatch(/deploy_ok|PIWI_PROJECT_ID/);
  });

  it('keeps every value of a key=value line on its line', () => {
    const dotenv = path.join(tmpDir, 'piwi.env');
    emitRunOutputs({ ...OUTPUT, status: 'passed\nNODE_OPTIONS=x' }, silentLogger, undefined, {
      GITLAB_CI: 'true',
      PIWI_DOTENV_FILE: dotenv,
    });
    expect(fs.readFileSync(dotenv, 'utf8')).toContain('PIWI_RUN_STATUS=passedNODE_OPTIONS=x\n');
    expect(fs.readFileSync(dotenv, 'utf8')).not.toMatch(/^NODE_OPTIONS/m);
  });
});

describe('ciBuildUrlFromMetadata', () => {
  it('prefers buildUrl, then pipelineUrl, then jobUrl', () => {
    expect(ciBuildUrlFromMetadata({ ci: { buildUrl: 'b', pipelineUrl: 'p', jobUrl: 'j' } })).toBe('b');
    expect(ciBuildUrlFromMetadata({ ci: { pipelineUrl: 'p', jobUrl: 'j' } })).toBe('p');
    expect(ciBuildUrlFromMetadata({ ci: { jobUrl: 'j' } })).toBe('j');
  });

  it('returns undefined when there is no CI metadata', () => {
    expect(ciBuildUrlFromMetadata(undefined)).toBeUndefined();
    expect(ciBuildUrlFromMetadata({})).toBeUndefined();
    expect(ciBuildUrlFromMetadata({ ci: {} })).toBeUndefined();
  });
});

describe('emitRunOutputs — the run totals', () => {
  const totals = {
    totalTests: 124,
    passedTests: 118,
    failedTests: 2,
    flakyTests: 1,
    skippedTests: 4,
    didNotRunTests: 0,
    durationMs: 252_400.6,
  };
  const counted: RunOutput = { ...OUTPUT, status: 'failed', failures: [failure(1), failure(2)], totals };

  it('adds them to the step outputs and the job summary', () => {
    const outputFile = path.join(tmpDir, 'gh-output');
    const summaryFile = path.join(tmpDir, 'gh-summary');
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    emitRunOutputs(counted, silentLogger, undefined, {
      GITHUB_ACTIONS: 'true',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
    });
    const outputs = fs.readFileSync(outputFile, 'utf8');
    for (const line of [
      'piwi_total_count=124',
      'piwi_passed_count=118',
      'piwi_flaky_count=1',
      'piwi_skipped_count=4',
      'piwi_did_not_run_count=0',
      'piwi_duration_ms=252401',
    ]) {
      expect(outputs).toContain(line);
    }
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('118 passed · 2 failed · 1 flaky · 4 skipped · 4m 12s');
  });

  it('adds them to the dotenv report and the output file', () => {
    const dotenvFile = path.join(tmpDir, 'piwi.env');
    const outputFile = path.join(tmpDir, 'piwi-run.json');
    emitRunOutputs(counted, silentLogger, outputFile, { GITLAB_CI: 'true', PIWI_DOTENV_FILE: dotenvFile });
    const dotenv = fs.readFileSync(dotenvFile, 'utf8');
    expect(dotenv).toContain('PIWI_TOTAL_COUNT=124');
    expect(dotenv).toContain('PIWI_DID_NOT_RUN_COUNT=0');
    expect(dotenv).toContain('PIWI_DURATION_MS=252401');
    expect(JSON.parse(fs.readFileSync(outputFile, 'utf8'))).toMatchObject({
      failedCount: 2,
      totalCount: 124,
      passedCount: 118,
      flakyCount: 1,
      skippedCount: 4,
      didNotRunCount: 0,
      durationMs: 252401,
    });
  });

  it('leaves them out of a run it did not count', () => {
    const outputFile = path.join(tmpDir, 'piwi-run.json');
    emitRunOutputs(OUTPUT, silentLogger, outputFile, {});
    expect(JSON.parse(fs.readFileSync(outputFile, 'utf8'))).not.toHaveProperty('totalCount');
  });
});

describe('totalsLine', () => {
  it('counts what happened and names the length', () => {
    const base = { totalTests: 3, passedTests: 3, failedTests: 0, flakyTests: 0, skippedTests: 0, didNotRunTests: 0 };
    expect(totalsLine({ ...base, durationMs: 850 })).toBe('3 passed · 0 failed · 850ms');
    expect(totalsLine({ ...base, didNotRunTests: 2, durationMs: 42_000 })).toBe(
      '3 passed · 0 failed · 2 did not run · 42s',
    );
    expect(totalsLine({ ...base, durationMs: 3_780_000 })).toBe('3 passed · 0 failed · 1h 3m');
  });
});
