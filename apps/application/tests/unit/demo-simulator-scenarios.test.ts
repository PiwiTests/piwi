import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEMO_PROJECTS,
  DEMO_TEAMS,
  INCIDENT_HOST,
  SCM_REPOS,
  incidentNavigationError,
  incidentUrl,
} from '#shared/demo/failure-stories.mjs';
import { EXPIRED_CARD_TEST, projectOrigin, testModelSteps, testModelUsualMs } from '#shared/demo/demo-test-models.mjs';
import { DEMO_JOB_LATEST_BUILDS, jenkinsJobUrl } from '#shared/demo/demo-ci.mjs';
import { DEMO_PIWI_VERSION, DEMO_PLAYWRIGHT_VERSION } from '#shared/demo/demo-versions.mjs';
import { streamSimulation, type StreamedRun } from './demo-simulator-harness';

/**
 * The simulator's menu and what its scenarios stream: every scenario is listed under one of the menu's groups, and the
 * scenarios that stand for a feature send what that feature reads (a failure budget, an unreachable staging host, the
 * shards' progress, each live step's target).
 */

let simulator: typeof import('~~/app/demo/simulator');

// The simulator's module graph is large: loaded before the tests, its import
// never counts against the first test's timeout when the whole suite runs.
beforeAll(async () => {
  simulator = await import('~~/app/demo/simulator');
}, 60_000);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

interface Complete {
  title: string;
  location: string;
  status: string;
  error: string | null;
  didNotRunReason?: string;
  steps?: unknown[];
  networkRequests?: Array<{ url: string; status: number; resourceType: string; failure?: string }>;
}

/** Each test's last `complete` event in each Playwright project: the result that decides it. */
function finalResults(run: StreamedRun): Complete[] {
  const last = new Map<string, Complete>();
  for (const e of run.events) {
    if (e.type !== 'complete') continue;
    const project = (e.browser as { projectName?: string } | null)?.projectName ?? '';
    last.set(`${project}\u0000${e.title as string}`, e as unknown as Complete);
  }
  return [...last.values()];
}

describe("the simulator's menu", () => {
  test('lists every scenario under one of its groups, and every group holds one at least', () => {
    const { DEMO_SCENARIOS, DEMO_SCENARIO_GROUPS } = simulator;
    const groups = DEMO_SCENARIO_GROUPS.map((g) => g.id) as string[];
    for (const scenario of DEMO_SCENARIOS) expect(groups, scenario.id).toContain(scenario.group);
    for (const group of groups)
      expect(
        DEMO_SCENARIOS.some((s) => s.group === group),
        group,
      ).toBe(true);
  });

  test('tells scenarios apart by id, label and icon', () => {
    const { DEMO_SCENARIOS } = simulator;
    for (const key of ['id', 'label', 'icon'] as const) {
      const values = DEMO_SCENARIOS.map((s) => s[key]);
      expect(new Set(values).size, key).toBe(values.length);
    }
  });

  test("links a run's Resources tab only from a scenario that sends resources", async () => {
    for (const scenario of simulator.DEMO_SCENARIOS) {
      const to = scenario.result?.link ? await scenario.result.link.to(1) : '';
      if (to.includes('tab=resources')) expect(scenario.resources, scenario.id).toBeDefined();
    }
  });
});

describe('every scenario', () => {
  test("names each test's browser, so it compares with the seeded history kept per browser", () => {
    for (const scenario of simulator.DEMO_SCENARIOS) {
      for (const test of scenario.tests(scenario.environment)) {
        expect(test.browser?.projectName, `${scenario.id}: ${test.title}`).toEqual(expect.any(String));
      }
    }
  });
});

describe('the seed’s model', () => {
  test('every scenario builds a commit of the checkout history, by its author, in the next build of its job', () => {
    const repo = SCM_REPOS[1]!;
    for (const scenario of simulator.DEMO_SCENARIOS) {
      const { scm, ci } = scenario.metadata() as {
        scm: { commit: string; branch: string; author: string; commitMessage: string; remoteUrl: string };
        ci?: { buildNumber: string; jobName: string; buildUrl: string };
      };
      const commit = [repo.simulatedHead!, ...repo.commits].find((c) => c.sha === scm.commit);
      expect(commit, scenario.id).toBeDefined();
      expect(scm, scenario.id).toEqual({
        commit: commit!.sha,
        branch: commit!.branch,
        author: commit!.author,
        commitMessage: commit!.message,
        remoteUrl: repo.repositoryUrl,
      });
      expect(DEMO_TEAMS[1]!.members, scenario.id).toContain(scm.author);
      if (!ci) continue;
      expect(Number(ci.buildNumber), scenario.id).toBeGreaterThan(DEMO_JOB_LATEST_BUILDS[ci.jobName]!);
      expect(ci.buildUrl, scenario.id).toBe(`${jenkinsJobUrl(ci.jobName)}${ci.buildNumber}/`);
    }
  });

  test('a run that names no commit builds the one after the seeded history', () => {
    const repo = SCM_REPOS[1]!;
    const head = repo.simulatedHead!;
    expect(head.branch).toBe(repo.defaultBranch);
    expect(Date.parse(head.date)).toBeGreaterThan(Date.parse(repo.commits[0]!.date));
    expect(repo.commits.map((c) => c.sha)).not.toContain(head.sha);
    const passing = simulator.DEMO_SCENARIOS.find((s) => s.id === 'passing')!.metadata() as { scm: { commit: string } };
    expect(passing.scm.commit).toBe(head.sha);
  });

  test('a simulated run reports the seed’s Playwright and reporter versions', async () => {
    let setup: Record<string, unknown> | undefined;
    await streamSimulation(simulator, 'passing', {
      onRequest: (url, body) => {
        if (url.endsWith('/setup')) setup = body;
      },
    });
    expect(setup).toMatchObject({ playwrightVersion: DEMO_PLAYWRIGHT_VERSION, reporterVersion: DEMO_PIWI_VERSION });
  });

  test('each test runs its model’s steps, for about its usual time', async () => {
    const run = await streamSimulation(simulator, 'passing');
    const results = finalResults(run);
    // Every test, in each of the project's Playwright projects.
    const project = DEMO_PROJECTS.find((p) => p.id === 1)!;
    expect(results).toHaveLength(project.cases.length * project.browsers.length);
    for (const result of results) {
      if (result.status === 'skipped') continue;
      const usual = testModelUsualMs(1, result.title);
      const { duration } = result as unknown as { duration: number };
      expect(duration, result.title).toBeGreaterThanOrEqual(usual / 2);
      expect(duration, result.title).toBeLessThanOrEqual(usual * 2);
      const model = testModelSteps(1, result.title, '')!;
      expect(
        (result.steps as Array<{ title: string; location: string }>).map((s) => `${s.title} ${s.location}`),
        result.title,
      ).toEqual(model.map((s) => `${s.title} ${s.location}`));
    }
  });
});

describe('a skipped test', () => {
  const skips = (run: StreamedRun) =>
    finalResults(run)
      .filter((r) => r.status === 'skipped')
      .map((r) => [r.title, (r as unknown as { testAnnotations: unknown }).testAnnotations]);

  test('skips as in the newest seeded runs, without a worker, and counts in the run’s skipped tests', async () => {
    // Staging has the card network sandbox in the newest runs: only the CVV test, switched off, is skipped, in each
    // of the run's three projects.
    const run = await streamSimulation(simulator, 'passing');
    expect(skips(run)).toEqual(Array(3).fill(['should show error for invalid CVV', [{ type: 'fixme' }]]));
    const skipped = finalResults(run).find((r) => r.status === 'skipped') as unknown as Record<string, unknown>;
    expect(skipped).toMatchObject({ duration: 0, steps: [], workerIndex: null, parallelIndex: null });
    expect(run.events.some((e) => e.type === 'begin' && e.title === skipped.title)).toBe(false);
    expect(run.finish).toMatchObject({ skippedTests: 3 });
    const results = finalResults(run);
    expect(Number(run.finish?.passedTests)).toBe(results.filter((r) => r.status === 'passed').length);
  });

  test('includes the expired-card test where its environment has no card sandbox', async () => {
    const run = await streamSimulation(simulator, 'breakpoint');
    expect(skips(run)).toContainEqual([
      EXPIRED_CARD_TEST,
      [{ type: 'skip', description: 'Needs the card network sandbox (CARD_SANDBOX_URL)' }],
    ]);
  });
});

describe('a simulated run of staging', () => {
  /** The requests a scenario makes, with staging's deploys answering the markers' list. */
  async function deploysOf(id: string, deploys: Array<{ commit: string }>) {
    const requests: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    const items = deploys.map((d) => ({ category: 'deploy', environment: 'staging', commit: d.commit }));
    await streamSimulation(simulator, id, {
      onRequest: (url, body, method) => requests.push({ url, method, body }),
      answer: (url, method) => (url.endsWith('/markers') && method === 'GET' ? { items } : undefined),
    });
    const posted = requests.filter((r) => r.url.endsWith('/markers') && r.method === 'POST');
    const setup = requests.findIndex((r) => r.url.endsWith('/setup'));
    return { requests, posted, setup };
  }

  test('posts the deploy of the commit it builds when staging runs another, before the run starts', async () => {
    const head = SCM_REPOS[1]!.simulatedHead!.sha;
    const { requests, posted, setup } = await deploysOf('passing', [{ commit: 'aaaaaaa' }, { commit: 'bbbbbbb' }]);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toMatchObject({
      label: 'Staging deploy 3',
      category: 'deploy',
      environment: 'staging',
      commit: head,
    });
    expect(requests.indexOf(posted[0]!)).toBeLessThan(setup);
  });

  test('posts none when staging already runs that commit, and a run of another environment none', async () => {
    const head = SCM_REPOS[1]!.simulatedHead!.sha;
    expect((await deploysOf('passing', [{ commit: head }])).posted).toEqual([]);
    const integration = simulator.DEMO_SCENARIOS.find((s) => s.environment === 'integration')!;
    const { requests } = await deploysOf(integration.id, []);
    expect(requests.some((r) => r.url.endsWith('/markers'))).toBe(false);
  });
});

describe('every scenario’s tests', () => {
  test('run against the host of its environment', () => {
    for (const scenario of simulator.DEMO_SCENARIOS) {
      if (scenario.id === 'staging-down') continue;
      const origin = simulator.scenarioOrigin(scenario);
      expect(origin, scenario.id).toBe(projectOrigin(1, scenario.environment));
      for (const test of scenario.tests(scenario.environment)) {
        const urls = (test.networkRequests as Array<{ url: string }>).map((r) => new URL(r.url).origin);
        expect(new Set(urls), `${scenario.id}: ${test.title}`).toEqual(new Set([origin]));
        const pageState = test.pageState as { url: string } | null | undefined;
        if (pageState) expect(new URL(pageState.url).origin, `${scenario.id}: ${test.title}`).toBe(origin);
      }
    }
  });
});

describe('a failing test', () => {
  test('reports the pages and locator calls up to its failure, and none after', async () => {
    const run = await streamSimulation(simulator, 'failures');
    const failed = run.events.filter((e) => e.type === 'complete' && e.status === 'failed') as Array<
      Record<string, unknown>
    >;
    expect(failed.length).toBeGreaterThan(0);
    for (const result of failed) {
      const steps = result.steps as Array<{ location: string; failed?: boolean }>;
      const reached = new Set(steps.map((step) => step.location));
      const pages = (result.locatorPages ?? []) as Array<{ location: string; page: string }>;
      for (const entry of pages) expect(reached, `${result.title}: ${entry.location}`).toContain(entry.location);
      const lastPage = pages.at(-1)?.page;
      const pageState = result.pageState as { url: string } | null;
      if (lastPage && pageState) expect(new URL(pageState.url).pathname, result.title as string).toBe(lastPage);
    }
  });

  test('fails a flaky attempt after the steps before its error and the timeout it waited', () => {
    const scenario = simulator.DEMO_SCENARIOS.find((s) => s.id === 'flaky')!;
    const flaky = scenario.tests(scenario.environment);
    for (const test of flaky.filter((t) => t.attempts.length > 1)) {
      const [failed] = test.attempts;
      const timeoutMs = Number(/Timeout:\s+(\d+)ms/.exec(failed!.error!)![1]);
      expect(failed!.duration, test.title).toBeGreaterThan(timeoutMs);
    }
  });
});

describe('a simulated run against the seeded runs', () => {
  let seededMedianMs = 0;
  let expiredCardPasses = 0;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'piwi-demo-sim-seed-'));
    try {
      execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        stdio: 'ignore',
        env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: dir },
      });
      const { createClient } = await import('@libsql/client');
      const client = createClient({ url: ':memory:' });
      await client.executeMultiple(readFileSync(join(dir, 'seed.sql'), 'utf8'));
      const { rows } = await client.execute(
        "select duration from test_runs where project_id = 1 and status = 'passed' and origin = 'ci' order by duration",
      );
      seededMedianMs = Number(rows[Math.floor(rows.length / 2)]!.duration);
      const envDrift = simulator.DEMO_SCENARIOS.find((s) => s.id === 'env-drift')!;
      const passes = await client.execute({
        sql: `select count(*) as n from test_runs_cases trc
              join test_cases tc on tc.id = trc.test_case_id
              join test_runs r on r.id = trc.test_run_id
              where tc.project_id = 1 and tc.title = ? and trc.status = 'passed'
                and r.environment = ? and trc.browser_name = 'Chromium'`,
        args: [EXPIRED_CARD_TEST, envDrift.environment],
      });
      expiredCardPasses = Number(passes.rows[0]!.n);
      client.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('the env-drift failure has seeded Chromium passes of its test in its environment to compare with', () => {
    expect(expiredCardPasses).toBeGreaterThan(0);
  });

  test('lasts between half and twice the median of the project’s seeded passing runs', async () => {
    const run = await streamSimulation(simulator, 'passing');
    const duration = Number(run.finish?.duration);
    expect(seededMedianMs).toBeGreaterThan(0);
    expect(duration).toBeGreaterThanOrEqual(seededMedianMs / 2);
    expect(duration).toBeLessThanOrEqual(seededMedianMs * 2);
  });
});

describe('every simulated run', () => {
  test("lists the Playwright projects its tests ran, and only those, as the run's config", async () => {
    for (const scenario of simulator.DEMO_SCENARIOS) {
      const run = await streamSimulation(simulator, scenario.id);
      const ran = new Set(
        run.events
          .filter((e) => e.type === 'complete')
          .map((e) => (e.browser as { projectName?: string } | null)?.projectName),
      );
      const metadata = run.finish!.metadata as { htmlReport: { projects: Array<{ name: string }> } };
      expect(metadata.htmlReport.projects.map((p) => p.name).sort(), scenario.id).toEqual([...ran].sort());
    }
  });

  test("lists each project with its tests' browser and viewport, as the reporter records the config's", async () => {
    for (const scenario of simulator.DEMO_SCENARIOS) {
      const run = await streamSimulation(simulator, scenario.id);
      const metadata = run.finish!.metadata as {
        htmlReport: { projects: Array<{ name: string; use: { browserName?: string; viewport?: unknown } }> };
      };
      for (const project of metadata.htmlReport.projects) {
        const browser = run.events.find(
          (e) => e.type === 'complete' && (e.browser as { projectName?: string } | null)?.projectName === project.name,
        )!.browser as { browserName: string; viewport: unknown };
        expect(project.use, `${scenario.id}: ${project.name}`).toMatchObject({
          browserName: browser.browserName,
          viewport: browser.viewport,
        });
      }
    }
  });
});

describe('every attempt', () => {
  test('carries a fixme annotation only when skipped, as Playwright adds it only to a test it skips', () => {
    for (const scenario of simulator.DEMO_SCENARIOS) {
      for (const test of scenario.tests(scenario.environment)) {
        for (const attempt of test.attempts) {
          if ((attempt.status as string) === 'skipped') continue;
          const types = (attempt.testAnnotations ?? []).map((a) => a.type);
          expect(types, `${scenario.id}: ${test.title}`).not.toContain('fixme');
        }
      }
    }
  });
});

describe("the 'staging-down' scenario", () => {
  test("fails every test on its first navigation to the staging host, as the seeded incident run's tests fail", async () => {
    const run = await streamSimulation(simulator, 'staging-down');
    const results = finalResults(run);
    const checkout = DEMO_PROJECTS.find((p) => p.id === 1)!;

    expect(results).toHaveLength(checkout.cases.length);
    for (const r of results) {
      const test = checkout.cases.find((c) => c.title === r.title)!;
      expect(r.status, r.title).toBe('failed');
      expect(r.error, r.title).toBe(incidentNavigationError(test));
      expect(r.steps, r.title).toEqual([]);
      expect(r.networkRequests, r.title).toEqual([
        expect.objectContaining({
          url: incidentUrl(test),
          status: 0,
          resourceType: 'document',
          failure: 'net::ERR_CONNECTION_REFUSED',
        }),
      ]);
    }
  });

  test("names the staging host as the run's baseURL, which the incident rule reads", async () => {
    const run = await streamSimulation(simulator, 'staging-down');
    const metadata = run.finish!.metadata as { htmlReport: { projects: Array<{ use?: { baseURL?: string } }> } };
    expect(metadata.htmlReport.projects.map((p) => p.use?.baseURL)).toEqual([`https://${INCIDENT_HOST}`]);
  });
});

describe("the 'env-drift' scenario", () => {
  test("fails in the seeded runs' Chromium profile but for its dark color scheme", async () => {
    const run = await streamSimulation(simulator, 'env-drift');
    const failed = run.events.find((e) => e.type === 'complete' && e.status === 'failed')!;
    const chromium = DEMO_PROJECTS.find((p) => p.id === 1)!.browsers.find((b) => b.projectName === 'Chromium')!;

    expect(failed.browser).toEqual({ ...chromium, colorScheme: 'dark' });
  });

  test('reports a newer Playwright than every other scenario', async () => {
    const version = (v: unknown) => String(v).split('.').map(Number) as [number, number, number];
    const newer = (a: unknown, b: unknown) => {
      const [x, y] = [version(a), version(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    };
    const drift = await streamSimulation(simulator, 'env-drift');
    const passing = await streamSimulation(simulator, 'passing');

    expect(newer(drift.finish!.playwrightVersion, passing.finish!.playwrightVersion)).toBeGreaterThan(0);
    for (const scenario of simulator.DEMO_SCENARIOS.filter((s) => s.id !== 'env-drift' && s.playwrightVersion)) {
      expect(newer(drift.finish!.playwrightVersion, scenario.playwrightVersion), scenario.id).toBeGreaterThan(0);
    }
  });
});

describe('a sharded simulation', () => {
  test("reports the run's progress over every shard's tests", async () => {
    const progress: Array<[number, number]> = [];
    await streamSimulation(simulator, 'sharded', {
      hooks: { onProgress: (completed, _failed, total) => progress.push([completed, total]) },
    });
    const sharded = simulator.DEMO_SCENARIOS.find((s) => s.id === 'sharded')!;
    const total = sharded.tests(sharded.environment).length;

    expect(progress.every(([, t]) => t === total)).toBe(true);
    expect(progress.map(([c]) => c)).toEqual([...progress.map(([c]) => c)].sort((a, b) => a - b));
    expect(progress.at(-1)).toEqual([total, total]);
  });

  test('reports one build number for every shard of the run', async () => {
    const builds: string[] = [];
    await streamSimulation(simulator, 'sharded', {
      onRequest: (url, body) => {
        const ci = (body?.metadata as { ci?: { buildNumber: string } } | undefined)?.ci;
        if (url.endsWith('/begin') && ci) builds.push(ci.buildNumber);
      },
    });
    expect(builds.length).toBeGreaterThan(1);
    expect(new Set(builds).size).toBe(1);
  });

  test("lists the run's projects from every shard, though each shard runs one browser", async () => {
    const begun = new Map<number, string[]>();
    const run = await streamSimulation(simulator, 'sharded-cross-browser', {
      onRequest: (url, body) => {
        if (!url.endsWith('/begin')) return;
        const metadata = body!.metadata as { htmlReport: { projects: Array<{ name: string }> } };
        begun.set(body!.shardIndex as number, metadata.htmlReport.projects.map((p) => p.name).sort());
      },
    });
    const ranByShard = new Map<number, Set<string>>();
    for (const e of run.events.filter((e) => e.type === 'complete')) {
      const shard = e.shardIndex as number;
      if (!ranByShard.has(shard)) ranByShard.set(shard, new Set());
      ranByShard.get(shard)!.add((e.browser as { projectName: string }).projectName);
    }

    const shards = [...ranByShard.entries()].sort(([a], [b]) => a - b);
    expect(shards.map(([, names]) => [...names])).toEqual([['Chromium'], ['Firefox']]);
    expect([...begun.keys()].sort()).toEqual([1, 2]);
    for (const names of begun.values()) expect(names).toEqual(['Chromium', 'Firefox']);
  });
});

describe('live steps', () => {
  test('carry the target of the step, as the reporter streams it', async () => {
    const run = await streamSimulation(simulator, 'passing');
    const steps = run.events.filter((e) => e.type === 'step-begin' || e.type === 'step-end');

    expect(steps.length).toBeGreaterThan(0);
    expect(steps.filter((e) => typeof e.subtitle === 'string' && e.subtitle).length).toBe(steps.length);
  });
});
