import * as path from 'node:path';
import { errorMessage } from '../internal/support/errors.js';
import type { PiwiDashboardOptions } from './options.js';
import { resolveOptions, usedDesktopToken } from '../internal/config/env.js';
import { HttpClient } from '../internal/transport/http-client.js';
import { Logger } from '../internal/support/logger.js';
import { computeInstanceId } from '../internal/support/instance-id.js';
import { detectCi, resolveRunLabel } from '../internal/support/ci.js';
import { resolveShardInfo } from '../internal/support/shard-info.js';
import { resolveRunOrigin, resolveScmBranch } from '../internal/collect/metadata-collector.js';
import { RUN_ORIGIN_METADATA_KEY } from '@piwitests/core/wire';
import { isLiveViewKey } from '@piwitests/core/live-view';
import { markSetupReadOnly, writeSetupFailure, writeSetupInfo } from '../internal/support/setup-file.js';
import { answeredRunUrl } from '../internal/support/run-url.js';
import { ariaSampleIdentity, clearAriaSampleFile, writeAriaSampleFile } from '../internal/support/aria-sampling.js';
import { isUiMode, isListMode, isTestMcpServer, runnerArgv } from '../internal/support/run-mode.js';
import {
  checkBaseUrlOn,
  checkBaseUrls,
  recordTopLevelCheck,
  reporterChecksDependencies,
  sayAnswered,
} from '../internal/support/base-url-check.js';
import { globalModules, runsOtherGlobalSetups } from '../internal/support/file-filter-projects.js';
import { readCommittedManifest, fetchInstrumentationManifest } from '../internal/manifest/collect.js';
import { configDirFromConfig } from '../internal/support/test-paths.js';
import { lookupProjectId, uploadManifest } from '../internal/manifest/run-manifests.js';
import { baseUrlsFromConfig } from '../internal/collect/server-coverage.js';
import { isPiwiReporterModule } from '../internal/support/reporter-entry.js';
import { getReporterVersion } from '../internal/support/reporter-version.js';
import { relayRunLog } from '../internal/support/run-log.js';
import { announceLiveRun } from '../internal/support/ci-output.js';
import { StorageQuota, quotaRefusesRun } from '../internal/submit/storage-quota.js';
import {
  beginRunPhases,
  closeTeardown,
  endSetup,
  openSetup,
  openTeardown,
  setupIsOpen,
  stopBeforeSetup,
} from '../internal/support/run-phases.js';
import { sayWhenReadOnly } from '../internal/submit/read-only.js';

/** Whether this process relays its workers' lines to the run's log already. */
let relaying = false;

/**
 * Create a Playwright `globalSetup` function that registers a test run on the
 * Piwi server at the start of the run.  An optional `userSetup` is
 * called afterward so existing setup logic is preserved.
 *
 * The server-run ID and a one-time token are written to a temp file so the
 * reporter instance can pick them up during the streaming handshake.
 *
 * With `checkBaseUrl` on for one of the run's Piwi reporter entries (or in
 * `options` for a run without one), the `baseURL` of each top-level project
 * the run selects is checked first, and the setup throws, stopping the run
 * before any worker starts and before it registers the run, when one does not
 * answer. Their dependency and teardown projects are checked here too, unless
 * a Piwi reporter checks them in its `preprocess` (`reporterChecksDependencies`).
 * Playwright's test MCP server, which builds none of the config's reporters, gets that check and no run.
 *
 * @param options   Piwi options (uses `serverUrl`, `projectName`, …).
 * @param userSetup An existing global setup to chain after the Piwi registration.
 */
export function createGlobalSetup(
  options?: PiwiDashboardOptions,
  userSetup?: (config: any) => any,
): (config: any) => Promise<any> {
  return async function globalSetupFn(config: any) {
    if (userSetup && setupIsOpen()) {
      // One of the global setups of a wrapped config, measured with the others.
      await prepareRun(config, options, true);
      return userSetup(config);
    }

    const marks = phaseMarks(config);
    beginRunPhases();
    try {
      await prepareRun(config, options, userSetup !== undefined);
    } catch (error) {
      stopBeforeSetup();
      if (marks.teardown) openTeardown();
      throw error;
    }
    if (userSetup) return timeSetup(config, userSetup);

    // Piwi's modules around the config's own setups and teardowns time those. This one, the first set up, is torn down
    // after every other global setup, and before the global teardowns.
    if (marks.setups > 0 || !runsOtherGlobalSetups(config)) openSetup(marks.setups);
    if (marks.teardown) return openTeardown;
    if (marks.setups === 0) return undefined;
    return () => {
      openTeardown();
      closeTeardown();
    };
  };
}

/** The modules `wrapConfig` put in the config Playwright runs: how many global setups it follows, and the teardown's. */
function phaseMarks(config: any): { setups: number; teardown: boolean } {
  const named = (files: string[], name: string) => files.filter((file) => path.parse(file).name === name).length;
  const { setups, teardowns } = globalModules(config);
  return {
    setups: named(setups, 'global-setup-end-module'),
    teardown: named(teardowns, 'global-teardown-module') > 0,
  };
}

/** Run a caller's own global setup and time it, and the teardown it returns. */
async function timeSetup(config: any, userSetup: (config: any) => any): Promise<any> {
  openSetup(1);
  let teardown: unknown;
  try {
    teardown = await userSetup(config);
  } catch (error) {
    endSetup(true);
    throw error;
  }
  endSetup();
  if (typeof teardown !== 'function') return teardown;
  return async () => {
    openTeardown();
    let failed = true;
    try {
      const result = await teardown();
      failed = false;
      return result;
    } finally {
      closeTeardown(failed);
    }
  };
}

/**
 * What Piwi does before the config's own global setup: check the base URLs, register the run and upload its manifests.
 * `chains` when a setup of the caller's runs right after it.
 */
async function prepareRun(config: any, options: PiwiDashboardOptions | undefined, chains: boolean): Promise<void> {
  // Piwi's entry in the Playwright config's reporters, which Playwright hands over resolved to a path. Its options
  // (serverUrl / projectName etc. set inline in the reporters array) are visible here without requiring PIWI_* env
  // vars or a separate wrapConfig call.
  const configDir = configDirFromConfig(config);
  const piwiReporters: unknown[][] = Array.isArray(config?.reporter)
    ? config.reporter.filter(
        (r: unknown): r is unknown[] =>
          Array.isArray(r) && typeof r[0] === 'string' && isPiwiReporterModule(r[0], configDir),
      )
    : [];
  const piwiReporter: unknown[] | undefined = piwiReporters[0];
  /** The options a Piwi reporter entry sets inline. */
  const inlineOf = (entry: unknown[] | undefined): Record<string, any> =>
    entry?.[1] && typeof entry[1] === 'object' ? (entry[1] as Record<string, any>) : {};
  const inlineReporterOptions = inlineOf(piwiReporter);

  const opts = resolveOptions({ ...inlineReporterOptions, ...options } as Record<string, any>, configDir);
  const logger = new Logger(opts.verbose ?? false);

  // In Playwright's UI mode the reporter never runs to finish a registered
  // run, so registering here would leave orphaned "initializing" runs (one at
  // UI launch, one per manual run).
  if (isUiMode(runnerArgv(config))) {
    logger.debug('UI mode detected — skipping run registration.');
    return;
  }

  // A list run (`playwright test --list`) registers no run, here as in the
  // reporter.
  if (isListMode(runnerArgv(config))) {
    logger.debug('List mode detected — skipping run registration.');
    return;
  }

  // Before the run is registered. On for any Piwi reporter entry, read as the reporter reads it under these options.
  const entries = piwiReporters.map((entry) => ({ ...inlineOf(entry), ...options }));
  if ((entries.length > 0 ? entries : [{ ...options }]).some((entry) => checkBaseUrlOn(entry))) {
    // The dependency and teardown projects are checked here unless a Piwi reporter's `preprocess` checks them.
    const whole = !reporterChecksDependencies(config ?? {}, piwiReporters.map(inlineOf));
    // A setup that runs after this one may write the test files the file filters match: none is ruled out then.
    const fileFilters = !chains && !runsOtherGlobalSetups(config);
    const checked = await checkBaseUrls(config ?? {}, { whole, fileFilters });
    sayAnswered(checked, logger);
    recordTopLevelCheck(checked.map((target) => target.url));
  } else {
    recordTopLevelCheck([]);
  }

  // Playwright's test MCP server runs this setup on each call of a tool, and none of the config's reporters: a run
  // registered here would be begun and finished by none. The base URL check above is the one check it runs.
  if (isTestMcpServer(runnerArgv(config))) {
    logger.debug('Test MCP server detected — skipping run registration.');
    return;
  }

  if (opts.enabled === false || !opts.serverUrl) {
    logger.info('Not enabled — set PIWI_DASHBOARD_URL or serverUrl to enable.');
    return;
  }

  if (!piwiReporter) {
    logger.debug('Not reporting — Piwi is not in the Playwright reporters list.');
    return;
  }

  const httpClient = new HttpClient(
    opts.serverUrl,
    logger,
    undefined,
    undefined,
    usedDesktopToken() ? (opts.apiKey ?? null) : null,
  );
  // The run registered here is the one the reporter streams into. A run sent in one batch at its end creates its
  // own, so with streaming off nothing is registered: no run waits for a stream that never comes.
  const registers = opts.streaming !== false;
  let registered = false;
  // A read-only dashboard is said here once a run when the reporter's stream hears of it through the setup file;
  // with streaming off, the reporter says it as it meets it.
  if (registers) sayWhenReadOnly(httpClient, logger);

  try {
    const auth = await httpClient.resolveAuth(opts);

    if (registers) {
      await registerRun(httpClient, auth, opts, config, logger);
      registered = true;
    }

    // A prior run's ARIA sample set is always cleared first so a stale file
    // never leaks in — even when sampling is off this run.
    if (opts.projectName) clearAriaSampleFile(opts.projectName);

    // Determine what needs the project id before fetching the menu, so a run
    // with neither ARIA sampling nor a manifest makes no extra request.
    const wantsAria = opts.sampleAriaOnPass !== false && !!opts.projectName;
    const committedManifest = opts.uploadManifest !== false ? readCommittedManifest(configDirFromConfig(config)) : null;
    const manifestBaseUrls = opts.uploadManifest !== false ? baseUrlsFromConfig(config) : [];
    const wantsManifest =
      opts.uploadManifest !== false && !!opts.projectName && (!!committedManifest || manifestBaseUrls.length > 0);

    let projectId: number | undefined;
    if ((wantsAria || wantsManifest) && opts.projectName) {
      projectId = await lookupProjectId(httpClient, auth, opts.projectName);
    }

    // Ask the server which tests are due a fresh green ARIA sample this run
    // and stash the answer for the worker fixtures. An old server or a failed
    // call leaves no file, and the fixtures then sample nothing.
    if (wantsAria && projectId != null) {
      const sampling = await httpClient.getJSON(`/api/projects/${projectId}/aria-sampling`, auth);
      const tests = Array.isArray(sampling?.tests) ? (sampling.tests as Array<Record<string, unknown>>) : null;
      if (tests) {
        const identities = tests
          .filter((t) => typeof t.filePath === 'string' && typeof t.title === 'string')
          .map((t) => ariaSampleIdentity(t.filePath as string, t.title as string));
        writeAriaSampleFile(opts.projectName!, identities);
        logger.debug(`Green ARIA sampling: ${identities.length} test(s) due a sample.`);
      }
    }

    // Declared surface: upload a committed `piwi.manifest.json` and the
    // `/__piwi/manifest` of each base URL whose app carries an instrumentation
    // header. The other origins the run reaches are the reporter's.
    if (wantsManifest && projectId != null) {
      // The run's branch, so the dashboard tags a route added on a pull-request
      // branch instead of writing it to the default-branch surface.
      const branch = resolveScmBranch(process.env) ?? null;
      if (committedManifest) {
        await uploadManifest(
          httpClient,
          auth,
          projectId,
          { source: 'committed', branch, manifest: committedManifest },
          logger,
        );
      }
      const declared = await Promise.all(manifestBaseUrls.map((url) => fetchInstrumentationManifest(url)));
      for (const manifest of declared) {
        if (manifest) {
          await uploadManifest(httpClient, auth, projectId, { source: 'instrumentation', branch, manifest }, logger);
        }
      }
    }
  } catch (error) {
    // A dashboard that refuses the run for its storage quota is said here once: the reporter sends nothing of it.
    const quotaRefused = registers && !registered && quotaRefusesRun(error);
    if (quotaRefused) new StorageQuota(logger).refuseRun();
    else if (!httpClient.readOnly) logger.warn(`Could not register global setup: ${errorMessage(error)}`);
    // The reporter says why the run has no live view: the instance did not take its registration.
    if (registers && !registered && opts.projectName && !httpClient.readOnly) {
      writeSetupFailure(opts.projectName, errorMessage(error), quotaRefused ? 'storage-quota' : null);
    }
  }
  // The dashboard is read-only, as the global setup said: the reporter sends nothing, saying only that it saved the
  // run's copy. A run registered already is never begun, and keeps its registration, which that copy names as the
  // run it replaces.
  if (registers && httpClient.readOnly && opts.projectName) markSetupReadOnly(opts.projectName);
}

/**
 * Register the run the reporter will stream into (`/api/test-runs/setup`), and hand its id, setup token and live view
 * key to the reporter's stream through the setup file.
 */
async function registerRun(
  httpClient: HttpClient,
  auth: string | null,
  opts: PiwiDashboardOptions,
  config: any,
  logger: Logger,
): Promise<void> {
  // The shard from Playwright's --shard=1/3, or the one `piwi run --shard` set
  const shard = resolveShardInfo(config);
  // The branch `PIWI_BRANCH` or the CI names, without asking git: `/begin` sends the one git knows too. None with
  // `collectScmInfo` off, as the run's metadata then holds no `scm`.
  const branch = opts.collectScmInfo ? resolveScmBranch(process.env) : undefined;

  const response = await httpClient.postJSON(
    '/api/test-runs/setup',
    {
      projectName: opts.projectName,
      projectDescription: opts.projectDescription,
      environment: opts.environment || null,
      label: opts.label || null,
      keep: opts.keep === true,
      startTime: new Date().toISOString(),
      instanceId: computeInstanceId(opts.projectName!, resolveRunLabel(opts.runLabel, shard !== null)),
      shardIndex: shard?.current,
      shardTotal: shard?.total,
      // What launched the run and its branch, before `/begin` sends the whole metadata.
      metadata: { [RUN_ORIGIN_METADATA_KEY]: resolveRunOrigin(process.env), ...(branch && { scm: { branch } }) },
      // The dashboard reads from it whether the run's `/begin` carries its setup token in a header too.
      reporterVersion: getReporterVersion(),
      // A key for the run's live view: the instance hands one out only for a project that turned it on, and the
      // desktop app none. A CI run's workers stream with it at once; a run outside CI sends nothing with it until a
      // person shares the run.
      liveView: true,
    },
    auth,
  );

  if (!response?.runId || !response?.setupToken) {
    throw new Error('the answer to /api/test-runs/setup names no run');
  }
  const liveViewKey = response.liveView?.key;
  const runUrl = answeredRunUrl(response, httpClient.baseUrl, response.runId);
  writeSetupInfo({
    runId: response.runId,
    setupToken: response.setupToken,
    projectName: opts.projectName!,
    ...(isLiveViewKey(liveViewKey) ? { liveViewKey } : {}),
    ...(response.liveView?.refused === 'local' ? { liveViewLocal: true as const } : {}),
    runUrl,
  });
  // The run is on the dashboard from now on, through a long global setup too.
  announceLiveRun(runUrl, logger);
  // A CI run's workers say in its log when their live view is lost and when it is back, outside any test's output;
  // without the relay's file the run goes on without those lines.
  if (isLiveViewKey(liveViewKey) && detectCi(process.env) && !relaying) {
    try {
      const stopRelay = relayRunLog((line) => logger.info(line));
      relaying = true;
      process.once('exit', stopRelay);
    } catch (error) {
      logger.debug(`Global setup: the live view's lines go to no file (${errorMessage(error)})`);
    }
  }
}
