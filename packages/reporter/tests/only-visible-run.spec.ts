import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { TestCase, TestResult } from '@playwright/test/reporter';
import { collectStepMetrics } from '@piwitests/core/step-analysis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findsOnlyVisible } from '../src/internal/collect/only-visible.js';
import { playwrightAtLeast, startServer, withoutCi, type FakeServer } from './_helpers.js';

/**
 * A real Playwright run through the built package's capture fixtures, in a project whose `use` says nothing of
 * `locateOnlyVisible`: one file turns it on with `test.use`, one leaves it off; and one file in a project whose `use`
 * turns it on. Playwright reports each call of the
 * first with `visible()` links the test never wrote; the fixtures say its context finds only visible elements
 * (`piwi-context-options`), and the reporter stores its calls' locators as the test wrote them: as read here from what
 * the run's own reporter gets, and as the Piwi reporter of the run sends them to a fake dashboard.
 */

const pkgRoot = path.join(import.meta.dirname, '..');
const dist = path.join(pkgRoot, 'dist', 'index.js');
// Inside the package, so the suite resolves the same @playwright/test as the built reporter.
const project = path.join(pkgRoot, 'tests', `.only-visible-run-${process.pid}`);

const PAGE = `<button style="display:none">Save</button><button>Save</button><ul><li hidden>z</li><li>a</li><li>b</li></ul>`;

const SPEC = (onlyVisible: boolean) => `const { test, expect } = require('../fixture.cjs');
${onlyVisible ? 'test.use({ locateOnlyVisible: true });\n' : ''}
test('saves', async ({ page }) => {
  await page.setContent(${JSON.stringify(PAGE)});
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('listitem').nth(1).click();
  await expect(page.getByRole('listitem').visible()).toHaveCount(2);
});
`;

/** Each test's steps and attachments, as the run's own reporter gets them. */
const DUMP_REPORTER = `const fs = require('node:fs');
const steps = (list) => list.map((s) => ({ title: s.title, category: s.category, duration: s.duration, subtitle: s.subtitle, params: s.params, steps: steps(s.steps) }));
module.exports = class {
  constructor(options) { this.file = options.outputFile; this.tests = []; }
  onTestEnd(test, result) {
    this.tests.push({
      file: require('node:path').basename(test.location.file),
      status: result.status,
      errors: result.errors.map((e) => e.message),
      use: test.parent.project().use,
      steps: steps(result.steps),
      attachments: result.attachments.filter((a) => a.name.startsWith('piwi-context')).map((a) => ({ name: a.name, contentType: a.contentType, body: a.body?.toString('utf8') })),
    });
  }
  onEnd() { fs.writeFileSync(this.file, JSON.stringify(this.tests)); }
};
`;

interface DumpedTest {
  file: string;
  status: string;
  errors: string[];
  use: Record<string, unknown>;
  steps: unknown[];
  attachments: Array<{ name: string; contentType: string; body?: string }>;
}

let tests: DumpedTest[] = [];
let output = '';
let server: FakeServer | undefined;

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
}

describe.skipIf(!playwrightAtLeast('1.66.0'))('a context that finds only visible elements', () => {
  beforeAll(async () => {
    if (!fs.existsSync(dist)) throw new Error(`${dist} is missing: run \`npm run reporter:build\` before this spec`);
    write(
      'fixture.cjs',
      `const { test: base, expect } = require('@playwright/test');
const { extendPiwiFixtures } = require(${JSON.stringify(dist)});
exports.test = extendPiwiFixtures(base);
exports.expect = expect;
`,
    );
    write('dump-reporter.cjs', DUMP_REPORTER);
    server = await startServer((req, res) => {
      const found = req.url.startsWith('/api/test-runs');
      res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(found ? { runId: 1, projectId: 7 } : {}));
    });
    // Its own outputDir: Playwright defaults to the package's test-results/, which every spawned run clears on start.
    write(
      'playwright.config.cjs',
      `const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 15000,
  workers: 1,
  reporter: [
    [${JSON.stringify(dist)}, {
      serverUrl: ${JSON.stringify(server.url)},
      apiKey: 'pd_test',
      projectName: 'shop',
      streaming: false,
      uploadTraces: false,
      uploadReport: false,
      captureResources: false,
      collectEnvironmentInfo: false,
      uploadManifest: false,
      sampleAriaOnPass: false,
    }],
    ['./dump-reporter.cjs', { outputFile: 'results.json' }],
  ],
  use: { headless: true },
  projects: [
    { name: 'default', testIgnore: /project-on/ },
    { name: 'on', testMatch: /project-on/, use: { locateOnlyVisible: true } },
  ],
});
`,
    );
    write('tests/only-visible.spec.cjs', SPEC(true));
    write('tests/all.spec.cjs', SPEC(false));
    write('tests/project-on.spec.cjs', SPEC(false));

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const name of Object.keys(env)) if (name === 'PWDEBUG' || name.startsWith('PIWI_')) delete env[name];
    withoutCi(env);
    await new Promise<void>((resolve) => {
      execFile(
        process.execPath,
        [createRequire(import.meta.url).resolve('@playwright/test/cli'), 'test'],
        { cwd: project, env, timeout: 120_000 },
        (_error, stdout, stderr) => {
          output = `${stdout}\n${stderr}`;
          resolve();
        },
      );
    });
    const results = path.join(project, 'results.json');
    tests = fs.existsSync(results) ? (JSON.parse(fs.readFileSync(results, 'utf8')) as DumpedTest[]) : [];
  }, 150_000);

  afterAll(async () => {
    await server?.close();
    fs.rmSync(project, { recursive: true, force: true });
  });

  /** The locators a test's calls and assertions are stored with, read as the reporter reads the test. */
  function storedLocators(file: string): { onlyVisible: boolean; locators: unknown[]; reported: unknown[] } {
    const found = tests.find((t) => t.file === file);
    if (!found) throw new Error(`no result for ${file}:\n${output}`);
    expect(found.status, found.errors.join('\n')).toBe('passed');
    const test = { parent: { project: () => ({ use: found.use }) } } as unknown as TestCase;
    const attachments = found.attachments.map((a) => ({
      ...a,
      body: a.body === undefined ? undefined : Buffer.from(a.body),
    })) as TestResult['attachments'];
    const onlyVisible = findsOnlyVisible(test, attachments);
    const locatorsOf = (flags: boolean) =>
      collectStepMetrics(found.steps, null, [], flags)
        .steps.filter((s) => s.params?.locator)
        .map((s) => s.params!.locator);
    return { onlyVisible, locators: locatorsOf(onlyVisible), reported: locatorsOf(false) };
  }

  it("stores a call's locator as the test wrote it, and an assertion's as Playwright gives it", () => {
    const { onlyVisible, locators, reported } = storedLocators('only-visible.spec.cjs');
    expect(onlyVisible).toBe(true);
    expect(reported).toEqual([
      "getByRole('button', { name: 'Save' }).visible()",
      "getByRole('listitem').visible().nth(1)",
      "getByRole('listitem').visible()",
    ]);
    expect(locators).toEqual([
      "getByRole('button', { name: 'Save' })",
      "getByRole('listitem').nth(1)",
      "getByRole('listitem').visible()",
    ]);
  });

  it('writes nothing for a test whose context finds every element, and stores its locators as given', () => {
    const { onlyVisible, locators } = storedLocators('all.spec.cjs');
    expect(onlyVisible).toBe(false);
    expect(tests.find((t) => t.file === 'all.spec.cjs')?.attachments).toEqual([]);
    expect(locators).toEqual([
      "getByRole('button', { name: 'Save' })",
      "getByRole('listitem').nth(1)",
      "getByRole('listitem').visible()",
    ]);
  });

  it("writes that the context finds only visible elements when the project's use turns it on", () => {
    const { onlyVisible, locators } = storedLocators('project-on.spec.cjs');
    expect(onlyVisible).toBe(true);
    expect(tests.find((t) => t.file === 'project-on.spec.cjs')?.attachments).toEqual([
      { name: 'piwi-context-options', contentType: 'application/json', body: '{"locateOnlyVisible":true}' },
    ]);
    expect(locators).toEqual([
      "getByRole('button', { name: 'Save' })",
      "getByRole('listitem').nth(1)",
      "getByRole('listitem').visible()",
    ]);
  });

  it('sends the dashboard both tests with their locators stored that way', () => {
    const submitted = server!.requests
      .filter((req) => req.url.split('?')[0] === '/api/test-runs/submit')
      .flatMap((req) => (JSON.parse(req.body) as { testCases?: SubmittedCase[] }).testCases ?? []);
    const sent = (file: string) => {
      const found = submitted.find((tc) => tc.location?.includes(file));
      if (!found) throw new Error(`no submitted case for ${file}:\n${output}`);
      return (found.steps ?? []).filter((s) => s.params?.locator).map((s) => s.params!.locator);
    };
    const written = [
      "getByRole('button', { name: 'Save' })",
      "getByRole('listitem').nth(1)",
      "getByRole('listitem').visible()",
    ];
    expect(sent('only-visible.spec.cjs')).toEqual(written);
    expect(sent('all.spec.cjs')).toEqual(written);
  });
});

/** A test case of the submit body, as far as these tests read it. */
interface SubmittedCase {
  location?: string;
  steps?: Array<{ params?: { locator?: string } }> | null;
}
