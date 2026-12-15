import type { BrowserConfig } from '#shared/types';
import type { RunInteractive, RunOrigin } from '@piwitests/core/wire';
import type { ServerLogEntry, ServerSpanEntry } from '~~/types/api';

/**
 * View-types for the JSON columns on `test_runs` / `test_runs_cases`, covering
 * the fields the server reads. The columns are stored as untyped JSON (`mode:
 * 'json'`), so these provide a typed lens instead of scattered `as any` casts.
 */

export interface TestStepInfo {
  title: string;
  /** The step's target (rendered locator or URL), carried separately by newer Playwright. */
  subtitle?: string;
  /** Curated per-step arguments (rendered locator, URL, value, `test.step` author values). */
  params?: Record<string, string | number | boolean>;
  duration?: number;
  category?: string;
  /**
   * The step's error when it failed (undefined when the step passed): its
   * message, and where it was thrown (`file:line:col`) on runs from a recent reporter.
   */
  error?: { message?: string; location?: string };
  /** True when the step carried an error — the signal for inline failure markers. */
  failed?: boolean;
  /** True when the test caught the step's error and went on; set by a recent reporter. */
  recovered?: boolean;
  /** Source pointer `file:line:col` (not a code snippet); present on runs from a recent reporter. */
  location?: string;
  /** Absolute start time in ms; present on runs from a recent reporter. */
  startTime?: number;
}

export interface ConsoleLogEntry {
  type: string;
  text: string;
  timestamp?: number;
  location?: string | null;
}

export interface WebVitals {
  navigation?: { domContentLoaded?: number | null; loadComplete?: number | null } | null;
  paint?: { firstPaint?: number | null; firstContentfulPaint?: number | null } | null;
  vitals?: { lcp?: number | null; cls?: number | null; inp?: number | null } | null;
}

/** SCM block of `test_runs.metadata`. */
export interface RunScmMetadata {
  commit?: string | null;
  /** The logical branch resolved by the reporter's fallback chain — never `HEAD`. */
  branch?: string | null;
  /** Pull-request number captured from the CI provider, when it exposes one. */
  prNumber?: string | number | null;
  /** The branch a pull-request build targets, when the CI provider exposes it. */
  baseBranch?: string | null;
  remoteUrl?: string | null;
  /**
   * The pull request's head commit, when the build ran on another one: GitHub Actions checks out a merge commit on a
   * `pull_request` event, which no pull request shows a status of. Read through `runHeadCommit`.
   */
  headSha?: string | null;
  /** The Playwright config's folder, relative to the repository's root (`''` at the root, `/`-separated). */
  rootPath?: string | null;
}

/** `test_runs.metadata` JSON — the fields the server reads. */
export interface RunMetadata {
  scm?: RunScmMetadata | null;
  /**
   * The repository's default branch, when the reporter's `defaultBranch` option
   * recorded one. Optional and often absent — the server resolves the effective
   * default branch through `resolveDefaultBranch` (project setting → SCM
   * provider → this hint → `'main'`).
   */
  defaultBranch?: string | null;
  ci?: {
    provider?: string | null;
    /** GitHub Actions' id for the workflow run (`GITHUB_RUN_ID`). */
    runId?: string | null;
    pipelineId?: string | null;
    buildNumber?: string | null;
    /** The build's page (Jenkins' `BUILD_URL`). */
    buildUrl?: string | null;
    /** The CI's own repository, `owner/repo` (GitHub Actions, Bitbucket Pipelines). */
    repository?: string | null;
    /** Which attempt of the build this is, from 1 (`GITHUB_RUN_ATTEMPT`). */
    runAttempt?: string | null;
    /** The job's id in its workflow (`GITHUB_JOB`). */
    job?: string | null;
  } | null;
  /** The suite the run reports (the reporter's `suite` option); read through `runSuite` in `#shared/pr-feedback`. */
  suite?: string | null;
  /** A run `piwi run declare` recorded for a job that failed before its tests: why, as the job said. */
  declared?: { reason?: string | null } | null;
  /** What launched the run (`PIWI_ORIGIN`); read through `runOrigin` in `#shared/run-eligibility`. */
  piwiOrigin?: RunOrigin | null;
  /** The launcher's name for the run (`PIWI_RUN_REF`); read through `runLauncherRef` in `#shared/run-eligibility`. */
  piwiRunRef?: string | null;
  /** The local hub that steers the run (`RunInteractive`), kept as `parseRunInteractive` reads it. */
  piwiInteractive?: RunInteractive | null;
  htmlReport?: {
    projects?: Array<{
      name?: string | null;
      use?: { browserName?: string | null; baseURL?: string | null } | null;
    }>;
  } | null;
}

export type { BrowserConfig, ServerLogEntry, ServerSpanEntry };
