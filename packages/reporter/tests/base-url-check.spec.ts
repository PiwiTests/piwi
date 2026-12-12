import { afterEach, describe, it, expect } from 'vitest';
import * as http from 'node:http';
import {
  baseUrlTargets,
  checkBaseUrl,
  checkBaseUrls,
  checkedInRun,
  cliProjectNames,
  exposeNetworkCovers,
  hasOwnWebServer,
  recordTopLevelCheck,
  remoteBrowserNote,
  reporterChecksDependencies,
  ruledOutProjects,
  selectedProjects,
  suiteProjects,
  topLevelProjects,
  type BaseUrlProbe,
  type ProbeOutcome,
} from '../src/internal/support/base-url-check.js';

const PW = ['node', '/app/node_modules/.bin/playwright', 'test'];

/** A local server answering every request with `status`, or one that is closed when `status` is null. */
async function serve(status: number | null): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(status ?? 200);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  if (status === null) await close();
  return { url: `http://127.0.0.1:${port}/`, close: status === null ? async () => {} : close };
}

/** A probe answering from a script, one outcome per call. */
function scripted(...outcomes: ProbeOutcome[]): BaseUrlProbe & { calls: number } {
  const probe = Object.assign(
    async () => {
      probe.calls++;
      return outcomes[Math.min(probe.calls, outcomes.length) - 1]!;
    },
    { calls: 0 },
  );
  return probe;
}

const target = {
  url: 'https://staging.example.test/',
  projects: ['chromium'],
  ignoreHTTPSErrors: false,
  remoteBrowser: false,
};
const fast = { delayMs: 0 };

describe('which projects the run selects', () => {
  it('reads --project in both forms, and none when it is absent', () => {
    expect(cliProjectNames([...PW])).toBeNull();
    expect(cliProjectNames([...PW, '--project=chromium'])).toEqual(['chromium']);
    expect(cliProjectNames([...PW, '--project', 'chromium', 'firefox', '--headed'])).toEqual(['chromium', 'firefox']);
  });

  it('matches names case-insensitively, with * as a wildcard, and adds their dependencies', () => {
    const projects = [
      { name: 'setup' },
      { name: 'Chromium', dependencies: ['setup'] },
      { name: 'mobile-safari' },
      { name: 'mobile-chrome' },
    ];
    const names = (argv: string[]) => selectedProjects(projects, argv).map((p) => p.name);
    expect(names([...PW, '--project', 'chromium'])).toEqual(['setup', 'Chromium']);
    expect(names([...PW, '--project', 'chromium', '--no-deps'])).toEqual(['Chromium']);
    expect(names([...PW, '--project=mobile-*'])).toEqual(['mobile-safari', 'mobile-chrome']);
    expect(names([...PW])).toHaveLength(4);
  });

  it("takes Playwright's filteredProjects over the command line, and adds their dependencies", () => {
    const setup = { name: 'setup' };
    const chromium = { name: 'chromium', dependencies: ['setup'] };
    const slow = { name: 'slow' };
    const projects = [setup, chromium, slow];
    const names = (argv: string[], filtered: object[]) => selectedProjects(projects, argv, filtered).map((p) => p.name);
    expect(names([...PW], [chromium])).toEqual(['setup', 'chromium']);
    expect(names([...PW, '--no-deps'], [chromium])).toEqual(['chromium']);
    expect(names([...PW, '--project=chromium'], [{ name: 'slow' }])).toEqual(['slow']);
    expect(names([...PW], [])).toEqual([]);
  });

  it('adds the teardown project of each project it lists, as Playwright runs it, unless --no-deps', () => {
    const setup = { name: 'setup', teardown: 'cleanup' };
    const cleanup = { name: 'cleanup' };
    const chromium = { name: 'chromium', dependencies: ['setup'] };
    const seed = { name: 'seed', teardown: 'unseed' };
    const unseed = { name: 'unseed' };
    const projects = [setup, cleanup, chromium, seed, unseed];
    const names = (argv: string[], filtered?: object[]) =>
      selectedProjects(projects, argv, filtered).map((p) => p.name);
    expect(names([...PW, '--project=chromium'])).toEqual(['setup', 'cleanup', 'chromium']);
    expect(names([...PW], [chromium])).toEqual(['setup', 'cleanup', 'chromium']);
    expect(names([...PW, '--project=seed'])).toEqual(['seed', 'unseed']);
    expect(names([...PW, '--project=chromium', '--no-deps'])).toEqual(['chromium']);
  });

  it('matches an unnamed project in filteredProjects by identity only', () => {
    const selected = {};
    const other = { default: false };
    expect(selectedProjects([selected, other], PW, [selected])).toEqual([selected]);
  });
});

describe('baseUrlTargets', () => {
  it('lists each base URL once, with the projects that use it and their request options', () => {
    const config = {
      projects: [
        { name: 'chromium', use: { baseURL: 'https://staging.example.test', ignoreHTTPSErrors: true } },
        { name: 'firefox', use: { baseURL: 'https://staging.example.test' } },
        { name: 'api', use: { baseURL: 'https://api.example.test', proxy: { server: 'http://proxy:3128' } } },
        { name: 'setup', use: {} },
        { name: 'files', use: { baseURL: 'file:///tmp/site' } },
      ],
    };
    expect(baseUrlTargets(config, PW)).toEqual([
      {
        url: 'https://staging.example.test',
        projects: ['chromium', 'firefox'],
        ignoreHTTPSErrors: true,
        proxy: undefined,
        remoteBrowser: false,
      },
      {
        url: 'https://api.example.test',
        projects: ['api'],
        ignoreHTTPSErrors: false,
        proxy: { server: 'http://proxy:3128' },
        remoteBrowser: false,
      },
    ]);
    expect(baseUrlTargets(config, [...PW, '--project=api']).map((t) => t.url)).toEqual(['https://api.example.test']);
  });

  it("reads the projects off Playwright's snapshot of the runner's command line", () => {
    const config = {
      projects: [
        { name: 'chromium', use: { baseURL: 'https://staging.example.test' } },
        { name: 'api', use: { baseURL: 'https://api.example.test' } },
      ],
      argv: [...PW, '--project=api'],
    };
    expect(baseUrlTargets(config).map((t) => t.url)).toEqual(['https://api.example.test']);
  });

  it('leaves out a project declared default: false that the run does not select', () => {
    const chromium = { name: 'chromium', use: { baseURL: 'https://staging.example.test' } };
    const slow = { name: 'slow', default: false, use: { baseURL: 'https://perf.example.test' } };
    const config = { projects: [chromium, slow], filteredProjects: [chromium] };
    expect(baseUrlTargets(config, PW).map((t) => t.url)).toEqual(['https://staging.example.test']);
  });

  it('checks the projects the suite holds, in the config’s order, whatever the command line selects', () => {
    const setup = { name: 'setup', teardown: 'cleanup', use: { baseURL: 'https://seed.example.test' } };
    const cleanup = { name: 'cleanup', default: false, use: { baseURL: 'http://admin:9000' } };
    const e2e = { name: 'e2e', dependencies: ['setup'], use: { baseURL: 'https://staging.example.test' } };
    const api = { name: 'api', use: { baseURL: 'https://api.example.test' } };
    const config = { projects: [setup, cleanup, e2e, api], filteredProjects: [setup, e2e, api] };
    type Project = { name: string; default?: boolean; teardown?: string; dependencies?: string[]; use: object };
    const project = (p: Project) => ({ project: () => p });
    // `npx playwright test tests/api/`: only api holds a test, so Playwright runs it alone.
    const apiOnly = suiteProjects({ suites: [project(api)] });
    expect(baseUrlTargets(config, PW, {}, apiOnly).map((t) => t.url)).toEqual(['https://api.example.test']);
    // A run of e2e holds its dependency and that dependency's teardown, prepended by Playwright.
    const e2eRun = suiteProjects({ suites: [project(cleanup), project(setup), project(e2e), project(e2e)] });
    expect(e2eRun).toEqual([cleanup, setup, e2e]);
    expect(baseUrlTargets(config, PW, {}, e2eRun).map((t) => t.projects[0])).toEqual(['setup', 'cleanup', 'e2e']);
  });

  it('checks the top-level projects the run selects, not their dependencies and teardown projects', () => {
    const setup = { name: 'setup', teardown: 'cleanup', use: { baseURL: 'https://seed.example.test' } };
    const cleanup = { name: 'cleanup', use: { baseURL: 'http://admin:9000' } };
    const e2e = { name: 'e2e', dependencies: ['setup'], use: { baseURL: 'https://staging.example.test' } };
    const api = { name: 'api', use: { baseURL: 'https://api.example.test' } };
    const config = { projects: [setup, cleanup, e2e, api] };
    expect(topLevelProjects(config.projects, PW)).toEqual([e2e, api]);
    expect(baseUrlTargets(config, PW).map((t) => t.url)).toEqual([
      'https://staging.example.test',
      'https://api.example.test',
    ]);
    // Named alone, a setup project is top-level; with --no-deps, Playwright runs every selected project alone.
    expect(topLevelProjects(config.projects, [...PW, '--project=setup'])).toEqual([setup]);
    expect(topLevelProjects(config.projects, [...PW, '--no-deps'])).toEqual([setup, cleanup, e2e, api]);
  });

  it('leaves every project to the projects the run runs while one has a web server of its own, started by then', () => {
    const local = {
      name: 'local',
      webServer: [{ command: 'npm run start', url: 'http://localhost:3000' }],
      use: { baseURL: 'http://localhost:3000' },
    };
    const production = { name: 'production', webServer: [], use: { baseURL: 'https://shop.example.test' } };
    const config = { projects: [local, production] };
    expect(hasOwnWebServer(local)).toBe(true);
    expect(hasOwnWebServer(production)).toBe(false);
    expect(hasOwnWebServer({ webServer: { command: 'npm run start' } })).toBe(true);
    expect(baseUrlTargets(config, PW)).toEqual([]);
    expect(baseUrlTargets(config, PW, {}, undefined, true)).toEqual([]);
    expect(baseUrlTargets(config, PW, {}, [local, production]).map((t) => t.url)).toEqual([
      'http://localhost:3000',
      'https://shop.example.test',
    ]);
    // A project it brings in starts the server another project's base URL names.
    const app = { name: 'app', webServer: [{ command: 'npm run start', url: 'http://localhost:3000' }] };
    const e2e = { name: 'e2e', dependencies: ['app'], use: { baseURL: 'http://localhost:3000' } };
    expect(baseUrlTargets({ projects: [app, e2e] }, PW)).toEqual([]);
    expect(baseUrlTargets({ projects: [app, e2e] }, [...PW, '--project=e2e'])).toEqual([]);
    expect(baseUrlTargets({ projects: [app, e2e] }, PW, {}, [app, e2e]).map((t) => t.url)).toEqual([
      'http://localhost:3000',
    ]);
    // A run that selects no project with a server of its own is checked in the global setup.
    expect(
      baseUrlTargets({ projects: [local, production] }, [...PW, '--project=production']).map((t) => t.url),
    ).toEqual(['https://shop.example.test']);
  });

  it('leaves out the projects the file filters leave with no test file, and what only they need', () => {
    const setup = { name: 'setup', teardown: 'cleanup', use: { baseURL: 'https://seed.example.test' } };
    const cleanup = { name: 'cleanup', use: { baseURL: 'http://admin:9000' } };
    const e2e = { name: 'e2e', dependencies: ['setup'], use: { baseURL: 'https://staging.example.test' } };
    const api = { name: 'api', use: { baseURL: 'https://api.example.test' } };
    const config = { projects: [setup, cleanup, e2e, api] };
    // `npx playwright test tests/api/`: no file of setup, cleanup nor e2e matches.
    const ruledOut = new Set([setup, cleanup, e2e]);
    expect(baseUrlTargets(config, PW, {}, undefined, false, ruledOut).map((t) => t.url)).toEqual([
      'https://api.example.test',
    ]);
    expect(baseUrlTargets(config, PW, {}, undefined, true, ruledOut).map((t) => t.url)).toEqual([
      'https://api.example.test',
    ]);
    // `npx playwright test tests/e2e/`: e2e runs with its dependency and that one's teardown, whose files match none.
    const e2eOnly = new Set([setup, cleanup, api]);
    expect(topLevelProjects(config.projects, PW, undefined, e2eOnly)).toEqual([e2e]);
    expect(selectedProjects(config.projects, PW, undefined, e2eOnly)).toEqual([setup, cleanup, e2e]);
    // A filter that matches the setup project's files alone runs it as a top-level project.
    expect(topLevelProjects(config.projects, PW, undefined, new Set([cleanup, e2e, api]))).toEqual([setup]);
  });

  it('asks the file filters of every project with a base URL to check', () => {
    const setup = { name: 'setup', teardown: 'cleanup', use: { baseURL: 'https://seed.example.test' } };
    const cleanup = { name: 'cleanup', use: { baseURL: 'http://admin:9000' } };
    const e2e = { name: 'e2e', dependencies: ['setup'], use: { baseURL: 'https://staging.example.test' } };
    const api = { name: 'api', use: { baseURL: 'https://api.example.test' } };
    const apiAgain = { name: 'api-firefox', use: { baseURL: 'https://api.example.test' } };
    const docs = { name: 'docs', use: {} };
    const projects = [setup, cleanup, e2e, api, apiAgain, docs];
    // `npx playwright test tests/api/`: the files of setup, cleanup and e2e match none.
    const reader = (empty: string[]) => {
      const asked: string[] = [];
      return {
        asked,
        gaveUp: false,
        leavesEmpty: (project: object) => {
          const { name } = project as { name: string };
          asked.push(name);
          return empty.includes(name);
        },
      };
    };
    const names = (set: Set<{ name?: string }>) => [...set].map((p) => p.name).sort();
    const top = reader(['setup', 'cleanup', 'e2e']);
    expect(names(ruledOutProjects(projects, PW, undefined, false, top))).toEqual(['cleanup', 'e2e', 'setup']);
    // e2e ruled out leaves its setup top-level, and that one its teardown; docs has no base URL.
    expect(top.asked).toEqual(['e2e', 'setup', 'cleanup', 'api', 'api-firefox']);
    const whole = reader(['setup', 'cleanup', 'e2e']);
    expect(names(ruledOutProjects(projects, PW, undefined, true, whole))).toEqual(['cleanup', 'e2e', 'setup']);
    expect(whole.asked).toEqual(['setup', 'cleanup', 'e2e', 'api', 'api-firefox']);
    // The setup and its teardown match none either, but the e2e project kept brings them in: they are checked.
    const kept = reader(['setup', 'cleanup']);
    const out = ruledOutProjects(projects, PW, undefined, true, kept);
    expect(kept.asked).toEqual(['setup', 'cleanup', 'e2e', 'api', 'api-firefox']);
    expect(baseUrlTargets({ projects }, PW, {}, undefined, true, out).map((t) => t.url)).toEqual([
      'https://seed.example.test',
      'http://admin:9000',
      'https://staging.example.test',
      'https://api.example.test',
    ]);
    // A project sharing a kept project's base URL, which the filters leave empty, is neither named nor noted.
    const grid = {
      ...apiAgain,
      use: { ...apiAgain.use, connectOptions: { wsEndpoint: 'ws://grid.example.test:3000/' } },
    };
    const shared = [api, grid];
    const gridOut = ruledOutProjects(shared, PW, undefined, false, reader(['api-firefox']));
    expect(baseUrlTargets({ projects: shared }, PW, {}, undefined, false, gridOut)).toMatchObject([
      { url: 'https://api.example.test', projects: ['api'], remoteBrowser: false },
    ]);
    // The project whose walk runs past its bounds is not ruled out.
    const gaveUp = { gaveUp: false, leavesEmpty: () => ((gaveUp.gaveUp = true), true) };
    expect([...ruledOutProjects(projects, PW, undefined, false, gaveUp)]).toEqual([]);
    // A walk past its bounds on a project whose base URL is checked keeps those ruled out before it.
    const down = { name: 'e2e', use: e2e.use };
    const early = [down, api];
    const earlyReader = {
      gaveUp: false,
      leavesEmpty(project: object) {
        const { name } = project as { name: string };
        if (name === 'api') this.gaveUp = true;
        return name === 'e2e';
      },
    };
    const earlyOut = ruledOutProjects(early, PW, undefined, false, earlyReader);
    expect([...earlyOut].map((project) => project.name)).toEqual(['e2e']);
    // A walk that runs past its bounds on a project sharing a kept project's base URL keeps those ruled out before it.
    const alone = { name: 'e2e', use: e2e.use };
    const late = [alone, api, apiAgain];
    const lateReader = {
      asked: [] as string[],
      gaveUp: false,
      leavesEmpty(project: object) {
        const { name } = project as { name: string };
        this.asked.push(name);
        if (name === 'api-firefox') this.gaveUp = true;
        return name === 'e2e';
      },
    };
    const lateOut = ruledOutProjects(late, PW, undefined, false, lateReader);
    expect(lateReader.asked).toEqual(['e2e', 'api', 'api-firefox']);
    expect(baseUrlTargets({ projects: late }, PW, {}, undefined, false, lateOut).map((t) => t.url)).toEqual([
      'https://api.example.test',
    ]);
  });

  it('flags a base URL a remote browser reaches from its own network', () => {
    const grid = { wsEndpoint: 'ws://grid.example.test:3000/' };
    const config = {
      projects: [
        {
          name: 'local',
          use: { baseURL: 'http://localhost:3000', connectOptions: { ...grid, exposeNetwork: '<loopback>' } },
        },
        { name: 'staging', use: { baseURL: 'https://staging.example.test', connectOptions: grid } },
        { name: 'firefox', use: { baseURL: 'https://staging.example.test' } },
        { name: 'api', use: { baseURL: 'https://api.example.test' } },
      ],
    };
    const remote = (env: NodeJS.ProcessEnv) =>
      Object.fromEntries(baseUrlTargets(config, PW, env).map((t) => [t.url, t.remoteBrowser]));
    expect(remote({})).toEqual({
      'http://localhost:3000': false,
      'https://staging.example.test': true,
      'https://api.example.test': false,
    });
    expect(remote({ PW_TEST_CONNECT_WS_ENDPOINT: 'ws://other.example.test/' })).toEqual({
      'http://localhost:3000': false,
      'https://staging.example.test': true,
      'https://api.example.test': true,
    });
    expect(
      remote({
        PW_TEST_CONNECT_WS_ENDPOINT: 'ws://other.example.test/',
        PW_TEST_CONNECT_EXPOSE_NETWORK: '*.example.test',
      }),
    ).toEqual({
      'http://localhost:3000': false,
      'https://staging.example.test': true,
      'https://api.example.test': false,
    });
  });
});

describe('exposeNetworkCovers', () => {
  const covers = (rule: string | undefined, ...urls: string[]) => urls.map((url) => exposeNetworkCovers(rule, url));

  it('covers nothing without a rule', () => {
    expect(covers(undefined, 'http://localhost/')).toEqual([false]);
    expect(covers('', 'http://localhost/')).toEqual([false]);
  });

  it('covers every host with *, and every host on one port with *:port', () => {
    expect(covers('*', 'https://app.example.test/', 'http://10.0.0.5:8080/')).toEqual([true, true]);
    expect(covers('*:443', 'https://app.example.test/', 'http://app.example.test/')).toEqual([true, false]);
  });

  it('covers the loopback names and addresses with <loopback>', () => {
    expect(
      covers(
        '<loopback>',
        'http://localhost:3000/',
        'http://app.localhost/',
        'http://127.0.0.1:8080/',
        'http://[::1]:3000/',
        'http://127.0.0.2/',
        'http://app.example.test/',
      ),
    ).toEqual([true, true, true, true, false, false]);
    expect(covers('<loopback>:3000', 'http://localhost:3000/', 'http://localhost:3001/')).toEqual([true, false]);
  });

  it('matches host names with wildcards, never an IP address', () => {
    expect(covers('*.example.test', 'https://app.example.test/', 'https://example.test/')).toEqual([true, false]);
    expect(covers('.example.test', 'https://app.example.test/')).toEqual([true]);
    expect(covers('app.example.test', 'https://app.example.test/', 'https://api.example.test/')).toEqual([true, false]);
    expect(covers('127.0.0.*', 'http://127.0.0.1/')).toEqual([false]);
  });

  it('matches an IP address exactly', () => {
    expect(covers('10.0.0.5', 'http://10.0.0.5:8080/', 'http://10.0.0.6/')).toEqual([true, false]);
    expect(covers('10.0.0.5:8080', 'http://10.0.0.5:8080/', 'http://10.0.0.5:9090/')).toEqual([true, false]);
  });

  it("compares a rule's port with the URL's, 80 or 443 when it names none", () => {
    expect(covers('app.example.test:80', 'http://app.example.test/', 'https://app.example.test/')).toEqual([
      true,
      false,
    ]);
    expect(covers('app.example.test:443', 'https://app.example.test/')).toEqual([true]);
  });

  it('covers nothing with a token Playwright cannot read', () => {
    expect(covers('<loopback>\n', 'http://localhost/')).toEqual([false]);
  });

  it('covers a host that any entry of a comma-separated list covers', () => {
    expect(covers('<loopback>,*.example.test:443', 'http://localhost/', 'https://app.example.test/')).toEqual([
      true,
      true,
    ]);
    expect(covers('<loopback>,*.example.test:443', 'http://app.example.test/')).toEqual([false]);
  });
});

describe('checkBaseUrl', () => {
  it('any answer counts, a redirect or a 404 included', async () => {
    for (const status of [200, 302, 401, 404, 500]) {
      expect(await checkBaseUrl(target, { ...fast, probe: scripted({ status }) })).toBeNull();
    }
  });

  it("a gateway's 502, 503 or 504 does not, after every attempt", async () => {
    const probe = scripted({ status: 503 });
    expect(await checkBaseUrl(target, { ...fast, probe })).toBe('503 service unavailable (3 attempts)');
    expect(probe.calls).toBe(3);
  });

  it('an app that comes back on a later attempt answered', async () => {
    const probe = scripted({ error: 'connect ECONNREFUSED 10.0.0.5:443' }, { status: 200 });
    expect(await checkBaseUrl(target, { ...fast, probe })).toBeNull();
    expect(probe.calls).toBe(2);
  });

  it('through Playwright: a live server answers, a gateway error and a closed port do not', async () => {
    const live = await serve(404);
    const gateway = await serve(502);
    const closed = await serve(null);
    try {
      const options = { attempts: 1, timeoutMs: 5000, delayMs: 0 };
      expect(await checkBaseUrl({ ...target, url: live.url }, options)).toBeNull();
      expect(await checkBaseUrl({ ...target, url: gateway.url }, options)).toBe('502 bad gateway (1 attempt)');
      expect(await checkBaseUrl({ ...target, url: closed.url }, options)).toMatch(/ECONNREFUSED/);
    } finally {
      await live.close();
      await gateway.close();
    }
  });
});

describe('checkBaseUrls', () => {
  const config = {
    projects: [
      { name: 'chromium', use: { baseURL: 'https://staging.example.test' } },
      { name: 'api', use: { baseURL: 'https://api.example.test' } },
    ],
  };

  it('resolves with what it checked when every base URL answers', async () => {
    const checked = await checkBaseUrls(config, { ...fast, argv: PW, probe: scripted({ status: 200 }) });
    expect(checked.map((t) => t.url)).toEqual(['https://staging.example.test', 'https://api.example.test']);
  });

  it('throws a message naming each base URL that did not answer and how to run anyway', async () => {
    const probe: BaseUrlProbe = async (t) =>
      t.url.includes('api') ? { status: 200 } : { error: 'getaddrinfo ENOTFOUND staging.example.test' };
    const error = await checkBaseUrls(config, { ...fast, argv: PW, attempts: 1, probe }).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      [
        '[Piwi Dashboard] The app under test did not answer, so no test ran:',
        '  https://staging.example.test (chromium): getaddrinfo ENOTFOUND staging.example.test (1 attempt)',
        'Bring the environment back and run again, or set checkBaseUrl: false (PIWI_CHECK_BASE_URL=false) to run the tests anyway.',
      ].join('\n'),
    );
    expect((error as Error).stack).toBe((error as Error).message);
  });

  it('says when a remote browser reaches a base URL from its own network', async () => {
    const remote = {
      projects: [
        {
          name: 'grid',
          use: { baseURL: 'https://staging.example.test', connectOptions: { wsEndpoint: 'ws://grid/' } },
        },
      ],
    };
    const probe = scripted({ error: 'getaddrinfo ENOTFOUND staging.example.test' });
    const error = await checkBaseUrls(remote, { ...fast, argv: PW, env: {}, attempts: 1, probe }).catch(
      (e: Error) => e,
    );
    expect((error as Error).message.split('\n').slice(1, 3)).toEqual([
      '  https://staging.example.test (grid): getaddrinfo ENOTFOUND staging.example.test (1 attempt)',
      "    The check ran from this machine's network, but a project's remote browser reaches staging.example.test from its own, since its exposeNetwork rule does not cover that address.",
    ]);
    expect(remoteBrowserNote(target)).toBeNull();
  });

  it('checks only the projects it is given', async () => {
    const probe: BaseUrlProbe = async (t) => (t.url.includes('api') ? { status: 200 } : { error: 'down' });
    const api = config.projects[1]!;
    const checked = await checkBaseUrls(config, { ...fast, argv: PW, attempts: 1, probe, projects: [api] });
    expect(checked.map((t) => t.url)).toEqual(['https://api.example.test']);
  });

  it('has nothing to check without a base URL', async () => {
    const probe = scripted({ error: 'unreachable' });
    expect(await checkBaseUrls({ projects: [{ name: 'unit', use: {} }] }, { argv: PW, probe })).toEqual([]);
    expect(probe.calls).toBe(0);
  });
});

describe('the check of the dependency and teardown projects', () => {
  afterEach(() => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('piwi.baseUrlCheck.pending')];
  });

  it('shares what a run checked between its Piwi entries, and gives a later run none of it', () => {
    recordTopLevelCheck(['https://api.example.test']);
    const suite = {};
    const checked = checkedInRun(suite);
    expect([...checked]).toEqual(['https://api.example.test']);
    checked.add('https://seed.example.test');
    // A second Piwi reporter entry of the run sees what the first checked.
    expect(checkedInRun(suite)).toBe(checked);
    // A later run of a long-lived runner starts from none: the first run took the global setup's record.
    expect([...checkedInRun({})]).toEqual([]);
  });

  it('is the reporter’s when a Piwi entry turns the check on, Playwright calls preprocess and builds the reporters', () => {
    const config = { version: '1.62.0' };
    expect(reporterChecksDependencies(config, [{ checkBaseUrl: true }], PW, {})).toBe(true);
    expect(reporterChecksDependencies(config, [{}, { checkBaseUrl: true }], PW, {})).toBe(true);
    expect(reporterChecksDependencies(config, [{}], PW, { PIWI_CHECK_BASE_URL: 'true' })).toBe(true);
    // Every entry off, none, a Playwright that never calls preprocess, and the test MCP server, which builds none.
    expect(reporterChecksDependencies(config, [{ checkBaseUrl: false }], PW, { PIWI_CHECK_BASE_URL: 'true' })).toBe(
      false,
    );
    expect(reporterChecksDependencies(config, [], PW, {})).toBe(false);
    expect(reporterChecksDependencies({ version: '1.61.1' }, [{ checkBaseUrl: true }], PW, {})).toBe(false);
    const mcp = ['node', '/app/node_modules/.bin/playwright', 'run-test-mcp-server'];
    expect(reporterChecksDependencies(config, [{ checkBaseUrl: true }], mcp, {})).toBe(false);
  });

  it('checks the whole selection, dependencies and teardown projects included, when asked', async () => {
    const probe = scripted({ status: 200 });
    const projects = [
      { name: 'setup', teardown: 'cleanup', use: { baseURL: 'https://seed.example.test' } },
      { name: 'cleanup', use: { baseURL: 'http://admin:9000' } },
      { name: 'e2e', dependencies: ['setup'], use: { baseURL: 'https://staging.example.test' } },
    ];
    const top = await checkBaseUrls({ projects }, { argv: PW, probe });
    expect(top.map((t) => t.url)).toEqual(['https://staging.example.test']);
    const whole = await checkBaseUrls({ projects }, { argv: PW, probe, whole: true });
    expect(whole.map((t) => t.url)).toEqual([
      'https://seed.example.test',
      'http://admin:9000',
      'https://staging.example.test',
    ]);
  });

  it('skips the base URLs the run checked', async () => {
    const probe = scripted({ status: 200 });
    const projects = [
      { name: 'setup', use: { baseURL: 'https://seed.example.test' } },
      { name: 'e2e', dependencies: ['setup'], use: { baseURL: 'https://staging.example.test' } },
    ];
    const checked = await checkBaseUrls(
      { projects },
      { argv: PW, probe, projects, skip: ['https://staging.example.test'] },
    );
    expect(checked.map((t) => t.url)).toEqual(['https://seed.example.test']);
  });
});
