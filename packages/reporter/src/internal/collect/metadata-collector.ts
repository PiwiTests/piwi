import { execSync } from 'node:child_process';
import type { StdioOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { errorMessage } from '../support/errors.js';
import type { FullConfig, Suite, TestCase } from '@playwright/test/reporter';
import { Logger } from '../support/logger.js';
import type { SuiteConfigEntry } from '../../types.js';
import {
  isRunOriginKind,
  parseRunOriginRef,
  RUN_ORIGIN_METADATA_KEY,
  RUN_REF_METADATA_KEY,
  type RunOrigin,
} from '@piwitests/core/wire';
import { RUN_REF_ENV } from '@piwitests/core/run-channel';
import { PIWI_ORIGIN_ENV } from '../config/env.js';
import { readPlanStamp } from '../support/selection-env.js';
import { configDirFromConfig, relativeTestPath } from '../support/test-paths.js';
import { detectCi } from '../support/ci.js';
import { runnerArgv } from '../support/run-mode.js';
import { detectCliNarrowingFlags } from '../support/cli-filters.js';
import { selectedProjects } from '../support/base-url-check.js';

type Env = Record<string, string | undefined>;

/** The mode a suite runs its tests in, as Playwright's `TestRun.mode` names it. */
type SuiteMode = SuiteConfigEntry['mode'];

/**
 * What the suite modes are read from: the `TestRun` Playwright hands the reporter's `preprocess` (Playwright 1.62 and
 * later), whose `mode` exists from Playwright 1.65. Read structurally, so the reporter's types hold for every
 * Playwright it supports.
 */
export interface SuiteModeSource {
  mode?: (suite: Suite) => string;
}

function isSuiteMode(value: unknown): value is SuiteMode {
  return value === 'parallel' || value === 'serial' || value === 'default';
}

/**
 * A git remote without the credentials a URL can carry (`https://gitlab-ci-token:<token>@host/repo`): its user name
 * and password are dropped. A remote with none, an scp-like one (`git@host:owner/repo`) and a local path come back
 * as they are.
 */
export function withoutCredentials(remoteUrl: string): string {
  let url: URL;
  try {
    url = new URL(remoteUrl);
  } catch {
    return remoteUrl;
  }
  if (!url.username && !url.password) return remoteUrl;
  url.username = '';
  url.password = '';
  return url.toString();
}

/** git's answer for a detached HEAD checkout — a state, not a branch name. */
const DETACHED_HEAD = 'HEAD';

/** The Jenkins Git plugin's branch name for a build of a commit SHA — a state, not a branch name. */
const JENKINS_DETACHED = 'detached';

/**
 * Resolve the logical branch through a fallback chain, never returning the
 * literal `HEAD` git reports on the detached checkouts CI creates:
 *
 *   1. `PIWI_BRANCH` — explicit operator override.
 *   2. CI provider branch variables, in the same provider precedence
 *      `collectCiMetadata` uses (Jenkins → GitHub → GitLab → CircleCI → Travis →
 *      Azure), plus Bitbucket and Buildkite. Pull-request source-branch variables win over
 *      the plain ref so a PR build records the branch under test. A Jenkins job
 *      outside a multibranch pipeline names its branch in the GitHub Pull
 *      Request Builder's `ghprbSourceBranch`, else in the Git plugin's
 *      `GIT_LOCAL_BRANCH` or `GIT_BRANCH` (`origin/develop`).
 *   3. git's `--abbrev-ref HEAD`, with `HEAD` treated as unknown.
 *
 * Returns `undefined` when nothing yields a real branch — callers store
 * "unknown", never `HEAD`.
 */
export function resolveScmBranch(env: Env, gitBranch?: string): string | undefined {
  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = env[name]?.trim();
      if (value) return value;
    }
    return undefined;
  };

  const override = env.PIWI_BRANCH?.trim();
  if (override) return override;

  let provider: string | undefined;
  if (env.JENKINS_URL)
    provider =
      pick('CHANGE_BRANCH', 'BRANCH_NAME', 'ghprbSourceBranch') ??
      jenkinsLocalBranch(env.GIT_LOCAL_BRANCH) ??
      jenkinsGitBranch(env.GIT_BRANCH);
  else if (env.GITHUB_ACTIONS) provider = pick('GITHUB_HEAD_REF', 'GITHUB_REF_NAME');
  else if (env.GITLAB_CI) provider = pick('CI_MERGE_REQUEST_SOURCE_BRANCH_NAME', 'CI_COMMIT_REF_NAME');
  else if (env.CIRCLECI) provider = pick('CIRCLE_BRANCH');
  else if (env.TRAVIS) provider = pick('TRAVIS_PULL_REQUEST_BRANCH', 'TRAVIS_BRANCH');
  else if (env.TF_BUILD) provider = pick('SYSTEM_PULLREQUEST_SOURCEBRANCH', 'BUILD_SOURCEBRANCHNAME');
  else if (env.BITBUCKET_BUILD_NUMBER) provider = pick('BITBUCKET_BRANCH');
  else if (env.BUILDKITE) provider = pick('BUILDKITE_BRANCH');
  if (provider) return normalizeRef(provider);

  const trimmed = gitBranch?.trim();
  if (trimmed && trimmed !== DETACHED_HEAD) return trimmed;

  return undefined;
}

type ReadFile = (file: string) => string;
const readText: ReadFile = (file) => fs.readFileSync(file, 'utf8');

/** What a GitHub Actions event names of the pull request or the merge group a job runs for. */
interface GithubEvent {
  action?: unknown;
  pull_request?: { number?: unknown; head?: { sha?: unknown } };
  merge_group?: { base_ref?: unknown };
}

/** The event that started a GitHub Actions job; null elsewhere, and when it cannot be read. */
function githubEvent(env: Env, readFile: ReadFile): GithubEvent | null {
  if (!env.GITHUB_ACTIONS || !env.GITHUB_EVENT_PATH) return null;
  try {
    const event: unknown = JSON.parse(readFile(env.GITHUB_EVENT_PATH));
    return event && typeof event === 'object' ? event : null;
  } catch {
    return null;
  }
}

/**
 * The pull request a GitHub Actions job tests. `GITHUB_REF` names it (`refs/pull/<n>/merge`), but for a
 * `pull_request_target` job, whose event does (one for a pull request that is closed tests none), and for a merge
 * queue's, whose branch does: `gh-readonly-queue/<base>/pr-<n>-<commit>`.
 */
function githubPrNumber(env: Env, readFile: ReadFile): string | undefined {
  const fromRef = env.GITHUB_REF?.match(
    /^refs\/(?:pull\/(\d+)\/(?:merge|head)|heads\/gh-readonly-queue\/.+\/pr-(\d+)-)/,
  );
  if (fromRef) return fromRef[1] ?? fromRef[2];
  const event = env.GITHUB_EVENT_NAME === 'pull_request_target' ? githubEvent(env, readFile) : null;
  return event && event.action !== 'closed' ? String(event.pull_request?.number) : undefined;
}

/**
 * Capture the pull-request number where the CI provider exposes it, so PR
 * feedback can look the PR up exactly instead of guessing by source branch.
 * CircleCI gives the pull request's address, the others a variable of its own.
 * Returned as a string to sit beside the other string-valued SCM fields.
 */
export function resolveScmPrNumber(env: Env, readFile: ReadFile = readText): string | undefined {
  const raw =
    (env.GITHUB_ACTIONS ? githubPrNumber(env, readFile) : undefined) ??
    env.CI_MERGE_REQUEST_IID ??
    env.BITBUCKET_PR_ID ??
    env.SYSTEM_PULLREQUEST_PULLREQUESTNUMBER ??
    env.CHANGE_ID ??
    env.ghprbPullId ??
    env.TRAVIS_PULL_REQUEST ??
    env.BUILDKITE_PULL_REQUEST ??
    env.CIRCLE_PULL_REQUEST?.match(/\/(\d+)\/?$/)?.[1];
  const trimmed = raw?.trim();
  return trimmed && /^\d+$/.test(trimmed) ? trimmed : undefined;
}

/** A full commit SHA (SHA-1 or SHA-256), in lower case, or undefined for anything else. */
function fullSha(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value.trim())
    ? value.trim().toLowerCase()
    : undefined;
}

/**
 * The head commit of the pull request a build tests, when its checkout is another commit: GitHub's `pull_request`
 * builds check out a merge commit of the change into its target, whose statuses the pull request never shows, and
 * GitLab's merged results pipelines do the same. Read from the event payload (`pull_request.head.sha` in
 * `GITHUB_EVENT_PATH`) and from `CI_MERGE_REQUEST_SOURCE_BRANCH_SHA`; undefined elsewhere.
 */
export function resolveScmHeadSha(env: Env, readFile: ReadFile = readText): string | undefined {
  if (env.GITHUB_ACTIONS) return fullSha(githubEvent(env, readFile)?.pull_request?.head?.sha);
  if (env.GITLAB_CI) return fullSha(env.CI_MERGE_REQUEST_SOURCE_BRANCH_SHA);
  return undefined;
}

/**
 * The folder test paths are stored from (`configDir`), relative to the root of the repository `top` names, in forward
 * slashes (`''` at the root), so the dashboard can name a spec's file as the repository does. Undefined when the
 * folder is outside the repository.
 */
export function repositoryRootPath(top: string, configDir: string): string | undefined {
  const real = (dir: string) => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return dir;
    }
  };
  const relative = path.relative(real(top), real(configDir)).split(path.sep).join('/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return undefined;
  return relative;
}

/**
 * Resolve the branch a pull-request build targets — the branch the run's own
 * branch forked from — so the dashboard can fall back to its history when the
 * feature branch has none of its own:
 *
 *   1. `PIWI_BASE_BRANCH` — explicit operator override.
 *   2. The CI provider's pull-request target variable, in the same provider
 *      precedence `resolveScmBranch` uses, or the branch a GitHub merge queue
 *      merges into. Only pull-request and merge queue builds carry one; a plain
 *      push build resolves nothing.
 *
 * Returns `undefined` outside a pull-request build — the dashboard then falls
 * back to the project's default branch.
 */
export function resolveScmBaseBranch(env: Env, readFile: ReadFile = readText): string | undefined {
  const override = env.PIWI_BASE_BRANCH?.trim();
  if (override) return override;

  let target: string | undefined;
  if (env.JENKINS_URL) target = env.CHANGE_TARGET ?? env.ghprbTargetBranch;
  else if (env.GITHUB_ACTIONS) {
    const queued = env.GITHUB_EVENT_NAME === 'merge_group' && githubEvent(env, readFile)?.merge_group?.base_ref;
    target = env.GITHUB_BASE_REF || (typeof queued === 'string' ? queued : undefined);
  } else if (env.GITLAB_CI) target = env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME;
  else if (env.TRAVIS)
    target = env.TRAVIS_PULL_REQUEST && env.TRAVIS_PULL_REQUEST !== 'false' ? env.TRAVIS_BRANCH : undefined;
  else if (env.TF_BUILD) target = env.SYSTEM_PULLREQUEST_TARGETBRANCH;
  else if (env.BITBUCKET_BUILD_NUMBER) target = env.BITBUCKET_PR_DESTINATION_BRANCH;
  else if (env.BUILDKITE) target = env.BUILDKITE_PULL_REQUEST_BASE_BRANCH;

  const trimmed = target?.trim();
  return trimmed ? normalizeRef(trimmed) : undefined;
}

/**
 * What launched the run: `PIWI_ORIGIN` when it names a known kind, else `ci`
 * in a CI job and `local` elsewhere. `PIWI_ORIGIN_REF` rides along when it is a
 * valid ref. `warn` hears about a `PIWI_ORIGIN` that names no known kind.
 */
export function resolveRunOrigin(env: Env, warn?: (message: string) => void): RunOrigin {
  const raw = env[PIWI_ORIGIN_ENV.kind]?.trim();
  let kind: RunOrigin['kind'] = detectCi(env) ? 'ci' : 'local';
  if (raw && isRunOriginKind(raw)) kind = raw;
  else if (raw) warn?.(`Ignoring ${PIWI_ORIGIN_ENV.kind}=${raw}: not a known run origin, recording "${kind}"`);
  const ref = parseRunOriginRef(env[PIWI_ORIGIN_ENV.ref]);
  return ref === undefined ? { kind } : { kind, ref };
}

/**
 * The run's own name (`piwiRunRef`): the one it was given (`PIWI_RUN_REF`, by its launcher or, for a terminal run,
 * `followHub`; for a run an editor started, its `PIWI_ORIGIN_REF`) when it is a valid ref, else, outside CI, one
 * of its own (`own`). A CI run no launcher started has none: its number names it.
 */
export function resolveRunRef(env: Env, own: () => string = ownRunRef): string | undefined {
  const kind = env[PIWI_ORIGIN_ENV.kind]?.trim();
  const launched = !!kind && isRunOriginKind(kind);
  if (!launched && detectCi(env)) return undefined;
  const given =
    parseRunOriginRef(env[RUN_REF_ENV]) ??
    (kind === 'editor' ? parseRunOriginRef(env[PIWI_ORIGIN_ENV.ref]) : undefined);
  return given ?? (launched ? undefined : own());
}

/** A name for a run nothing named: `local-<pid>-<time>`. */
function ownRunRef(): string {
  return `local-${process.pid}-${Date.now()}`;
}

/**
 * Whether Playwright fails a run whose only failures are flaky tests: the config's resolved `failOnFlakyTests`
 * (Playwright 1.61 and later), which counts the command line's `--fail-on-flaky-tests` and a config `wrapConfig` did
 * not wrap, else Piwi's own `failOnFlakyTests` option, which `wrapConfig` passes on to Playwright.
 */
export function failsOnFlakyTests(config: object, options: { failOnFlakyTests?: unknown }): boolean {
  const resolved = 'failOnFlakyTests' in config ? config.failOnFlakyTests : undefined;
  return typeof resolved === 'boolean' ? resolved : options?.failOnFlakyTests === true;
}

/**
 * The names of the Playwright projects the run ran, in the config's order, with the projects they depend on and their
 * teardown projects unless `--no-deps` (`selectedProjects`): Playwright's `filteredProjects` (Playwright 1.64 and
 * later), else those `--project` names on the runner's command line, else every project. A run with no selection of its own (merge-reports) has an
 * empty `filteredProjects`, which reads as none.
 */
export function ranProjectNames(config: { projects?: unknown; filteredProjects?: unknown }, argv: string[]): string[] {
  const projects = Array.isArray(config.projects) ? (config.projects as Array<{ name?: string }>) : [];
  const filtered = Array.isArray(config.filteredProjects) && config.filteredProjects.length > 0;
  const chosen = selectedProjects(
    projects,
    argv,
    filtered ? (config.filteredProjects as Array<{ name?: string }>) : undefined,
  );
  return chosen.map((project) => project.name ?? '');
}

/** Strip a leading `refs/heads/` a provider may prefix onto a branch variable. */
function normalizeRef(ref: string): string {
  return ref.replace(/^refs\/heads\//, '');
}

/** The Jenkins Git plugin's `GIT_LOCAL_BRANCH`, unless it names no branch. */
function jenkinsLocalBranch(value: string | undefined): string | undefined {
  const branch = value?.trim();
  return branch && branch !== DETACHED_HEAD && branch !== JENKINS_DETACHED ? branch : undefined;
}

/**
 * The branch Jenkins' Git plugin names in `GIT_BRANCH` on a job that is not a
 * multibranch pipeline: the remote-tracking ref (`origin/develop`,
 * `upstream/develop`, `refs/remotes/origin/develop`) without its remote, or the
 * tag of a `refs/tags/` build. A commit SHA build (`detached`) and a pull
 * request's ref (`origin/pr/42/merge`) name no branch.
 */
function jenkinsGitBranch(value: string | undefined): string | undefined {
  const ref = value?.trim();
  if (!ref) return undefined;
  let branch: string;
  if (ref.startsWith('refs/tags/')) branch = ref.slice('refs/tags/'.length);
  else if (ref.startsWith('refs/heads/')) branch = ref.slice('refs/heads/'.length);
  else {
    const remoteRef = ref.replace(/^refs\/remotes\//, '');
    const slash = remoteRef.indexOf('/');
    branch = slash === -1 ? remoteRef : remoteRef.slice(slash + 1);
  }
  if (/^pr\/\d+\/(?:head|merge)$/.test(branch)) return undefined;
  return jenkinsLocalBranch(branch);
}

/**
 * The run's source control facts: its commit, branch, author and remote, where its test paths start in the
 * repository, the pull request it builds and that request's head commit. Undefined when nothing is known.
 */
export function collectScmMetadata(
  configDir: string,
  logger: Logger,
  env: Env = process.env,
): Record<string, string> | undefined {
  const scm: Record<string, string> = {};
  let gitBranch: string | undefined;
  try {
    const execOpts: { encoding: 'utf8'; timeout: number; maxBuffer: number; stdio: StdioOptions } = {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    };
    scm.commit = execSync('git rev-parse HEAD', execOpts).trim();
    gitBranch = execSync('git rev-parse --abbrev-ref HEAD', execOpts).trim();
    scm.author = execSync('git log -1 --pretty=format:"%an"', execOpts).trim();
    scm.commitMessage = execSync('git log -1 --pretty=format:"%s"', execOpts).trim();
    try {
      scm.remoteUrl = withoutCredentials(execSync('git config --get remote.origin.url', execOpts).trim());
    } catch {
      /* optional */
    }
    try {
      const rootPath = repositoryRootPath(execSync('git rev-parse --show-toplevel', execOpts).trim(), configDir);
      if (rootPath !== undefined) scm.rootPath = rootPath;
    } catch {
      /* optional */
    }
    try {
      // Whether the checkout matches its commit: only a clean one can vouch for a commit's code (pass reuse).
      scm.worktree =
        execSync('git status --porcelain --untracked-files=normal', execOpts).trim() === '' ? 'clean' : 'dirty';
    } catch {
      /* optional */
    }
  } catch (error) {
    logger.debug(`Git info not available: ${errorMessage(error)}`);
  }

  // Resolve the logical branch (plus the PR number and the branch it targets)
  // from the operator override and CI provider variables even when git is
  // unavailable or detached, so a CI pull-request build never records the
  // literal `HEAD` git reports.
  const branch = resolveScmBranch(env, gitBranch);
  if (branch) scm.branch = branch;
  const prNumber = resolveScmPrNumber(env);
  if (prNumber) scm.prNumber = prNumber;
  const baseBranch = resolveScmBaseBranch(env);
  if (baseBranch) scm.baseBranch = baseBranch;
  const headSha = resolveScmHeadSha(env);
  if (headSha && headSha !== scm.commit) scm.headSha = headSha;

  return Object.keys(scm).length > 0 ? scm : undefined;
}

/** The CI job's facts (its provider, run, attempt, job and build page), in the provider order `detectCi` uses. */
export function collectCiMetadata(env: Env = process.env): Record<string, string | boolean | undefined> | undefined {
  // Env vars are `string | undefined`; undefined values are dropped on JSON
  // serialization, so they are collected as-is.
  const ci: Record<string, string | boolean | undefined> = {};

  if (env.JENKINS_URL) {
    ci.provider = 'Jenkins';
    ci.buildNumber = env.BUILD_NUMBER;
    ci.buildUrl = env.BUILD_URL;
    ci.jobName = env.JOB_NAME;
  } else if (env.GITHUB_ACTIONS) {
    ci.provider = 'GitHub Actions';
    ci.runId = env.GITHUB_RUN_ID;
    ci.runNumber = env.GITHUB_RUN_NUMBER;
    ci.runAttempt = env.GITHUB_RUN_ATTEMPT;
    ci.workflow = env.GITHUB_WORKFLOW;
    ci.job = env.GITHUB_JOB;
    ci.actor = env.GITHUB_ACTOR;
    ci.repository = env.GITHUB_REPOSITORY;
    ci.ref = env.GITHUB_REF;
    ci.sha = env.GITHUB_SHA;
    ci.serverUrl = env.GITHUB_SERVER_URL;
    if (ci.serverUrl && ci.repository && ci.runId) {
      ci.buildUrl = `${ci.serverUrl}/${ci.repository}/actions/runs/${ci.runId}`;
    }
  } else if (env.GITLAB_CI) {
    ci.provider = 'GitLab CI';
    ci.pipelineId = env.CI_PIPELINE_ID;
    ci.pipelineUrl = env.CI_PIPELINE_URL;
    ci.jobId = env.CI_JOB_ID;
    ci.jobUrl = env.CI_JOB_URL;
    ci.jobName = env.CI_JOB_NAME;
  } else if (env.CIRCLECI) {
    ci.provider = 'CircleCI';
    ci.buildNumber = env.CIRCLE_BUILD_NUM;
    ci.buildUrl = env.CIRCLE_BUILD_URL;
    ci.jobName = env.CIRCLE_JOB;
    ci.workflow = env.CIRCLE_WORKFLOW_ID;
  } else if (env.TRAVIS) {
    ci.provider = 'Travis CI';
    ci.buildNumber = env.TRAVIS_BUILD_NUMBER;
    ci.buildUrl = env.TRAVIS_BUILD_WEB_URL;
    ci.jobNumber = env.TRAVIS_JOB_NUMBER;
  } else if (env.TF_BUILD) {
    ci.provider = 'Azure Pipelines';
    ci.buildNumber = env.BUILD_BUILDNUMBER;
    ci.buildId = env.BUILD_BUILDID;
    if (env.SYSTEM_TEAMFOUNDATIONSERVERURI && env.SYSTEM_TEAMPROJECT && env.BUILD_BUILDID) {
      ci.buildUrl = `${env.SYSTEM_TEAMFOUNDATIONSERVERURI}${env.SYSTEM_TEAMPROJECT}/_build/results?buildId=${env.BUILD_BUILDID}`;
    }
    ci.jobName = env.AGENT_JOBNAME;
  } else if (env.BITBUCKET_BUILD_NUMBER) {
    ci.provider = 'Bitbucket Pipelines';
    ci.buildNumber = env.BITBUCKET_BUILD_NUMBER;
    ci.pipelineId = env.BITBUCKET_PIPELINE_UUID;
    ci.jobId = env.BITBUCKET_STEP_UUID;
    ci.repository = env.BITBUCKET_REPO_FULL_NAME;
    if (env.BITBUCKET_REPO_FULL_NAME) {
      ci.buildUrl = `https://bitbucket.org/${env.BITBUCKET_REPO_FULL_NAME}/pipelines/results/${env.BITBUCKET_BUILD_NUMBER}`;
    }
  } else if (env.BUILDKITE) {
    ci.provider = 'Buildkite';
    ci.buildNumber = env.BUILDKITE_BUILD_NUMBER;
    ci.buildUrl = env.BUILDKITE_BUILD_URL;
    ci.jobId = env.BUILDKITE_JOB_ID;
    ci.jobName = env.BUILDKITE_LABEL;
  } else if (env.CI) {
    ci.provider = 'Unknown CI';
    ci.detected = true;
  }

  return Object.keys(ci).length > 0 ? ci : undefined;
}

/**
 * Collects CI/CD environment metadata, SCM (git) information, and Playwright
 * config metadata to attach to each test run submission.
 *
 * Also owns all reach-through access to Playwright-internal suite fields
 * (`_parallelMode`, `_staticAnnotations`, `project()`) so the surface area that
 * breaks when Playwright renames those internals is guarded behind one class.
 */
export class MetadataCollector {
  /** Each suite's mode, read from Playwright's `TestRun` while the run's `preprocess` lasts (`readSuiteModes`). */
  private readonly suiteModes = new WeakMap<Suite, SuiteMode>();

  constructor(private readonly logger: Logger = new Logger()) {}

  /**
   * Read the mode of every suite under `root`, the setup and teardown projects' included, from `testRun.mode`
   * (Playwright 1.65 and later), which answers only during `preprocess`: `suiteMode` reads them for the rest of the
   * run. A `TestRun` without it reads nothing; this never throws, since Playwright fails the run on an error thrown
   * from `preprocess`.
   */
  readSuiteModes(root: Suite, testRun: SuiteModeSource | null | undefined): void {
    const mode = testRun?.mode;
    if (typeof mode !== 'function') return;
    try {
      const pending: Suite[] = [root];
      for (let suite = pending.pop(); suite; suite = pending.pop()) {
        const read = mode.call(testRun, suite);
        if (isSuiteMode(read)) this.suiteModes.set(suite, read);
        pending.push(...(suite.suites ?? []));
      }
    } catch (error) {
      this.logger.debug(`Suite modes not read from Playwright: ${errorMessage(error)}`);
    }
  }

  /**
   * The mode a suite runs its tests in: the one `readSuiteModes` read, else by Playwright's rule for
   * `TestRun.mode` from its private `_parallelMode` field: the mode of the nearest suite, itself first, that sets
   * one (a project's `fullyParallel` sets `parallel`), else `default`.
   */
  private suiteMode(suite: Suite): SuiteMode {
    const read = this.suiteModes.get(suite);
    if (read) return read;
    for (let s: Suite | undefined = suite; s; s = s.parent) {
      const own = (s as { _parallelMode?: unknown })._parallelMode;
      if (isSuiteMode(own)) return own;
    }
    return 'default';
  }

  /**
   * The group of tests Playwright runs in one worker, in order, that holds `test`, as a key its tests share: every test
   * of its file in its Playwright project and repetition, unless a suite above it runs in parallel; then the tests of
   * its outermost describe or file that sets an ordered mode (`serial`, or `default` under a parallel one), else the
   * test alone. Read with the modes `suiteMode` reads, by which a suite sets its mode where it differs from its
   * parent's. A group Playwright keeps whole is never split by this key; it can join tests Playwright would split.
   */
  shardGroup(test: TestCase): string {
    const project = this.getBrowserConfig(test)?.projectName ?? '';
    const file = [project, test.location.file, test.repeatEachIndex];
    let parallel = false;
    let ordered: Suite | undefined;
    for (let suite: Suite | undefined = test.parent; suite; suite = suite.parent) {
      const mode = this.suiteMode(suite);
      if (mode === 'parallel') parallel = true;
      else if (
        (suite.type === 'describe' || suite.type === 'file') &&
        (!suite.parent || this.suiteMode(suite.parent) !== mode)
      ) {
        ordered = suite;
      }
    }
    if (!parallel) return JSON.stringify(file);
    if (ordered) return JSON.stringify([...file, ordered.titlePath(), ordered.location?.line ?? 0]);
    return JSON.stringify([...file, test.id]);
  }

  /** Collect all available metadata from the environment, config, and suite */
  collect(config: FullConfig, suite: Suite, options: any): Record<string, unknown> {
    const argv = runnerArgv(config);
    // The directory spec paths are made relative to, the config's (see `testFile` in the
    // reporter); the dashboard strips it from the absolute locations Playwright gives steps.
    const metadata: Record<string, unknown> = {
      workingDir: configDirFromConfig(config),
      [RUN_ORIGIN_METADATA_KEY]: resolveRunOrigin(process.env, (message) => this.logger.warn(message)),
    };
    const runRef = resolveRunRef(process.env);
    if (runRef) metadata[RUN_REF_METADATA_KEY] = runRef;

    if (options.projectDescription) metadata.projectDescription = options.projectDescription;
    if (options.relatedIssue) metadata.relatedIssue = options.relatedIssue;
    if (options.ciInfo) metadata.ciInfo = options.ciInfo;
    if (options.tags && Array.isArray(options.tags)) metadata.tags = options.tags;
    if (options.customData) metadata.customData = options.customData;

    const suiteName = typeof options.suite === 'string' ? options.suite.trim() : '';
    if (suiteName) metadata.suite = suiteName;

    if (options.collectScmInfo) {
      const scm = collectScmMetadata(configDirFromConfig(config), this.logger);
      if (scm) metadata.scm = scm;
    }

    if (options.collectCiInfo) {
      const ci = collectCiMetadata(process.env);
      if (ci) metadata.ci = ci;
    }

    const plan = readPlanStamp(process.env, detectCliNarrowingFlags(argv));
    if (plan) metadata.piwiPlan = plan;

    const htmlMeta = this.extractPlaywrightConfigMetadata(config, argv);
    htmlMeta.failOnFlakyTests = failsOnFlakyTests(config, options);
    if (suite) htmlMeta.serialFiles = this.serialFiles(suite, configDirFromConfig(config));
    if (htmlMeta && Object.keys(htmlMeta).length > 0) metadata.htmlReport = htmlMeta;
    if (config.metadata) metadata.playwrightConfig = config.metadata;

    if (suite?.allTests) {
      const all = suite.allTests();
      if (all.length > 0) {
        const first = all[0];
        if (first?.parent) {
          const proj = (first.parent as any).project();
          // A project without metadata of its own shares the config's (Playwright's git commit and diff included),
          // which `playwrightConfig` already carries.
          if (proj?.metadata && !isDeepStrictEqual(proj.metadata, config.metadata)) {
            metadata.playwrightProject = proj.metadata;
          }
        }
      }
    }

    return metadata;
  }

  /** Walk the test's parent hierarchy to extract the resolved browser/project configuration */
  getBrowserConfig(test: TestCase): Record<string, any> | null {
    try {
      let suite: Suite | undefined = test.parent;
      let depth = 0;
      while (suite && depth < 20) {
        depth++;
        const project = (suite as any).project?.();
        if (project) {
          const use = project.use ?? {};
          const config: Record<string, any> = { projectName: project.name };
          // A `devices` preset names the engine as `defaultBrowserType`, which Playwright's `browserName` defaults to.
          const browserName = use.browserName ?? use.defaultBrowserType;
          if (browserName) config.browserName = browserName;
          if (use.channel) config.channel = use.channel;
          if (use.viewport) config.viewport = { width: use.viewport.width, height: use.viewport.height };
          if (use.deviceScaleFactor != null) config.deviceScaleFactor = use.deviceScaleFactor;
          if (use.isMobile != null) config.isMobile = use.isMobile;
          if (use.hasTouch != null) config.hasTouch = use.hasTouch;
          if (use.locale) config.locale = use.locale;
          if (use.timezoneId) config.timezoneId = use.timezoneId;
          if (use.geolocation) {
            config.geolocation = {
              longitude: use.geolocation.longitude,
              latitude: use.geolocation.latitude,
              ...(use.geolocation.accuracy != null && { accuracy: use.geolocation.accuracy }),
            };
          }
          if (use.colorScheme) config.colorScheme = use.colorScheme;
          if (use.reducedMotion) config.reducedMotion = use.reducedMotion;
          if (use.forcedColors) config.forcedColors = use.forcedColors;
          if (use.contrast) config.contrast = use.contrast;
          if (use.offline) config.offline = use.offline;
          if (use.bypassCSP) config.bypassCSP = use.bypassCSP;
          if (use.javaScriptEnabled === false) config.javaScriptEnabled = false;
          if (use.serviceWorkers) config.serviceWorkers = use.serviceWorkers;
          if (use.userAgent) config.userAgent = use.userAgent;
          if (typeof use.headless === 'boolean') config.headless = use.headless;
          return config;
        }
        suite = suite.parent;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Walk the test's parent `describe` suites to extract the suite path (titles)
   * and per-level config: the mode each level runs its tests in (`suiteMode`,
   * inherited from the levels above it, the file and the project) and its
   * annotations. Reaches into Playwright suite internals (`_staticAnnotations`,
   * and `_parallelMode` where Playwright gives no mode) — kept here next to
   * `getBrowserConfig` so all such access is guarded behind one class.
   */
  getSuiteInfo(test: TestCase): { suitePath: string[]; suiteConfig: SuiteConfigEntry[] } {
    const suitePath: string[] = [];
    const suiteConfig: SuiteConfigEntry[] = [];
    const suites: Suite[] = [];

    let suite: Suite | undefined = test.parent;
    while (suite && suite.type === 'describe') {
      suites.unshift(suite);
      suite = suite.parent;
    }

    for (const s of suites) {
      if (!s.title) continue;
      suitePath.push(s.title);
      const mode = this.suiteMode(s);
      // Playwright stores a describe's annotations with their source location;
      // the wire carries the type and description only.
      const staticAnnotations: Array<{ type: string; description?: string }> = (s as any)._staticAnnotations ?? [];
      const annotations = staticAnnotations.map((a) =>
        a.description === undefined ? { type: a.type } : { type: a.type, description: a.description },
      );
      suiteConfig.push({ mode, annotations });
    }

    return { suitePath, suiteConfig };
  }

  /**
   * The spec files, relative to `base`, holding a test in a serial group: a file or describe in serial mode, anonymous
   * ones included, whose tests depend on the ones before them (pass reuse never skips one of them).
   */
  private serialFiles(suite: Suite, base: string): string[] {
    const files = new Set<string>();
    for (const test of suite.allTests()) {
      for (let s: Suite | undefined = test.parent; s; s = s.parent) {
        if (this.suiteMode(s) === 'serial') {
          files.add(relativeTestPath(test.location.file, base));
          break;
        }
      }
    }
    return [...files].sort();
  }

  private extractPlaywrightConfigMetadata(config: FullConfig, argv: string[]): Record<string, unknown> {
    const meta: Record<string, unknown> = {};
    // Playwright's root, which test lists name files from, relative to the folder test paths are stored from.
    if (config.rootDir) meta.rootDir = relativeTestPath(config.rootDir, configDirFromConfig(config));
    if (config.projects?.length > 0) {
      meta.projects = config.projects.map((p: any) => ({
        name: p.name,
        testDir: p.testDir,
        use: {
          // The engine the project runs: a `devices` preset names it as `defaultBrowserType`, and Playwright runs
          // Chromium for a project that names none.
          browserName: p.use?.browserName ?? p.use?.defaultBrowserType ?? 'chromium',
          // The origin of `baseURL` is what the graph treats as the run's own
          // surface, so only requests to it become route nodes.
          baseURL: p.use?.baseURL,
          // The attribute `getByTestId` reads, so the locator index can resolve those locators on a live page.
          testIdAttribute: p.use?.testIdAttribute,
          viewport: p.use?.viewport,
          deviceScaleFactor: p.use?.deviceScaleFactor,
        },
      }));
      meta.ranProjects = ranProjectNames(config, argv);
    }
    meta.workers = config.workers;
    meta.timeout = config.globalTimeout;
    meta.fullyParallel = config.fullyParallel;
    return meta;
  }
}
