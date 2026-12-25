import type { Serialize, Simplify } from 'nitropack/types';
/**
 * Shared types for API responses and requests
 * These types are used by both the server API and the app frontend
 */

import type { IngestHealth } from '#shared/ingest-health';
import type { StorageQuotaState } from '#shared/storage-quota';
import type { InstanceLimits } from '#shared/operator-limits';
import type {
  FilterDetails,
  KeepSource,
  TestMetadata,
  TestSourceFrame,
  TestStepEventHook,
  WireExecutionResources,
  WireRunError,
} from '#shared/types';
import type { ScmProviderName } from '#shared/scm-urls';
import type { StuckAttempt } from '#shared/stuck-tests';
import type { RunEnvironments } from '#shared/environment-snapshots';
import type { RunPhaseName, TestStop } from '@piwitests/core/wire';
import type { PageDiffSummary, PageDiffHunk } from '#shared/page-diff';
import type { ClusterState } from '#shared/cluster-state';
import type { NextStep } from '#shared/next-step';
import type { HeadlinePart } from '#shared/describe-failure';
import type { PageInteraction } from '#shared/page-interaction';
import type { CallLogFacts } from '#shared/call-log-facts';
import type { IssueFilingFailure, KnownIssueRef } from '#shared/handlers/known-issues';
import type { AccessSummary, InstanceRole } from '#shared/permissions';
export type { TestMetadata, TestSourceFrame };
export type { ClusterState } from '#shared/cluster-state';
export type { NextStep } from '#shared/next-step';

/** One run's occurrence count for a cluster, for the occurrence sparkline. */
export interface OccurrenceSeriesPoint {
  runId: number;
  startedAt: string | Date | null;
  occurrences: number;
}

/**
 * The headline of a cluster's latest occurrence, or of its first one (the stored
 * sample error) when the latest execution carries no error.
 */
export interface ClusterLatestHeadline {
  parts: HeadlinePart[];
  /** A second, shorter fact the headline left out, or null. */
  detail: string | null;
  source: 'latest' | 'first';
  /** The run the occurrence it reads failed in. */
  runId: number;
}

// ============================================================================
// Metadata types
// ============================================================================

/**
 * SCM (source control) metadata attached to a test run
 */
export interface TestRunScmMetadata {
  commit?: string | null;
  branch?: string | null;
  prNumber?: string | number | null;
  author?: string | null;
  commitMessage?: string | null;
}

/**
 * CI metadata attached to a test run
 */
export interface TestRunCiMetadata {
  provider?: string | null;
  buildNumber?: string | null;
  buildUrl?: string | null;
  jobName?: string | null;
  workflow?: string | null;
}

/**
 * Metadata attached to a test run
 */
export interface TestRunMetadata {
  scm?: TestRunScmMetadata;
  ci?: TestRunCiMetadata;
  projectDescription?: string | null;
  relatedIssue?: string | null;
  tags?: string[];
  customData?: Record<string, unknown>;
  /** What ingest left out or rebuilt for the run; absent when it was stored whole. */
  ingestHealth?: IngestHealth;
  [key: string]: unknown;
}

// ============================================================================
// Report types (API responses)
// ============================================================================

/**
 * Report attached to a test run
 */
export interface ReportInfo {
  id: number;
  type: string;
  label: string;
  path: string;
  size?: number | null;
}

// ============================================================================
// Tag types (API responses)
// ============================================================================

/**
 * Tag used to label projects
 */
export interface TagInfo {
  id: number;
  text: string;
  color: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Tags response from API
 */
export interface TagsResponse {
  items: TagInfo[];
}

// ============================================================================
// Marker types (project timeline markers / events)
// ============================================================================

/**
 * A dated timeline marker for a project (deploy, config change, incident, ...).
 */
export interface MarkerInfo {
  id: number;
  projectId: number;
  occurredAt: string | Date;
  label: string;
  description: string | null;
  category: string;
  /** The environment's label as written; null for every environment. */
  environment: string | null;
  /** The environment the label resolves to. */
  environmentId: number | null;
  /** That environment's name, where the list answers it. */
  environmentName?: string | null;
  /** A deploy marker's deployed commit. */
  commit: string | null;
  source: string; // 'manual' | 'auto'
  runId: number | null;
  createdAt: string | Date;
  updatedAt: string | Date;
}

/**
 * Markers response from API
 */
export interface MarkersResponse {
  items: MarkerInfo[];
}

// ============================================================================
// Test function catalog types (recorder codegen matching — see
// packages/core/src/function-match.ts for the deserialized `entry` shape)
// ============================================================================

export interface TestFunctionParam {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object';
  /** For `type: 'object'` — the option bag's own property names, so codegen can emit `{ label: '…' }`. */
  fields?: string[];
}

export interface TestFunctionPatternTarget {
  role?: string | null;
  name?: string | null;
  testId?: string | null;
}

export type TestFunctionStepAction =
  | 'goto'
  | 'click'
  | 'fill'
  | 'check'
  | 'uncheck'
  | 'selectOption'
  | 'press'
  | 'assertVisible';

export interface TestFunctionPatternStep {
  action: TestFunctionStepAction;
  target: TestFunctionPatternTarget;
}

export interface TestFunctionParamSource {
  param: string;
  /** Which field of an `object` param this fills; absent for a scalar param, which takes the value whole. */
  path?: string | null;
  stepIndex: number;
  from: 'text' | 'value' | 'testId';
}

/** The deserialized catalog entry shape — matches `TestFunctionEntry` in `@piwitests/core/function-match`. */
export interface TestFunctionEntryInfo {
  id: number;
  name: string;
  kind: 'page-object-method' | 'helper' | 'fixture';
  module: string;
  receiver: string | null;
  importName: string | null;
  params: TestFunctionParam[];
  urlPattern: string | null;
  steps: TestFunctionPatternStep[];
  paramSources: TestFunctionParamSource[];
}

/** One catalog row as returned by the API — the raw row plus its deserialized `entry`. */
export interface TestFunctionInfo {
  id: number;
  projectId: number;
  name: string;
  kind: string;
  module: string;
  receiver: string | null;
  importName: string | null;
  urlPattern: string | null;
  source: string; // 'manual' | 'scanned' | 'recorded'
  confidence: number;
  createdAt: string | Date;
  updatedAt: string | Date;
  entry: TestFunctionEntryInfo;
}

export interface TestFunctionsResponse {
  items: TestFunctionInfo[];
}

// ============================================================================
// Period and Range types (used for filtering and date range selection)
// ============================================================================

export type Period = '1d' | '7d' | '30d' | '90d' | '1y' | 'daily' | 'weekly' | 'monthly';

export interface Range {
  start: Date;
  end: Date;
}

// ============================================================================
// Project types (API responses)
// ============================================================================

/**
 * Slim project entry for sidebar navigation - returned by GET /api/projects/menu
 */
export interface ProjectMenuItem {
  id: number;
  name: string;
  label: string | null;
}

/**
 * Project with statistics - returned by GET /api/projects
 */
export interface ProjectWithStats {
  id: number;
  name: string;
  label?: string | null;
  description?: string | null;
  tags?: TagInfo[];
  createdAt: Date;
  updatedAt: Date;
  defaultBranch?: string | null;
  /** The runs that set the project's status, `latestRun`; null for every run. */
  statusFilter?: import('#shared/project-run-scope').ProjectRunScope | null;
  /** The default branch the status filter reads, resolved; null when it reads none. */
  statusDefaultBranch?: string | null;
  // Statistics added by API
  /** The latest run in the status filter, lab runs left out. */
  latestRun?: {
    id: number;
    status: string;
    startTime: string | Date;
    duration?: number | null;
    passedTests: number;
    failedTests: number;
    skippedTests: number;
    /** `test.fixme()` skips — a subset of `skippedTests`. */
    fixmeTests?: number;
    didNotRunTests: number;
    /** Results the run's interruption cut short: in none of the other counts, the gap they leave named. */
    interruptedTests?: number;
    flakyTests: number;
    totalTests: number;
    reports?: ReportInfo[];
    avgTestDuration?: number | null;
    p90TestDuration?: number | null;
    metadata: TestRunMetadata;
  } | null;
  totalRuns: number;
  /** When the latest run of any kind started, whatever the status filter. */
  lastRunAt?: string | Date | null;
  totalTestCases: number;
}

/**
 * A single run entry in a project overview (slim, for trend bars)
 */
export interface ProjectOverviewRun {
  id: number;
  status: string;
  passedTests: number;
  failedTests: number;
  flakyTests: number;
  totalTests: number;
  startTime: string | Date;
  duration?: number | null;
  environment?: string | null;
}

/** A run of a project with the fields its run scope reads: what the project page's filters offer and hide. */
export interface ProjectUnscopedRun {
  id: number;
  startTime: string | Date;
  environment: string | null;
  /** The key of the environment `environment` resolves to; null for none. */
  environmentKey: string | null;
  branch: string | null;
  isFullRun: boolean;
  /** The viewer's own run, which the filters never hide. */
  mine?: true;
}

/**
 * Per-project overview with trend data - returned by GET /api/projects/overview
 */
export interface ProjectOverview {
  id: number;
  name: string;
  label: string | null;
  tags: TagInfo[];
  totalFullRuns: number;
  /** The newest of `recentRuns` that ran to its end (passed, failed or timed out); null without one. */
  latestFullRun: {
    id: number;
    status: string;
    startTime: string | Date;
    duration: number | null;
    passedTests: number;
    failedTests: number;
    flakyTests: number;
    totalTests: number;
  } | null;
  recentRuns: ProjectOverviewRun[];
  tendency: 'passing' | 'flaky' | 'failing' | 'unknown';
}

/**
 * One open failure cluster across projects - returned by
 * GET /api/failure-clusters?status=open. Drives the Home "Open failures" card.
 */
export interface OpenFailureCluster {
  id: number;
  projectId: number;
  projectName: string;
  projectLabel: string | null;
  title: string | null;
  signature: string;
  errorType: string | null;
  selector: string | null;
  sampleError: string | null;
  filePath: string | null;
  status: string;
  affectedTests: number;
  occurrences: number;
  firstSeenAt: string | Date | null;
  lastSeenAt: string | Date | null;
  lastSeenRunId: number;
  lastSeenRunStatus: string | null;
  owner: { name: string; source: 'annotation' | 'codeowners' } | null;
  /** Who the cluster is assigned to (name or email); overrides the derived owner. */
  assignee: string | null;
  /** The cluster's known issue, else its newest link the tests did not declare, shown as a chip. */
  issueLink: { url: string; provider: string; key: string | null; status?: string | null } | null;
  /** A one-line cause hint for the row — muted secondary text. */
  topClue: { text: string; strength: 'strong' | 'medium' | 'weak' } | null;
  /** Fix-verification state; `'regressed'` drives the "fix didn't hold" queue and badge. */
  fixVerification: string | null;
  /** The cluster regressed after a fix something identified, not only after its tests passed. */
  fixIdentified: boolean;
  /** A new regression on the project's default branch in the last-seen run. */
  regressionOnDefault: boolean;
  /** The last-seen run was on the project's default branch — a needs-ticket candidate must be. */
  onDefaultBranch: boolean;
  /** The cluster's known issue still tracks it (not Done, or being reopened) — excluded from needs-ticket. */
  hasKnownIssue: boolean;
  /** Days a cluster may sit untracked on the default branch before needs-ticket lists it. */
  needsTicketAfterDays: number;
  /** Affected tests currently quarantined, and how many are ready for release. */
  quarantinedCount: number;
  quarantineReadyCount: number;
  /** The cluster is part of a pending merge suggestion awaiting a decision. */
  mergeSuggestionPending: boolean;
  /** Snooze state — hidden from queues while snoozed; cleared/marked on wake. */
  snoozedUntil: string | Date | null;
  snoozeMode: string | null;
  /**
   * Seen in developers' own runs (their machine, the desktop app, an editor) and never in CI, in a project that runs in
   * CI: work in progress, which the team's inbox leaves out unless asked.
   */
  seenOnlyLocally: boolean;
  /**
   * Set when the cluster first appeared in a run flagged as an environment
   * incident and has not failed since in a run that counts and is no incident.
   */
  incidentRun: InboxIncidentRun | null;
}

/** The environment-incident run a cluster first appeared in, as the failure inbox groups it. */
export interface InboxIncidentRun {
  runId: number;
  reason: string;
  host: string | null;
  startedAt: string | Date | null;
}

/**
 * Project with test runs - returned by GET /api/projects/[id]
 */
export interface ProjectWithTestRuns {
  id: number;
  name: string;
  label?: string | null;
  description?: string | null;
  color?: string | null;
  tags?: TagInfo[];
  createdAt: Date;
  updatedAt: Date;
  /** The most recent runs, within the run scope the request named. */
  testRuns: TestRunSummary[];
  /** With a run scope: the most recent runs of any scope, with the fields the scope reads. */
  unscopedRuns?: ProjectUnscopedRun[];
  /** With a run scope: the viewer's own most recent runs, in its environments, that `testRuns` does not hold. */
  ownRuns?: TestRunSummary[];
  diagnosisInstructions?: string | null;
  aiLanguage?: string | null;
  /** Whether the project names an SCM credential of its own (`scmCredentialId`). */
  hasScmToken?: boolean;
  /** The SCM credential the project's repository calls carry; null for the instance's. */
  scmCredentialId?: number | null;
  /** The instance's CI server (`PIWI_CI_SERVER_URL`), which an action with no base URL and no credential dispatches to; null unless the caller has `project:manage`. */
  ciServerInstanceUrl?: string | null;
  /** The action inputs a request carrying the instance's CI server credential may send; null unless `ciServerInstanceUrl` is set. */
  ciServerInstanceAllowedInputs?: string[] | null;
  /** The repository the project's SCM calls read: pinned by its first run that names one, or set by a project admin. */
  repositoryUrl?: string | null;
  defaultBranch?: string | null;
  /** The project's setting, else its most common run branch, else `main`: what a run scope reads with no branch picked. */
  effectiveDefaultBranch?: string;
  /** The environment the project's views read by default, as they read the default branch; null for every environment. */
  defaultEnvironmentId?: number | null;
  /** The default environment a run scope reads with no environment picked; null for none, or when it is archived. */
  effectiveDefaultEnvironment?: Pick<import('#shared/environments').EnvironmentRecord, 'id' | 'key' | 'name'> | null;
  openApiUrl?: string | null;
  /** Link to a test in the team's test management tool, `{id}` replaced by the test's external ID. */
  externalIdUrl?: string | null;
  serverProbes?: import('#shared/server-probes').ServerProbeSettings | null;
  /** The project's CI actions (secrets excluded). */
  ciRerun?: import('#shared/ci-actions').CiActionsSettings | null;
  /** True: a quarantined failure turns the run's commit status red. False: the status ignores it. */
  quarantineFailsStatus?: boolean;
  /** True: each gate evaluation also posts the `<statusContext>/gate` commit status. */
  gateStatus?: boolean;
  /** Whether people who may open a live run of the project can watch its workers' pages from the run page. */
  liveView?: boolean;
  /** Whether a signed-in reader of a run nobody shares may ask its developer to share it (Ask to watch). */
  askToWatch?: boolean;
  /** Playwright locators of the elements the live view paints over in each image, beside the secret fields. */
  liveViewMasks?: string[] | null;
  /** Whether a CI test that fails while someone with `run:control` watches its worker in full waits at its failure. */
  liveViewHold?: boolean;
  /** How long such a test waits at most, in minutes: 1 to 15. */
  liveViewHoldMinutes?: number;
  /** Whether someone with `run:control` watching a CI worker in full may pause its test, resume and end it. */
  liveViewPause?: boolean;
  /** Test import and bugs folder for specs rendered from bug reports. */
  generatedSpecs?: { testImport?: string | null; bugsFolder?: string | null } | null;
  /** Per-project targets on catalog metrics. */
  targets?: import('#shared/analytics/targets').ProjectTargets | null;
  /** The runs that set the project's status (its latest run in the project list); null for every run. */
  statusFilter?: import('#shared/project-run-scope').ProjectRunScope | null;
  /** The files coverage totals count; null for the default excludes. */
  coverageScope?: import('@piwitests/core/coverage-scope').CoverageScope | null;
  coverageAreas?: import('@piwitests/core/coverage-scope').CoverageArea[] | null;
  /** The patterns that read the issue key and the test case key out of a test's tags; null when both are off. */
  tagKeys?: import('#shared/integrations/tag-keys').TagKeyPatterns | null;
  /** The run variables: the environment variables every run Piwi starts for the project gets. */
  runVariables?: import('@piwitests/core/run-variables').RunVariable[];
  /** Stored per-project capability decisions, for the edit form's overrides. */
  capabilities?: Partial<
    Record<import('#shared/capabilities').CapabilityId, import('#shared/capabilities').ProjectDecision>
  > | null;
}

/**
 * Project details for editing - used in edit forms
 */
export interface ProjectDetails {
  id: number;
  name: string;
  label?: string | null;
  description?: string | null;
  diagnosisInstructions?: string | null;
  /** Whether the project names an SCM credential of its own (`scmCredentialId`). */
  hasScmToken: boolean;
  /** The SCM credential the project's repository calls carry; null for the instance's. */
  scmCredentialId?: number | null;
  /** The instance's CI server (`PIWI_CI_SERVER_URL`), which an action with no base URL and no credential dispatches to; null unless the caller has `project:manage`. */
  ciServerInstanceUrl?: string | null;
  /** The action inputs a request carrying the instance's CI server credential may send; null unless `ciServerInstanceUrl` is set. */
  ciServerInstanceAllowedInputs?: string[] | null;
  defaultBranch?: string | null;
  /** The project's CI actions (secrets excluded). */
  ciRerun?: import('#shared/ci-actions').CiActionsSettings | null;
  /** True: a quarantined failure turns the run's commit status red. False: the status ignores it. */
  quarantineFailsStatus?: boolean;
  /** True: each gate evaluation also posts the `<statusContext>/gate` commit status. */
  gateStatus?: boolean;
  /** Whether people who may open a live run of the project can watch its workers' pages from the run page. */
  liveView?: boolean;
  /** Whether a signed-in reader of a run nobody shares may ask its developer to share it (Ask to watch). */
  askToWatch?: boolean;
  /** Playwright locators of the elements the live view paints over in each image, beside the secret fields. */
  liveViewMasks?: string[] | null;
  /** Whether a CI test that fails while someone with `run:control` watches its worker in full waits at its failure. */
  liveViewHold?: boolean;
  /** How long such a test waits at most, in minutes: 1 to 15. */
  liveViewHoldMinutes?: number;
  /** Whether someone with `run:control` watching a CI worker in full may pause its test, resume and end it. */
  liveViewPause?: boolean;
  /** Test import and bugs folder for specs rendered from bug reports. */
  generatedSpecs?: { testImport?: string | null; bugsFolder?: string | null } | null;
  /** Per-project targets on catalog metrics. */
  targets?: import('#shared/analytics/targets').ProjectTargets | null;
  /** The files coverage totals count; null for the default excludes. */
  coverageScope?: import('@piwitests/core/coverage-scope').CoverageScope | null;
  coverageAreas?: import('@piwitests/core/coverage-scope').CoverageArea[] | null;
  /** The patterns that read the issue key and the test case key out of a test's tags; null when both are off. */
  tagKeys?: import('#shared/integrations/tag-keys').TagKeyPatterns | null;
  /** The run variables: the environment variables every run Piwi starts for the project gets. */
  runVariables?: import('@piwitests/core/run-variables').RunVariable[];
  color?: string | null;
  tags?: TagInfo[];
  /** Stored per-project capability decisions, for the edit form's overrides. */
  capabilities?: Partial<
    Record<import('#shared/capabilities').CapabilityId, import('#shared/capabilities').ProjectDecision>
  > | null;
}

// ============================================================================
// Test Run types (API responses)
// ============================================================================

/**
 * Test run summary (without test cases)
 */
export interface TestRunSummary {
  id: number;
  projectId: number;
  status: string;
  startTime: string | Date;
  duration?: number | null;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  skippedTests: number;
  /** `test.fixme()` skips — a subset of `skippedTests`. */
  fixmeTests?: number;
  didNotRunTests: number;
  /** Results the run's interruption cut short: in none of the other counts, the gap they leave named. */
  interruptedTests?: number;
  flakyTests: number;
  avgTestDuration?: number | null;
  p90TestDuration?: number | null;
  reports?: ReportInfo[];
  browsers?: string[];
  environment?: string | null;
  /** The key of the environment `environment` resolves to; null for none. Set on a project's run lists. */
  environmentKey?: string | null;
  /** The name of the environment `environment` resolves to; null for none. Set on a project's run lists. */
  environmentName?: string | null;
  branch?: string | null;
  label?: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: any | null;
  isFullRun?: boolean;
  filterDetails?: FilterDetails | null;
  /** Set when the run is kept forever: retention never deletes it. */
  keptAt?: string | Date | null;
  keepSource?: KeepSource | null;
  keepReason?: string | null;
  createdAt: Date;
  /** The viewer's own run (`#shared/own-runs`), which the runs lists show whatever the filters say. */
  mine?: true;
}

/**
 * Test run with full details - returned by GET /api/test-runs/[id]
 */
export interface TestRunDetails {
  id: number;
  projectId: number;
  status: string;
  startTime: string | Date;
  /** Distinct endpoints captured for the run — the "Slow endpoints (n)" tab count. */
  networkRequestCount?: number;
  duration?: number | null;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  skippedTests: number;
  didNotRunTests: number;
  flakyTests: number;
  avgTestDuration?: number | null;
  p90TestDuration?: number | null;
  shardTotal?: number | null;
  shardsFinished?: number;
  isFullRun?: boolean;
  /** Tests a pass reuse plan skipped, recorded as reused results; -1 when the run claimed a plan whose reuse could not be recorded. */
  reusedCount?: number;
  /** The pass reuse plan the run executed, from its metadata. */
  planId?: number | null;
  /** A reporter sent what the run cost and left open: the Resources tab has something to show. */
  hasResources?: boolean;
  /** How many of the run's final attempts have a video (the Video tab's count; 0 disables the tab). */
  videoCount?: number;
  /** **Run on my machine** is on for the run's project (`machine-runs`): the instance turned it on, the project did not decline it. */
  machineRuns?: boolean;
  filterDetails?: FilterDetails | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: any | null;
  setupSteps?: SetupStepEvent[] | null;
  /** The errors Playwright reported outside any test: a global setup that threw, a spec that did not load. */
  runErrors?: WireRunError[] | null;
  /** Where the run executed: each shard's runner, each project's browser, each server under test. */
  environments?: RunEnvironments;
  /** The branch the run tested (`resolveRunBranch`); null when the reporter found none. */
  branch?: string | null;
  /** The label the run reported (the reporter's `environment` option or `PIWI_ENVIRONMENT`), as it came. */
  environment?: string | null;
  /** The project's environment the label resolves to, by key or alias; null for none. */
  environmentId?: number | null;
  /** That environment's name; null for none. */
  environmentName?: string | null;
  /** Whether that environment is protected; a copied command never starts on a protected one. */
  environmentProtected?: boolean;
  /** Whether that environment is archived; a copied command never starts on an archived one. */
  environmentArchived?: boolean;
  /** Why the run may not have tested its environment: another label than the one it was started for, a `baseURL` outside its URL patterns. */
  environmentWarnings?: string[];
  /** Whether that environment's application is built from the run's checkout; null for no environment. */
  environmentAppFromCheckout?: boolean | null;
  /** The application's commit a run of a deployed environment ran against: its server's, else its latest deploy marker's. */
  deployedCommit?: {
    commit: string;
    source: 'server' | 'marker';
    origin?: string;
    markerId?: number;
    markerLabel?: string;
    deployedAt?: string | Date;
  } | null;
  label?: string | null;
  playwrightVersion?: string | null;
  reporterVersion?: string | null;
  /** Set when the run is kept forever: retention never deletes it. */
  keptAt?: string | Date | null;
  /** Who asked for the keep: a person, the reporter at ingest, or a release marker. */
  keepSource?: KeepSource | null;
  keepReason?: string | null;
  /** Why part of the run's server coverage is missing, per backend origin (`readRunCoverageGaps` reads it); null when whole. */
  serverCoverageGaps?: unknown;
  /** Display name of the person who kept the run, when one did and still exists. */
  keptByName?: string | null;
  /** What launched the run (`runOrigin`): `request` for a requested run, seen by its requester alone. */
  origin?: string;
  /** The person who asked for a requested run; null for every other run. */
  requesterId?: number | null;
  /** The run that continued this one, shared after it from the same editor window; null for none. */
  continuedInId?: number | null;
  createdAt: Date;
  project?: {
    id: number;
    name: string;
    label?: string | null;
    latestRunId?: number | null;
    latestRunStatus?: string | null;
    /** Link to a test in the team's test management tool, `{id}` replaced by the test's external ID. */
    externalIdUrl?: string | null;
    /** The repository the project's SCM calls read; null until a run names one. */
    repositoryUrl?: string | null;
  };
  reports?: ReportInfo[];
  testCases?: TestCaseResult[];
  suites?: SuiteInfo[];
  storageStats?: {
    totalFiles: number;
    totalSize: number;
    reportSizes: Array<{ label: string; size: number }>;
    testCaseFilesSize: number;
    testCaseFilesCount: number;
  };
  links?: EntityLinkInfo[];
  /** Effective allowlist of glob patterns classifying waits as wasted time. */
  wastedWaitPatterns?: string[];
  /** Nearest timeline marker at or before this run's start (matching env or global), if any. */
  precedingMarker?: MarkerInfo | null;
}

/**
 * Test run for charts and visualization
 */
export interface TestRunForChart {
  id: number;
  projectId?: number;
  projectName?: string;
  projectLabel?: string | null;
  status: string;
  startTime: string | Date;
  passedTests: number;
  failedTests: number;
  skippedTests: number;
  /** `test.fixme()` skips — a subset of `skippedTests`. */
  fixmeTests?: number;
  didNotRunTests: number;
  /** Results the run's interruption cut short: in none of the other counts, the gap they leave named. */
  interruptedTests?: number;
  flakyTests: number;
  totalTests: number;
  duration?: number | null;
  avgTestDuration?: number | null;
  p90TestDuration?: number | null;
  isFullRun?: boolean;
  environment?: string | null;
  branch?: string | null;
  /** The viewer's own run (`#shared/own-runs`), which the recent activity shows whatever the filters say. */
  mine?: true;
}

// ============================================================================
// Performance types
// ============================================================================

/**
 * A single step recorded during test execution
 */
export interface PerformanceStep {
  title: string;
  duration: number;
  category: string;
  /** The step's target (rendered locator or URL), carried separately by newer Playwright. */
  subtitle?: string;
  /** Curated per-step arguments (rendered locator, URL, value, `test.step` author values). */
  params?: Record<string, string | number | boolean>;
  /**
   * The step's error when it failed (undefined when the step passed): its
   * message, and where it was thrown (`file:line:col`) on runs from a recent reporter.
   */
  error?: { message?: string; location?: string };
  /** True when the step failed. */
  failed?: boolean;
  /** True when the test caught the step's error and went on; set by a recent reporter. */
  recovered?: boolean;
  /** Source pointer `file:line:col` (not a code snippet); present on runs from a recent reporter. */
  location?: string;
  /** Absolute start time in ms; present on runs from a recent reporter. Enables per-step timing. */
  startTime?: number;
}

/**
 * A hook/fixture step event with absolute timing, used by WorkersTimeline
 * to render segments alongside the test case bar. A `pause` event is a stop at
 * Piwi's pause bar or in the editor: the call it held as its title.
 */
export interface TestStepEvent {
  title: string;
  /** The step's target (rendered locator or URL), carried separately by newer Playwright. */
  subtitle?: string | null;
  category: 'hook' | 'fixture' | 'test.step' | 'expect' | 'wait' | 'pause';
  startedAt: number;
  duration: number;
  /**
   * `passed` or `failed`; `wasted` for a wait; for a stop, why it stopped: `breakpoint`, `step`, `pause` (asked from
   * the editor), `run-to` or `page-pause`.
   */
  status: string;
  location?: string | null;
  /** The first line of the step's error, when it failed — hook and fixture events only. */
  error?: string | null;
  /** The hooks and fixtures a hook section (`Before Hooks`, `After Hooks`) ran, in order. */
  hooks?: TestStepEventHook[] | null;
}

/**
 * A step of a run outside any test: a phase of the run (`category` `phase`: its global setup, its teardown), a step
 * `piwiStep` names in one (`category` `step`), or a suite-level hook (beforeAll/afterAll) of a worker.
 */
export interface SetupStepEvent extends Omit<TestStepEvent, 'category'> {
  category: TestStepEvent['category'] | 'phase' | 'step';
  /** The worker a hook ran on; null for what ran in Playwright's own process. */
  workerIndex?: number | null;
  /** The phase itself, or the one a named step ran in. */
  phase?: RunPhaseName;
  /** The shard whose Playwright process ran it. */
  shardIndex?: number | null;
}

export interface ServerLogEntry {
  timestamp: number;
  level: string;
  category: string;
  message: string;
  stack?: string;
}

/**
 * A server-side span captured for a request via the `X-Piwi-Trace` header (from
 * a Piwi instrumentation plugin). Mirrors the reporter/plugin `PiwiServerSpan`
 * shape; the root span carries `traceId` and `attrs.http.*`.
 */
export interface ServerSpanEntry {
  id: string;
  parentId?: string;
  name: string;
  kind?: string;
  startMs: number;
  durMs: number;
  status?: string;
  traceId?: string;
  attrs?: Record<string, string | number | boolean>;
}

/**
 * A single network request recorded during test execution (via dashboard fixture)
 */
export interface NetworkRequest {
  method: string;
  url: string;
  status: number;
  duration: number;
  resourceType: string;
  contentType?: string | null;
  startTime?: number;
  serverLogs?: ServerLogEntry[];
  serverTraces?: ServerSpanEntry[];
  /** Why the request failed without a response (`net::ERR_CONNECTION_RESET`); null or absent when it finished. */
  failure?: string | null;
  /** True when no server sent the response: the test's route handler fulfilled it, or a cache or service worker. */
  fulfilled?: boolean | null;
}

/** One frame of the trace-derived full call stack (innermost first). */
export interface TraceStackFrame {
  /** Display path — project-relative when derivable, shortened otherwise. */
  file: string;
  /** Original absolute path from the runner machine, when it differs from `file`. */
  absFile?: string;
  line: number;
  column?: number;
  functionName?: string;
  inProject: boolean;
  /** Window of the embedded source around `line`; null when the trace carries no source for this file. */
  source?: { startLine: number; lines: string[]; totalLines: number } | null;
}

/** `GET /api/test-runs/:id/cases/:caseId/trace-stacks` */
export interface TraceCallStackResponse {
  status: 'ok' | 'no-trace' | 'no-stacks';
  frames?: TraceStackFrame[];
  /** False when the trace was recorded without embedded sources — frames render header-only. */
  hasSources?: boolean;
  /** The action whose stack is shown (normally the failing action), by its protocol name (`Frame.click`). */
  apiName?: string;
  /** The same action as a reader knows it (`Click getByRole('button')`), typed text and secrets hidden. */
  title?: string;
  errorMessage?: string;
}

/** When a page was captured, relative to its action: before it, at its input, after it. */
export type TraceSnapshotPhase = 'before' | 'action' | 'after';

/**
 * What an action of a trace is: a step of the test's own, a hook, a fixture, a call to Playwright's API, an assertion
 * or an attachment.
 */
export type TraceActionKind = 'step' | 'hook' | 'fixture' | 'api' | 'expect' | 'attach';

/** One action of a trace, as the trace model lists it. */
export interface TraceModelAction {
  /**
   * The action's `callId` (`call@13`, `pw:api@44`): stable for a stored trace, whose blob is addressed by content. A
   * library call that ran for a runner action is listed as part of it, under the runner action's id.
   */
  id: string;
  /** The action it ran inside. */
  parentId?: string;
  /** The page it ran in: one of `TraceModel.pages`. */
  pageId?: string;
  /**
   * Its page's address at each moment the trace captured the page's DOM (before it, at its input, after it), its
   * credentials and the trace's secret values hidden.
   */
  urls?: Partial<Record<TraceSnapshotPhase, string>>;
  kind: TraceActionKind;
  /** The action as a reader knows it (`Click getByRole('button')`), typed text and secrets hidden. */
  title: string;
  /** The group Playwright files a runner action under (`configuration`, `route`). */
  group?: string;
  /** Epoch ms. */
  start: number;
  /** Epoch ms; absent for an action the trace never closed. */
  end?: number;
  /** The first line of its error, secrets hidden. */
  error?: string;
  /** Where the test called it, as the trace records it: an absolute path on the machine that ran the test. */
  location?: { file: string; line: number; column: number };
  /**
   * The attachments it made (`testInfo.attach`): their names and types; their bodies are the execution's files, else the
   * trace's own copy (`sha1`).
   */
  attachments?: TraceActionAttachment[];
  /**
   * Where it acted at its input, in viewport pixels: the box of the element it acted on and the point the mouse went
   * to, for an action the trace recorded them for (from Playwright 1.63), with the viewport of its browser context.
   */
  target?: {
    box?: { x: number; y: number; width: number; height: number };
    point?: { x: number; y: number };
    viewport?: { width: number; height: number };
  };
  /**
   * What the trace holds for it: a call log, a stack, and the moments its page was captured at. For `aria` and
   * `screen`, `action` is a capture at its input and `after` one taken after the action besides it.
   */
  has: {
    log: boolean;
    stack: boolean;
    dom: TraceSnapshotPhase[];
    aria: TraceSnapshotPhase[];
    screen: TraceSnapshotPhase[];
  };
  /**
   * When a try of the call did not succeed, epoch ms: each `retrying … action` line of its call log, or each check of
   * an assertion that found another value and tried again, at most 1,000 (its first and last). Absent when it succeeded
   * at its first try, or when the trace records no time for its call log's lines.
   */
  retriedAt?: number[];
}

/**
 * Something that happened in a trace outside an action: a console message or an uncaught error of a page, what the test
 * wrote to stdout or stderr, a dialog or a download a page started, a page opened or closed, a page that navigated (the
 * document request of its main frame).
 */
export interface TraceModelEvent {
  kind:
    | 'console'
    | 'page-error'
    | 'stdout'
    | 'stderr'
    | 'dialog'
    | 'download'
    | 'page-open'
    | 'page-close'
    | 'navigation';
  /** Epoch ms. */
  at: number;
  /**
   * What happened, secrets hidden: a message, what the test wrote, a dialog's message, a download's file name, the
   * address a page navigated to. Empty for a page opened or closed.
   */
  text: string;
  /** A console message's level (`log`, `warning`, `error`). */
  level?: string;
  /** A dialog's type (`alert`, `confirm`, `prompt`, `beforeunload`). */
  dialogType?: string;
  /** Where a download came from, secrets hidden. */
  url?: string;
  /** The page it happened in; absent for what the test wrote. */
  pageId?: string;
  /** The page that opened a page (a popup's opener), for `page-open`. */
  openerPageId?: string;
  /** The status the server answered a navigation with; 0 when the request failed. */
  status?: number;
}

/** What a trace holds, read from the trace alone: its actions, pages and events, without any page or body. */
export interface TraceModel {
  playwrightVersion?: string;
  /** The language the test was written in (`javascript`, `python`, `csharp`, `java`). */
  sdkLanguage?: string;
  /** The attribute `getByTestId` reads. */
  testIdAttribute?: string;
  /** The test's timeout in milliseconds, as the runner recorded it. */
  testTimeout?: number;
  /** Epoch ms of the trace's first and last moment. */
  start: number;
  end: number;
  /** Each browser context the trace recorded: who recorded it, the browser, and its shown options. */
  contexts: Array<{
    origin?: string;
    browser?: string;
    platform?: string;
    title?: string;
    options: Record<string, unknown>;
  }>;
  /**
   * Each page an action ran in, a frame showed or an event named: the first moment the trace names it, the browser
   * context it belongs to (its index in `contexts`), the page that opened it (a popup's opener) and when it was closed
   * (epoch ms).
   */
  pages: Array<{ id: string; firstSeen: number; context?: number; openerId?: string; closed?: number }>;
  actions: TraceModelAction[];
  /** The action that failed the test, when one did. */
  failingActionId?: string;
  events: TraceModelEvent[];
  /** The errors the test raised outside an action's own, first line each, secrets hidden. */
  errors: string[];
  /** How many actions and events the trace holds (the lists stop at 10,000 and 2,000), requests and screencast frames. */
  counts: { actions: number; events: number; requests: number; frames: number };
  /** What the trace was recorded without. */
  missing: Array<'snapshots' | 'screenshots' | 'sources' | 'aria'>;
}

export interface TraceModelResponse {
  status: 'ok' | 'no-trace';
  model?: TraceModel;
  /** A running test's trace only: why no more of it comes, though the view shows what came. */
  note?: string;
  /** A running test's trace only: how many call log lines it holds, which grow while a call waits. */
  logLines?: number;
}

/** One action's details: its arguments, call log, error and stack, read when the action is selected. */
export interface TraceActionResponse {
  status: 'ok' | 'no-trace' | 'no-action';
  action?: TraceModelAction;
  /** Its arguments, the text it typed and anything shaped like a secret hidden. */
  params?: Record<string, unknown>;
  /** Its call log, secrets hidden. */
  log?: string[];
  /** When the trace recorded each line of `log`, epoch ms, one per line; absent when it recorded no time for one. */
  logAt?: number[];
  /** What its call log says: the element's last state, its retries, what took its pointer events. */
  facts?: CallLogFacts;
  /** Its whole error, secrets hidden. */
  error?: string;
  /**
   * What the call returned, each part of its result as the trace viewer prints it (`value: "Evidence"`,
   * `page: <Page>`), secrets hidden and a long value cut.
   */
  returned?: Record<string, string>;
  /** An assertion's matcher, what it expected and, when it failed, what it received. */
  assertion?: TraceAssertion;
  /** Its stack, each frame with its source when the trace embeds it. */
  stack?: TraceCallStackResponse;
}

/** An assertion of a trace (`expect(locator).toHaveText('Paid')`), as the action's details show it. */
export interface TraceAssertion {
  /** Its matcher (`toHaveText`). */
  matcher?: string;
  /** Whether it was negated (`expect(…).not.toBeVisible()`). */
  negated: boolean;
  /** The element it read, as a Playwright locator. */
  locator?: string;
  /** What it expected, as Playwright printed it; hidden when the element holds a secret. */
  expected?: string;
  /** What it received, when it failed; hidden when the element holds a secret. */
  received?: string;
  /** The timeout it failed after, in milliseconds. */
  timeoutMs?: number;
  /** The message the test gave it (`expect(price, 'the mocked price')`). */
  message?: string;
}

/** An attachment a trace action made: its body is one of the execution's attachments, by name. */
export interface TraceActionAttachment {
  name: string;
  contentType: string;
  /** The body the trace keeps, by its name in the trace (`attachments/<sha1>`); absent when it keeps none. */
  sha1?: string;
}

/** One request from the trace's HAR-like network stream (headers masked server-side). */
export interface TraceNetworkEntry {
  index: number;
  method: string;
  url: string;
  /** HTTP status; <= 0 means the request failed or was aborted before a response. */
  status: number;
  statusText?: string;
  failureText?: string;
  resourceType?: string;
  mimeType?: string;
  requestHeaders: Array<{ name: string; value: string }>;
  responseHeaders: Array<{ name: string; value: string }>;
  requestBodySize?: number;
  responseBodySize?: number;
  transferSize?: number;
  /** Milliseconds relative to the first request in the trace. */
  start: number;
  duration: number;
  timings?: { dns?: number; connect?: number; ssl?: number; send?: number; wait?: number; receive?: number };
  /** True when the request overlaps the failing action's time window. */
  duringFailure: boolean;
  failed: boolean;
  /** Content-addressed name of the stored response body, fetchable via the trace-network-body endpoint. */
  bodySha1?: string | null;
  bodyPreviewable?: boolean;
  /** Masked, capped request post data: the trace's inline text, else the resource it keeps the body in. */
  requestPostData?: string | null;
  /** The page that made it (one of `TraceModel.pages`); absent for a request of the test's API client. */
  pageId?: string;
  /** Made by the test's API client (the `request` fixture, `APIRequestContext`), not by a page. */
  api?: boolean;
  /** What the test's own route did with it: answered it (`route.fulfill`), passed it on, or aborted it. */
  route?: 'fulfilled' | 'continued' | 'aborted';
  /** When it started, as the trace recorded it (ISO 8601). */
  startedDateTime?: string;
  /** A WebSocket's messages, its first `TRACE_SOCKET_MAX_MESSAGES`; `messageCount` says how many it exchanged. */
  messages?: TraceSocketMessage[];
  messageCount?: number;
  /** A WebSocket whose messages were not read: past the trace's first 20, or a messages file over 2 MiB. */
  messagesSkipped?: boolean;
  /** The backend logs and server spans the capture fixtures recorded for it, matched by method, address and start. */
  serverLogs?: ServerLogEntry[];
  serverTraces?: ServerSpanEntry[];
}

/** A message a WebSocket sent or received. */
export interface TraceSocketMessage {
  /** Ms relative to the first request, on the clock of `TraceNetworkEntry.start`. */
  at: number;
  direction: 'sent' | 'received';
  /** Its text, its credentials hidden and cut; absent for a binary message. */
  text?: string;
  /** A binary message's size, in bytes. */
  bytes?: number;
}

/** `GET /api/test-runs/:id/cases/:caseId/trace-network` */
export interface TraceNetworkResponse {
  status: 'ok' | 'no-trace' | 'empty';
  requests?: TraceNetworkEntry[];
  /** Total waterfall span in ms (relative timeline). */
  timelineDuration?: number;
  /** Failing action's window on the same relative timeline, for shading. */
  failingWindow?: { start: number; end: number } | null;
  /**
   * The timeline's zero (its first request) on the clock of the trace model's actions, in ms: a request starts at
   * `origin + start`. Absent when the requests' clock and the actions' cannot be matched.
   */
  origin?: number;
  truncated?: boolean;
  totalBeforeCap?: number;
}

/** `GET /api/test-runs/:id/cases/:caseId/trace-network-body?sha1=` */
export interface TraceBodyResponse {
  status: 'ok' | 'not-found' | 'too-large' | 'unsupported';
  kind?: 'json' | 'text' | 'image';
  /** Masked, capped textual body (kind json/text). */
  content?: string;
  /** Inline image payload (kind image). */
  dataUri?: string;
  mimeType?: string;
  size?: number;
  truncated?: boolean;
}

/** Whether an action carries a snapshot for each phase, per snapshot kind. */
export interface TraceSnapshotAvailability {
  before: boolean;
  after: boolean;
}

/** One action's per-phase aria and screen snapshot availability, for the Screen tab and filmstrip. */
export interface TraceSnapshotStep {
  /** The action's callId — addresses its snapshot files in the resource endpoint. */
  callId: string;
  /** Position of the action in trace order. */
  index: number;
  /** Display title of the step: the action as a reader knows it (`Click getByRole('button')`), typed text hidden. */
  title: string;
  /** True when this is the failing action. */
  failed: boolean;
  /** Start time of the action, in the trace's own timebase. */
  startTime: number;
  aria: TraceSnapshotAvailability;
  screen: TraceSnapshotAvailability;
}

/** `GET /api/test-run-cases/:id/trace-snapshots` */
export interface TraceSnapshotsResponse {
  status: 'ok' | 'no-trace' | 'no-snapshots';
  steps: TraceSnapshotStep[];
  /** The failing action's callId, when the trace recorded one. */
  failingCallId: string | null;
  /** Any step carries an aria / screen snapshot — drives the tab's presence. */
  hasAria: boolean;
  hasScreen: boolean;
  /**
   * Structural diff of the failing action's page *before* it ran against the
   * page *at the failure* (its before-phase aria tree vs its after-phase tree).
   * Null when either phase's aria snapshot is missing.
   */
  pageDiff?: { summary: PageDiffSummary; hunks: PageDiffHunk[] } | null;
  /**
   * The accessibility tree at the failing step, as ARIA text (the failing
   * action's after-phase snapshot, else its before-phase). Surfaced on the
   * failing step in the timeline. Null when the failing step recorded no aria.
   */
  failingAriaText?: string | null;
}

/** One image of a page from the trace's screencast. */
export interface TraceFrame {
  /** When the trace recorded it, in epoch ms (a few ms after the page painted it): the clock of the timeline's `origin`. */
  epochMs: number;
  /** The frame's name in the trace, which `GET /api/test-run-cases/:id/trace-frame?name=` serves. */
  name: string;
  /** The image's size in pixels; 0 when the trace did not record it. */
  width: number;
  height: number;
}

/** One page's screencast, its frames in the order the page painted them. */
export interface TraceFramePage {
  pageId: string;
  frames: TraceFrame[];
}

/** `GET /api/test-run-cases/:id/trace-frames` */
export interface TraceFramesResponse {
  /** `no-frames` when the trace recorded no screencast, or none it can place on the clock. */
  status: 'ok' | 'no-trace' | 'no-frames';
  /** The pages in the order their first frame was recorded, the first `MAX_TRACE_FRAME_PAGES` of them. */
  pages: TraceFramePage[];
  /** How many frames the trace recorded, every page together. */
  total: number;
  /** True when the listed pages are an even sample of their frames, past `MAX_TRACE_FRAMES`; `total` also counts unlisted pages. */
  capped: boolean;
  /**
   * When the test started on the trace's clock, in epoch ms: its test runner's header, else its first browser
   * context's. Null without a trace or a header.
   */
  startEpochMs: number | null;
}

/**
 * Browser performance / web vitals recorded via dashboard fixture
 */
export interface WebVitals {
  navigation?: {
    url: string;
    ttfb: number;
    domInteractive: number;
    domContentLoaded: number;
    loadComplete: number;
    transferSize?: number;
    encodedBodySize?: number;
    decodedBodySize?: number;
  } | null;
  paint?: {
    firstPaint?: number;
    firstContentfulPaint?: number;
  } | null;
  /** Core Web Vitals (Chromium-only; null per metric when unavailable). */
  vitals?: {
    lcp?: number | null;
    cls?: number | null;
    inp?: number | null;
  } | null;
}

/**
 * Page state captured at test end by the reporter fixtures. Storage values and
 * cookie values are never captured — key names, lengths and flags only. Focus,
 * hover and a text selection name elements by element path and never carry a
 * value or the selected text (see `#shared/page-interaction`).
 */
export interface PageState extends PageInteraction {
  url: string;
  hash: string | null;
  /** `history.state` as JSON, capped and token-masked. */
  historyState: string | null;
  localStorage: Array<{ key: string; length: number }>;
  sessionStorage: Array<{ key: string; length: number }>;
  cookies: Array<{
    name: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    sameSite?: string;
    expires?: number;
  }>;
}

/**
 * A single console message captured during test execution (via dashboard fixture)
 */
export interface ConsoleEntry {
  type: string;
  text: string;
  timestamp: number;
  /** `url:line:column`, both 0-based as Playwright places a console message. */
  location?: string | null;
}

/**
 * Grouped endpoint summary returned by GET /api/test-runs/[id]/network-requests
 */
export interface EndpointSummary {
  method: string;
  route: string;
  count: number;
  avgDuration: number;
  maxDuration: number;
  minDuration: number;
  p90Duration: number;
  errorRate: number;
  /** Earliest request start in the group (Unix epoch ms) — null when no capture carried a start time. */
  firstStartTime: number | null;
  /** Latest request start in the group (Unix epoch ms) — null when no capture carried a start time. */
  lastStartTime: number | null;
  testCases: string[];
}

// ============================================================================
// Test Case types (API responses)
// ============================================================================

/**
 * Suite (describe block) info — returned as a flat list alongside test cases,
 * one entry per unique describe path across all files in the run.
 */
export interface SuiteInfo {
  filePath: string;
  suitePath: string[];
  mode: string;
  annotations: Array<{ type: string; description?: string }>;
}

/**
 * One AI-step intent mapping: the natural-language prompt a replayed locator
 * was compiled from (`page.piwiLocator` / a `page.piwiRun` step).
 */
export interface AiStepIntent {
  template: string;
  locator: string;
  kind: 'locator' | 'run';
}

/**
 * Test case result (for a specific test run)
 */
/**
 * One attempt of a test within a run. Every attempt is its own execution row;
 * `executionId` is that sibling row's id (null when the row is not stored,
 * e.g. rows recorded before attempts were kept).
 */
export interface AttemptOutcome {
  retry: number;
  status: string;
  duration: number;
  startedAt: number | null;
  executionId?: number | null;
}

export interface TestCaseResult {
  /** The execution id (a test_runs_cases row): this test case run within this run. */
  executionId: number;
  /** The stable test-case identity, shared across every run of this test. */
  testCaseId: number;
  title: string;
  /** The ID the test has in the team's test management tool (`piwi:id`, or read from its title). */
  externalId?: string | null;
  /** The title without its external ID, when the reporter removed it; `title` stays whole. */
  displayTitle?: string | null;
  filePath?: string;
  suitePath?: string[];
  testAnnotations?: Array<{ type: string; description?: string }> | null;
  /** Tags declared on the test, normalized with `@` stripped. */
  tags?: string[] | null;
  /** Lock names this execution held (best effort; none from blob imports). */
  locks?: string[] | null;
  /** Ownership metadata from `piwi:` annotations. */
  testMeta?: TestMetadata | null;
  status: string;
  duration?: number | null;
  location?: string;
  error?: string | null;
  testSource?: string | null;
  testSourceFrames?: TestSourceFrame[] | null;
  failureClusterId?: number | null;
  retries?: number | null;
  /** On a live run's running attempt: the retries the test is allowed, for "Retry 1 of 2". */
  maxRetries?: number | null;
  /** Playwright's `repeatEachIndex`: which `--repeat-each` repetition this execution belongs to, 0 without repeats. */
  repeatEachIndex?: number;
  /** Per-attempt outcomes, oldest first. */
  attempts?: AttemptOutcome[] | null;
  steps?: PerformanceStep[] | null;
  stepEvents?: TestStepEvent[] | null;
  slowestStep?: string | null;
  slowestStepDuration?: number | null;
  wastedTimeMs?: number | null;
  networkRequests?: NetworkRequest[] | null;
  webVitals?: WebVitals | null;
  /** What the test cost its worker and browser processes, and what it found open or left open. */
  resources?: WireExecutionResources | null;
  /** AI-step usage manifest: replayed artifacts + the prompts their locators compile from. */
  aiUsage?: { entries: string[]; intents?: AiStepIntent[] } | null;
  consoleLogs?: ConsoleEntry[] | null;
  ariaSnapshot?: string | null;
  /** Playwright's `workerIndex`: the worker process, new at every start. */
  workerIndex?: number | null;
  /** The worker's lane (Playwright's `parallelIndex`), shown from 1 as `Worker N`; null from an older reporter. */
  parallelIndex?: number | null;
  shardIndex?: number | null;
  startedAt?: number;
  browser?: {
    projectName?: string;
    browserName?: string | null;
    channel?: string | null;
    viewport?: { width: number; height: number } | null;
  } | null;
  links?: EntityLinkInfo[];
  isNewRegression?: boolean | null;
  isNewFlaky?: boolean | null;
  /** Why a `didnotrun` case never executed; null for tests that ran. */
  didNotRunReason?: DidNotRunReason | null;
  /** Playwright's expected status: `failed` for a `test.fail()` test. */
  expectedStatus?: string | null;
  /** For a `previous-failure` or `dependency-failure` case, the location of the failing test that blocked it. */
  blockedBy?: string | null;
  /** A running test that has run far longer than it usually does (`#shared/stuck-tests`). */
  stuck?: StuckAttempt | null;
  /** Where a running test of a run outside CI stands stopped, as its reporter told it (`test-stopped`); null once it went on. */
  liveStop?: TestStop | null;
}

/** Why a `didnotrun` case never executed — mirrors the reporter's taxonomy. */
export type DidNotRunReason =
  | 'previous-failure'
  | 'dependency-failure'
  | 'global-timeout'
  | 'max-failures'
  | 'interrupted';

/** A lightweight reference to another execution in the same run (cause ↔ effect linking). */
export interface BlockedCaseRef {
  /** `test_runs_cases.id` — deep-links to that execution. */
  id: number;
  title: string;
  location: string;
  status: string;
  /**
   * On the execution that blocked this one: the hook or fixture its failure
   * happened in (a failing `beforeAll` skips the rest of its group), or null.
   */
  failedIn?: import('#shared/step-tree').FailureHookContext | null;
}

/**
 * One affected test case inside a failure group — part of GET /api/test-runs/[id]/failure-groups
 */
export interface FailureGroupCase {
  testRunsCaseId: number;
  testCaseId: number;
  title: string;
  filePath: string;
  retries: number;
  workerIndex: number | null;
  /** The worker's lane (Playwright's `parallelIndex`); null from an older reporter. */
  parallelIndex: number | null;
  shardIndex: number | null;
  passedOnRetry: boolean;
}

/**
 * Failure group summary for a test run — returned by GET /api/test-runs/[id]/failure-groups
 */
export interface FailureGroup {
  clusterId: number;
  signature: string;
  title: string | null;
  errorType: string | null;
  selector: string | null;
  status: string;
  triageNote: string | null;
  caseCount: number;
  isNew: boolean;
  firstSeenRunId: number;
  firstSeenAt: string | null;
  occurrences: number;
  flaky: boolean;
  /** All of the group's tests, two or more, failed on one worker (a lane in its shard), in a run that used several. */
  workerCorrelated: boolean;
  cases: FailureGroupCase[];
  diagnosis: DiagnosisCompact | null;
  /**
   * Present when this group's representative failure has a healable locator —
   * the panel on the cluster page can apply it. `healed` when the recommended
   * locator already passes at that call site in a later run.
   */
  locatorHealing?: { recommended: string; source: string; healed: boolean } | null;
  /** The tracker issue the cluster is known by, when one is linked or was created for it. */
  knownIssue?: KnownIssueRef | null;
}

/**
 * Per-cluster facts a run's test rows show next to a failing execution: the
 * cluster's name, its triage status and the issue it is tracked in.
 */
export type RunClusterMeta = Record<number, { name: string; status: string | null; issue?: KnownIssueRef | null }>;

/**
 * What a landed fix was corroborated against.
 *
 * `diagnosis-verified` is the strong verdict — the change touched the files the
 * diagnosis named. `stopped-failing` only says the tests went green, which is
 * the common and weaker case. `regressed` means the cluster failed again after
 * either: a fix that did not hold when `fixCommit` names one, else a failure
 * that came back.
 */
export type FixVerification = 'stopped-failing' | 'diagnosis-verified' | 'regressed';

/**
 * The resolution a cluster carries once a fix has landed. Every field is null
 * until then, so a cluster nobody has fixed simply omits the whole block.
 */
export interface ClusterResolutionFields {
  fixLandedRunId: number | null;
  fixLandedAt: string | Date | null;
  fixCommit: string | null;
  timeToResolutionMs: number | null;
  fixVerification: FixVerification | null;
  /** The latest run in which every affected test passed at the commit the cluster last failed at: flake evidence, not a fix. */
  flakeEvidenceRunId?: number | null;
}

/**
 * Full failure cluster — returned by GET /api/failure-clusters/[id]
 */
export interface FailureClusterDetail extends ClusterResolutionFields {
  id: number;
  projectId: number;
  fingerprint: string;
  signature: string;
  title: string | null;
  errorType: string | null;
  selector: string | null;
  sampleError: string | null;
  status: string;
  triageNote: string | null;
  firstSeenRunId: number;
  lastSeenRunId: number;
  firstSeenAt: string | Date | null;
  /**
   * For a cluster first seen in a deployed environment: the deploys between the last run of it where one of its tests
   * passed and the run it first failed in, the last one its first failing deploy. Null otherwise.
   */
  firstFailingDeploy?: Serialize<import('#shared/handlers/deployed-changes').FirstFailingDeploy> | null;
  occurrences: number;
  affectedTests: number;
  /** How many of those tests are quarantined, beyond the listed `affectedTestCases` too. */
  quarantinedTests: number;
  lastSeenRunStatus: string | null;
  lastSeenAt: string | Date | null;
  /** The execution in the last-seen run — the cluster's latest occurrence, or null when none loads. */
  latestTestRunsCaseId: number | null;
  /** The test case that latest occurrence belongs to. */
  latestTestCaseId: number | null;
  /** The latest occurrence's headline, the page's heading when it says more than the cluster's name. */
  latestHeadline: ClusterLatestHeadline | null;
  diagnosis: DiagnosisCompact | null;
  project: { id: number; name: string; label: string | null; externalIdUrl?: string | null } | null;
  affectedTestCases: Array<{
    testCaseId: number;
    title: string;
    externalId?: string | null;
    displayTitle?: string | null;
    filePath: string;
    /** The describe blocks around the test, outermost first. */
    suitePath: string[];
    /** The test's `piwi:owner` annotation, when it declares one. */
    owner?: string | null;
    runCount: number;
    recentTestRunsCaseId: number;
    quarantined: boolean;
  }>;
  /** Known-issue links pinned to this cluster (Jira / GitHub issue, etc.). */
  links: EntityLinkInfo[];
  /** How many more issue keys its tests named in their last failing run than were linked. */
  declaredIssuesMore?: number | null;
  /** The cluster's known issue: its tracker link, else a link its tests name. Every surface names this one. */
  knownIssue: KnownIssueRef | null;
  /** An issue filing for this cluster waits on the tracker; the outbox retries it. */
  issueFilingQueued: boolean;
  /** The cluster's newest issue filing failed for good, with the tracker's reason; filing again replaces it. */
  issueFilingFailure: IssueFilingFailure | null;
  /** Effective owner of the cluster's tests: `piwi:owner` annotation or CODEOWNERS. */
  owner: { name: string; source: 'annotation' | 'codeowners' } | null;
  /** Inbox triage: assignee (overrides the owner) and snooze state. */
  assignee: string | null;
  snoozedUntil: string | Date | null;
  snoozeMode: string | null;
  /**
   * The failure goes on: the cluster was last seen in the project's latest finished
   * run or a later one. A Done issue then calls for a new one.
   */
  failureGoesOn: boolean;
  /** One sentence with one verb for the cluster's state, and the control that changes it. */
  clusterState: ClusterState;
  /** Occurrences per run over the project's last 20 runs, oldest first. */
  occurrenceSeries: OccurrenceSeriesPoint[];
  /** The single next step chosen by the policy. */
  nextStep: NextStep;
}

/**
 * Failure cluster summary for a project page — returned by GET /api/projects/[id]/failure-clusters
 */
export interface ProjectFailureCluster extends ClusterResolutionFields {
  id: number;
  fingerprint: string;
  signature: string;
  title: string | null;
  errorType: string | null;
  selector: string | null;
  sampleError: string | null;
  status: string;
  triageNote: string | null;
  firstSeenRunId: number;
  lastSeenRunId: number;
  occurrences: number;
  affectedTests: number;
  lastSeenRunStatus: string | null;
  lastSeenAt: string | Date | null;
  diagnosis: DiagnosisCompact | null;
  /** The cluster's known issue, else its newest link the tests did not declare, shown as a chip. */
  issueLink: { url: string; provider: string; key: string | null; status?: string | null } | null;
  /** Inbox triage — assignee and snooze state. A snoozed open cluster is not failing now. */
  assignee: string | null;
  snoozedUntil: string | Date | null;
  snoozeMode: string | null;
}

/**
 * Test case with statistics - one item of GET /api/projects/[id]/test-cases.
 * Its counts are of runs: one result per run, Playwright project and
 * `--repeat-each` repetition, read from its final attempt. `failedRuns`
 * includes timed-out runs; `status` is the derived category the
 * status filter operates on (flaky wins over the last run's status, timeouts
 * count as failed, `never-run` when the case has no executions). `passRate`
 * is the passed runs over the runs that passed or failed (0..1), null when
 * none did.
 */
export interface TestCaseWithStats {
  id: number;
  filePath: string;
  suitePath: string;
  title: string;
  /** The ID the test has in the team's test management tool. */
  externalId?: string | null;
  /** The title without its external ID, when the reporter removed it. */
  displayTitle?: string | null;
  /** Latest-known tags and `piwi:` metadata declared on the test. */
  tags: string[] | null;
  /** Latest-known lock names declared on the test (best effort). */
  locks: string[] | null;
  owner: string | null;
  priority: string | null;
  feature: string | null;
  link: string | null;
  status: string;
  totalRuns: number;
  passedRuns: number;
  failedRuns: number;
  skippedRuns: number;
  /** Runs skipped by `test.fixme()` — a subset of `skippedRuns`. */
  fixmeRuns?: number;
  didNotRunRuns: number;
  /** Runs the run's interruption cut short: in no outcome and no pass rate. */
  interruptedRuns?: number;
  flakyRuns: number;
  recentFlakyRuns?: number;
  passRate: number | null;
  avgDuration: number | null;
  lastRun: number | null;
  lastStatus: string | null;
  /** Where the test is declared, as its latest execution reported it; null before it ever ran. */
  line: number | null;
  column: number | null;
}

/**
 * Paginated envelope returned by GET /api/projects/[id]/test-cases
 */
export interface TestCasesPage {
  items: TestCaseWithStats[];
  total: number;
  limit: number;
  offset: number;
}

// ============================================================================
// Authentication types
// ============================================================================

/**
 * Authenticated user, as `GET /api/auth/me` and `POST /api/auth/login` return it
 */
export interface AuthUser {
  id: number;
  username: string;
  role: InstanceRole;
  name?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  /** The `v` of the user's profile picture address: its uploaded picture's, else its provider's; null with neither. */
  avatarVersion?: string | null;
  /** Whether the user uploaded a picture, which an upload replaces and Remove deletes. */
  avatarUploaded?: boolean;
  /** The instance role and the project roles held, own and through groups; `can()` in `#shared/permissions` reads it. */
  access: AccessSummary;
}

/**
 * Authentication state
 */
export interface AuthState {
  authenticated: boolean;
  user: AuthUser | null;
  /**
   * The instance requires two-factor sign-in of the signed-in person, who has not turned it on: until they do, their
   * session serves only turning it on (`/two-factor-setup`) and signing out.
   */
  twoFactorSetupRequired?: boolean;
}

// ============================================================================
// API key types
// ============================================================================

/**
 * API key summary (key hash/plaintext is never returned after creation)
 */
export interface ApiKeySummary {
  id: number;
  name: string;
  keyPrefix: string;
  createdAt: Date;
  lastUsedAt?: Date | null;
  expiresAt?: Date | null;
  /** The connection of an MCP client that signed in through OAuth: there is no key value to use. */
  oauth: boolean;
  /** Set for a key the device flow made, which **Connected apps** lists. */
  clientKind?: string | null;
}

/** An app connected through the device flow, from GET /api/users/[id]/connected-apps. */
export interface ConnectedApp {
  /** Its key's id: revoking the key disconnects the app. */
  id: number;
  name: string;
  kind: 'picker' | 'editor' | 'desktop' | 'runner';
  createdAt: Date;
  lastUsedAt: Date | null;
  /**
   * For an app that runs tests: `id`, what a run request names it by, its device, the projects it has a folder for and
   * may still take requests on, when it was last seen, and whether its stream is open now.
   */
  target: {
    id: number;
    platform: string | null;
    version: string | null;
    projectIds: number[];
    lastSeenAt: Date | null;
    online: boolean;
    /** Its key holds `project:read`: the desktop app may compare a test with the team's CI (Compare with team instance). */
    compares: boolean;
  } | null;
}

export interface ConnectedAppsResponse {
  items: ConnectedApp[];
}

/**
 * Response from GET /api/users/[id]/api-keys
 */
export interface ApiKeysResponse {
  items: ApiKeySummary[];
}

/**
 * Response from POST /api/users/[id]/api-keys – key is shown ONCE
 */
export interface CreateApiKeyResponse {
  key: string;
  prefix: string;
  name: string;
}

// ============================================================================
// Admin types
// ============================================================================

/**
 * Storage statistics returned by GET /api/admin/stats
 */
export interface AdminStats {
  totalProjects: number;
  totalRuns: number;
  totalTestCases: number;
  totalRunsCases: number;
  totalFiles: number;
  totalFileSize: number;
  /** Where the database lives: a resolved SQLite file path, or a label for PostgreSQL. */
  databaseLocation: string;
  /** Where files live: a resolved local storage path, or a label for S3. */
  storageLocation: string;
}

/**
 * The evidence families a stored file belongs to, for the storage dashboard.
 * Trace bytes fold in the deduplicated blobs and their shared trace resources.
 */
export type StorageKind = 'trace' | 'screenshot' | 'video' | 'report' | 'attachment' | 'visual-diff';

/** Storage consumed by one evidence family. */
export interface StorageKindUsage {
  kind: StorageKind;
  bytes: number;
  files: number;
}

/** Storage consumed by one project. */
export interface StorageProjectUsage {
  projectId: number;
  name: string;
  label: string | null;
  bytes: number;
  files: number;
}

/** One time bucket in the storage-growth series. */
export interface StorageTimeBucket {
  /** Bucket start, ISO `YYYY-MM-DD` (UTC). */
  date: string;
  /** Bytes first stored within this bucket. */
  bytes: number;
  /** Running total of stored bytes through the end of this bucket. */
  cumulativeBytes: number;
}

/** The computed part of the storage analysis (shared by server + demo). */
export interface StorageAnalysisData {
  /** True physical footprint: non-deduplicated files + trace blobs + trace resources. */
  totalBytes: number;
  /** Number of `files` rows (logical evidence files). */
  totalFiles: number;
  /** Projects that hold any stored bytes. */
  projectCount: number;
  /** Usage per evidence family, largest first. */
  byKind: StorageKindUsage[];
  /** Usage per project, largest first. */
  byProject: StorageProjectUsage[];
  /** Storage growth over the lifetime of the retained data. */
  overTime: StorageTimeBucket[];
  /** Width of each `overTime` bucket, in days. */
  bucketDays: number;
  /**
   * Runs kept forever (never pruned by retention) and the files they hold.
   * `bytes` counts their own files only — a deduplicated trace is shared, so
   * it is not attributed to any one run.
   */
  kept: { runs: number; files: number; bytes: number };
  /** When the analysis was computed (ISO). */
  generatedAt: string;
}

/**
 * Storage analysis returned by GET /api/admin/storage — the computed breakdown
 * plus the physical location labels, the quota, the limits and the database space.
 */
export interface StorageAnalysis extends StorageAnalysisData {
  /** Where the database lives: a resolved SQLite file path, or a label for PostgreSQL. */
  databaseLocation: string;
  /** Where files live: a resolved local storage path, or a label for S3. */
  storageLocation: string;
  /**
   * The storage quota (`PIWI_STORAGE_QUOTA_BYTES`) against the bytes it counts (`totalBytes` and the results of runs),
   * and what it refuses; null without one.
   */
  quota: StorageQuotaState | null;
  /** The limits that apply, each with where it comes from: its variable, the operator or the default. */
  limits: InstanceLimits;
  /** The SQLite database's size and free pages, the demo's in-browser one included; null on PostgreSQL. */
  database: DatabaseSpace | null;
}

/** GET /api/admin/storage/size-on-disk: the local storage folder measured on disk. */
export interface StorageSizeOnDisk {
  /** Bytes under the folder, more than `totalBytes` when untracked files linger; null for a remote store (S3). */
  storageSizeOnDisk: number | null;
  /** When the measure ended (ISO): it answers for 5 minutes unless asked afresh. Null for a remote store. */
  measuredAt: string | null;
}

/** A SQLite database's size and the part of it that holds no data. */
export interface DatabaseSpace {
  /** The bytes of the database's pages: the file's size once its write-ahead log is checkpointed. */
  fileBytes: number;
  /** The bytes of the pages that hold no data, which a full `VACUUM` gives back to the filesystem. */
  freeBytes: number;
  /** How the database gives free pages back by itself: never, at each commit, or in steps (`reclaimSpace`). */
  autoVacuum: 'none' | 'full' | 'incremental';
}

/** Returned by POST /api/admin/database/compact: the database once compacted, and how many bytes smaller it is. */
export interface DatabaseCompaction {
  freedBytes: number;
  database: DatabaseSpace;
}

// ============================================================================
// Performance API response types
// ============================================================================

/**
 * Performance trend data point - returned by GET /api/projects/[id]/performance
 */
export interface PerformanceTrendPoint {
  id: number;
  startTime: string | Date;
  duration?: number | null;
  avgTestDuration?: number | null;
  p90TestDuration?: number | null;
  /** How long the run's global setup took, in milliseconds; null when the run does not name it. A shard's longest. */
  setupDuration?: number | null;
  /** How long its global teardown took, likewise. */
  teardownDuration?: number | null;
  status: string;
  totalTests: number;
  commit?: string | null;
  branch?: string | null;
  isFullRun?: boolean;
}

/**
 * Test case history point - returned by GET /api/test-cases/[id]/history
 */
export interface TestCaseHistoryPoint {
  id: number;
  runId: number;
  status: string;
  duration: number | null;
  error: string | null;
  retries: number | null;
  /** Passed after an earlier attempt of its result failed or timed out (`passed_after_failure`). */
  passedAfterFailure: boolean;
  /** Per-attempt outcomes, oldest first. */
  attempts?: AttemptOutcome[] | null;
  /** The Playwright project of the attempt. */
  browserName?: string | null;
  /** The `--repeat-each` repetition of the attempt. */
  repeatEachIndex?: number | null;
  startTime: string | Date;
  runStatus: string;
  /** The project's environment the run's label resolves to; null for none. */
  environmentId?: number | null;
}

/**
 * Trace file attached to a test case result
 */
export interface TraceInfo {
  id: number;
  filePath: string;
  createdAt: Date;
  size?: number | null;
}

/**
 * Attachment file (screenshot, video, custom) attached to a test case result
 */
export interface AttachmentInfo {
  id: number;
  name: string | null;
  contentType: string | null;
  path: string;
  size: number | null;
}

/**
 * Slow test entry - returned by GET /api/projects/[id]/slow-tests
 */
export interface SlowTest {
  id: number;
  title: string;
  filePath: string;
  avgDuration: number;
  maxDuration: number;
  minDuration: number;
  runCount: number;
  trend: 'faster' | 'slower' | 'stable';
  latestDuration: number;
}

// ============================================================================
// AI Diagnosis types (Pillar 4)
// ============================================================================

/**
 * Compact diagnosis summary — inlined in failure-groups and failure-clusters responses
 */
export interface DiagnosisCompact {
  status: string;
  category: string | null;
  confidence: string | null;
  summary: string | null;
  /** `agent` when an agent wrote it; otherwise the AI provider. */
  provider?: string | null;
}

/**
 * One rendered evidence section of the AI diagnosis context (a lens over what
 * will be sent to the model). Shared by the context modal, the cluster diagnosis
 * store and the demo context builder.
 */
export interface ContextSection {
  id: string;
  title: string;
  chars: number;
  truncated: boolean;
  markdown: string;
  items?: number;
}

/**
 * SCM coverage metadata returned alongside the diagnosis context preview.
 * null means the regression context block was never reached (DB error or no lastSeenRun).
 */
export interface DiagnosisContextCoverage {
  scm: {
    hasLastGreen: boolean;
    hasCommitRange: boolean;
    /** Set when the user manually overrode the baseline commit SHA */
    baseCommitUsed: string | null;
    provider: ScmProviderName | null;
    commitsCount: number;
    filesCount: number;
    patchedFilesCount: number;
    patchesOmitted: boolean;
    patchesTruncated: boolean;
    /** true when the host listed only the range's first changed files. */
    filesTruncated?: boolean;
    /** How many files the range changed in all, when the host says and listed fewer. */
    totalChangedFiles?: number | null;
    /** true when the host listed only the range's newest commits. */
    commitsTruncated?: boolean;
    /** What established the baseline commit: project-wide green run, per-test last-pass, or manual override. */
    baselineKind?: 'run-green' | 'test-green' | 'manual';
    /** Error message when the SCM diff fetch failed. */
    error?: string | null;
    /** The repository the runs point at, when they record one. */
    repositoryUrl?: string | null;
    /** The commit range compared, as short SHAs, when both ends are known. */
    range?: { from: string; to: string } | null;
    /** The range on the Git host's own compare page, when the host is one Piwi knows. */
    compareUrl?: string | null;
    /** The local command that lists the range. */
    gitCommand?: string | null;
    /** Whether a repository access token is set for the project or the instance. */
    hasToken?: boolean;
    /** The commits were read with git in the folder the desktop app links to the project, not from the host. */
    localGit?: boolean;
  } | null;
  /** True when the last passing run is newer than the cluster's lastSeen — test may already be fixed. */
  alreadyGreen?: boolean;
  /** Locator healing alternatives for the failing locator. null when not a locator failure or no snapshot data. */
  locatorHealing?: {
    source: import('#shared/locator-healing.types').LocatorHealingSource;
    alternativesCount: number;
  } | null;
  /** Full source files fetched to ground the diagnosis (suspect changed files + test imports). */
  sourceFiles?: {
    count: number;
    /** Repo-relative paths of the fetched files. */
    paths: string[];
    /** true when at least one file was truncated to the size cap. */
    truncated: boolean;
  } | null;
  /** Environment diff vs the last passing execution. null when no passing baseline exists. */
  environmentDiff?: {
    changedKeys: number;
    baselineRunId: number | null;
  } | null;
  /** Visual screenshot diff vs the last passing execution. null when no comparable screenshots exist. */
  visualDiff?: {
    changedPixelRatio: number;
    dimensionMismatch: boolean;
  } | null;
  /** Failure-time DOM snapshot rendered from the stored trace. null when no trace or no snapshot. */
  domSnapshot?: {
    chars: number;
    snapshotName?: string;
  } | null;
  /** Full call stack of the failing action from the trace's stacks index. null when no trace/stacks. */
  traceCallStack?: {
    frames: number;
    framesWithSource: number;
  } | null;
  /** Network activity parsed from the trace's HAR-like stream. null when no trace or no entries. */
  traceNetwork?: {
    requests: number;
    failed: number;
  } | null;
  /** App state (URL/storage keys/cookie flags) at test end. null when not captured. */
  appState?: {
    hasBaseline: boolean;
  } | null;
  /**
   * The changed lines the failing tests executed (suspect lines) the context carried: how many suspects it
   * listed, of how many changed lines and how many of them the failing tests executed at line granularity.
   * null when the cluster has none to join (no coverage, no diff).
   */
  suspectLines?: {
    suspects: number;
    changedLines: number;
    executedLines: number;
  } | null;
  /**
   * The environment the failing run tested: its name, whether it is built from the checkout, and for a deployed one
   * its deployed commit and the deploy markers listed. null for a run with no environment.
   */
  environmentUnderTest?: import('#shared/handlers/environment-context').EnvironmentContextCoverage | null;
  /**
   * The code the execution ran that the test's last passing execution with coverage did not, and the reverse:
   * the baseline execution and the counts the context carried. null when there is nothing to compare.
   */
  coverageDivergence?: {
    baselineExecutionId: number;
    filesOnlyHere: number;
    linesOnlyHere: number;
    filesOnlyBaseline: number;
    linesOnlyBaseline: number;
  } | null;
  /** Sections where data is not applicable (with reason), keyed by section id. Absent in coverage means "no data". */
  notApplicable?: Record<string, string>;
}

// Suspect lines: `GET /api/test-run-cases/:id/suspect-lines` and `GET /api/failure-clusters/:id/suspect-lines`.
// The shapes live in `#shared/suspect-lines`, shared with the server, the demo mirror and the fix plan.
export type { ClusterSuspectLinesAnswer } from '#shared/suspect-lines';

/**
 * A commit as returned by the failure-cluster commit-list endpoints and rendered
 * by the commit picker / browser. Shared so those components don't each redeclare it.
 */
export interface CommitListItem {
  sha: string;
  shortSha: string;
  message: string;
  author: string;
  date: string;
}

/**
 * Changed file returned in SCM diff — mirrors ScmProvider.ChangedFile
 */
export interface ScmChangedFile {
  filename: string;
  /** The file's path before a rename, where the host gives it. */
  previousFilename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  /** The git blob id of the file at the head commit, where the host gives it. */
  blob?: string;
}

/**
 * Structured SCM changes returned alongside the context preview
 */
export interface ScmChanges {
  commits: { sha: string; message: string }[];
  files: ScmChangedFile[];
  patchesOmitted?: boolean;
  /** true when the host listed only the first changed files. */
  filesTruncated?: boolean;
  /** How many files changed in all, when the host says and listed fewer. */
  totalChangedFiles?: number;
  /** true when the host listed only the newest commits. */
  commitsTruncated?: boolean;
}

/**
 * Supported AI provider identifiers.
 * - `anthropic` — the Anthropic API (needs an API key).
 * - `openai` — any OpenAI-compatible HTTP endpoint (OpenAI, OpenRouter, Groq, Ollama, LM Studio, …).
 * - `claude-cli` — the locally-installed `claude` CLI (Claude Code), in the desktop app or on a
 *   server with `PIWI_CLAUDE_CLI_PATH` set. The server shells out to `claude -p`, so authentication
 *   is the CLI's own: a Claude subscription in the desktop app only, an API key or a cloud provider
 *   anywhere.
 */
export type AiProvider = 'anthropic' | 'openai' | 'claude-cli' | 'codex-cli' | 'deepseek-cli';

/** Local Codex CLI health, ChatGPT authentication and usage since server startup. */
export interface CodexCliStatus {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  loggedIn: boolean;
  authMethod: string | null;
  error: string | null;
  usage: {
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadInputTokens: number;
    since: string | null;
  };
}

/**
 * Health + authentication state of the local `claude` CLI, returned by
 * GET /api/ai/claude-cli/status.
 */
export interface ClaudeCliStatus {
  /** True inside the desktop app, the only place a Claude subscription sign-in may run. */
  desktop: boolean;
  /** True when the `claude` binary was found and is runnable. */
  available: boolean;
  /** Resolved absolute path to the binary, when found. */
  binaryPath: string | null;
  /** CLI version string (e.g. "2.1.270"), when detectable. */
  version: string | null;
  /** True when `claude auth status` reports a signed-in account. */
  loggedIn: boolean;
  /** How the CLI is authenticated: "claude.ai" (a Claude subscription), "oauth_token" (a token), "api_key", "api_key_helper", "third_party" (a cloud provider). */
  authMethod: string | null;
  /** The API provider the CLI talks to: "firstParty", "bedrock", "vertex", "foundry". */
  apiProvider: string | null;
  /** Signed in with an API key, a gateway token or a cloud provider, never a Claude subscription: what a server needs. */
  apiCredentials: boolean;
  /** A human-readable problem when the CLI is missing, not signed in, or signed in a way this server may not use. */
  error: string | null;
  /** Running usage totals since the server started (live, not persisted). */
  usage: ClaudeCliUsageTotals;
}

/** In-memory usage tally for CLI calls since the server started. Resets on restart. */
export interface ClaudeCliUsageTotals {
  calls: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  /** ISO timestamp the tally started (server start / first call). */
  since: string | null;
}

/**
 * Model metadata returned by the provider's models endpoint.
 * Shared between the server models endpoint and frontend model picker UI.
 */
export interface ModelInfo {
  id: string;
  label?: string;
  ownedBy?: string;
  contextLength?: number;
  maxTokens?: number;
  description?: string;
  pricing?: { prompt?: string; completion?: string };
  modalities?: string[];
}

/**
 * The distinct model "slots" Piwi can call. Each role has its own complete
 * provider configuration (or reuses another role's credentials):
 * - `diagnosis`  — the main model that writes the final diagnosis (required root)
 * - `research`   — optional cheaper/faster pre-analysis pass (two-stage diagnosis)
 * - `embedding`  — optional embeddings model for semantic failure clustering
 * - `assistant`  — optional model the in-app assistant answers with; the diagnosis model when unset
 */
export type AiModelRole = 'diagnosis' | 'research' | 'embedding' | 'assistant';

/** A fully-resolved provider config for a single role (server-side; holds the raw key). */
export interface ResolvedAiRole {
  provider: AiProvider;
  /**
   * The key: once `openAiKeys` opened the role's credential for a call, or a key the setting still holds because it
   * could not be moved to a credential; empty otherwise.
   */
  apiKey: string;
  /** The `ai` credential the role's key is in; absent or null for a local CLI or a key not moved to the store. */
  credentialId?: number | null;
  /** Why the credential refused to open, which a call with the role throws. */
  refusal?: string;
  model: string;
  baseUrl: string | null;
  /** OpenAI-compat only: sampling temperature. Omitted from the request when null (provider default applies) — reasoning models (o1/o3/GPT-5-class) reject any explicit value. */
  temperature: number | null;
}

/**
 * Runtime AI configuration — built from env vars or DB settings.
 * Contains the raw API key; never sent to the client.
 * AiSettings is the client-facing equivalent (hasApiKey + envManaged instead).
 *
 * The top-level `provider`/`apiKey`/`model`/`baseUrl` fields mirror the
 * `diagnosis` role for back-compat with callers that take an AiConfig directly.
 */
export interface AiConfig {
  provider: AiProvider;
  apiKey: string;
  /** The diagnosis role's credential, and why it refused to open (see `ResolvedAiRole`). */
  credentialId?: number | null;
  refusal?: string;
  model: string;
  baseUrl: string | null;
  temperature: number | null;
  autoDiagnose: boolean;
  source: 'env' | 'settings';
  /** Per-role resolved configs. `diagnosis` is always present; others are null when unconfigured. */
  roles: {
    diagnosis: ResolvedAiRole;
    research: ResolvedAiRole | null;
    embedding: ResolvedAiRole | null;
    assistant: ResolvedAiRole | null;
  };
}

/**
 * AI status — returned by GET /api/ai/status
 */
export interface AiStatus {
  configured: boolean;
  provider?: AiProvider | null;
  model?: string | null;
  autoDiagnose?: boolean;
  source?: string | null;
}

/**
 * Client-facing config for one model role (no raw secret — only `hasApiKey`).
 * A role with `reuse` set inherits its provider/key/baseUrl from another role.
 */
export interface AiRoleSettings {
  provider: AiProvider | null;
  model: string | null;
  baseUrl: string | null;
  reuse: AiModelRole | null;
  hasApiKey: boolean;
  /** The `ai` credential the role's key is in (Settings → Credentials); absent or null when none. */
  credentialId?: number | null;
  /** OpenAI-compat only: sampling temperature override, or null for the provider default. */
  temperature: number | null;
}

/**
 * AI settings — returned by GET /api/settings/ai.
 * Each model role carries a complete (or reused) provider config.
 */
export interface AiSettings {
  roles: {
    diagnosis: AiRoleSettings | null;
    research: AiRoleSettings | null;
    embedding: AiRoleSettings | null;
    assistant: AiRoleSettings | null;
  };
  autoDiagnose: boolean;
  /** Whether the instance has an SCM credential: `scmCredentialIds` is not empty. */
  hasScmToken: boolean;
  /** The instance's SCM credentials, which a project's repository calls carry when the project names none. */
  scmCredentialIds: number[];
  envManaged: boolean;
  customInstructions: string | null;
  /** The AI response language ("French", "Japanese", …); null keeps English prose. */
  language: string | null;
  /** True when the language is fixed by `PIWI_AI_LANGUAGE` (rendered locked). */
  languageEnvManaged: boolean;
  /** False when `PIWI_SECRET_KEY` is unset, so an API key cannot be saved. */
  canStoreSecrets: boolean;
  /** True when this server may run the local Claude Code CLI: the desktop app, or `PIWI_CLAUDE_CLI_PATH` set. */
  claudeCliAvailable: boolean;
  /** Whether this server is allowed to run the local Codex CLI. */
  codexCliAvailable: boolean;
  /** Whether this server may run official DeepSeek Harness. */
  deepseekCliAvailable: boolean;
}

// ============================================================================
// AI Settings request body types
// ============================================================================

/**
 * One role config as submitted by the client (apiKey is plaintext or omitted).
 */
export interface AiRoleConfigInput {
  provider?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  /** A key typed for the role: it creates the role's credential, or rotates the one it names; null or '' removes the role's. */
  apiKey?: string | null;
  /** An `ai` credential to name instead (Settings → Credentials); null removes the role's. */
  credentialId?: number | null;
  reuse?: AiModelRole | null;
  /** OpenAI-compat only: sampling temperature override, or null/omitted for the provider default. */
  temperature?: number | null;
}

/**
 * Request body for PUT /api/settings/ai
 */
export interface SaveAiSettingsBody {
  roles?: Partial<Record<AiModelRole, AiRoleConfigInput | null>> | null;
  autoDiagnose?: boolean;
  customInstructions?: string | null;
  /** The instance's SCM credentials (`credentials.id`, source control, shared with all projects); empty clears them. */
  scmCredentialIds?: number[] | null;
  /** The instance-wide AI response language; ignored when env-managed. */
  language?: string | null;
}

/**
 * Aggregated AI token usage for one provider + model pair.
 */
export interface AiUsageModelRow {
  provider: string | null;
  model: string;
  diagnoses: number;
  failed: number;
  /** Assistant answers (turns), counted apart from diagnoses; their tokens are in `inputTokens` and `outputTokens`. */
  assistantTurns: number;
  inputTokens: number;
  outputTokens: number;
  avgDurationMs: number | null;
  /** Completed diagnoses rated helpful, and rated at all (helpful or unhelpful). */
  helpful: number;
  rated: number;
  /** Suggested patches checked against the source files, and those that apply. */
  patchesChecked: number;
  patchesApplying: number;
  /** Diagnoses a fix confirmed in the window (it changed the diagnosed files), and those whose cause failed again. */
  verified: number;
  regressed: number;
}

/**
 * AI usage summary — returned by GET /api/settings/ai/usage
 */
export interface AiUsageSummary {
  days: number;
  /** The fewest ratings a helpful share is given over. */
  minRatings: number;
  totals: { diagnoses: number; assistantTurns: number; inputTokens: number; outputTokens: number };
  byModel: AiUsageModelRow[];
}

// ============================================================================
// Entity Link types (A.4)
// ============================================================================

/**
 * Entity link — attach an external URL to a run, test-case run, or test case.
 * API response type, mirrors the DB row minus internal-only fields.
 */
export interface EntityLinkInfo {
  id: number;
  testRunId?: number | null;
  testRunsCaseId?: number | null;
  testCaseId?: number | null;
  url: string;
  provider: string;
  key?: string | null;
  title?: string | null;
  statusText?: string | null;
  statusColor?: string | null;
  unfurledAt?: string | Date | null;
  /** The connection that can read/write this record, when Piwi owns it. */
  connectionId?: number | null;
  externalId?: string | null;
  /** Who put the link there: `pinned` by a person, `created` by Piwi, `annotation` from the test's `piwi:issue`, `tag` from a test's tag, etc. */
  origin?: string | null;
  /** What the link was read with; a link from the tests names the test and, for a tag, the tag (with its `@`). */
  metadata?: { source?: { testCaseId?: number | null; tag?: string | null } | null } | null;
  createdBy?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================================================
// Flaky tests types (Pillar 3)
// ============================================================================

/**
 * Flaky test entry — returned by GET /api/projects/[id]/flaky-tests
 */
export interface FlakyTest {
  testCaseId: number;
  latestRunsCaseId: number;
  title: string;
  /** The ID the test has in the team's test management tool. */
  externalId?: string | null;
  /** The title without its external ID, when the reporter removed it. */
  displayTitle?: string | null;
  filePath: string;
  totalRuns: number;
  failedRuns: number;
  retryPassRuns: number;
  alternations: number;
  failureRate: number;
  score: number;
  lastFlakeAt: string | Date | null;
  rootCause: string | null;
  /** Tags declared on the test, `@` stripped. */
  tags?: string[] | null;
  /** Effective owner — the `piwi:owner` annotation, else CODEOWNERS. */
  owner?: string | null;
  /** Which of the two the owner came from, or null when nothing owns it. */
  ownerSource?: 'annotation' | 'codeowners' | null;
  priority?: string | null;
  impact: number;
  wastedCiMinutes: number;
  avgFailedDurationMs: number;
}

/** A flaky test a Flake Lab verified fix took off the ranking, until it retry-passes again. */
export interface VerifiedFixedFlakyTest {
  testCaseId: number;
  title: string;
  filePath: string;
  retryPassRuns: number;
  lastFlakeAt: string | Date | null;
  verifiedFix: {
    testCaseId: number;
    experimentId: number;
    commit: string | null;
    verifiedAt: string;
    flakedAgainAt: string | null;
  };
}

/** A page diff between a failing execution and its last green sample. */
export interface PageDiff {
  status: 'ok' | 'no-failure-snapshot' | 'no-green-sample' | 'not-applicable' | 'not-found';
  baseline?: {
    executionId: number;
    runId: number;
    at: number | null;
    commit: string | null;
    branch: string | null;
    environment: string | null;
  };
  baselineNote?: string | null;
  summary?: import('#shared/page-diff').PageDiffSummary;
  hunks?: import('#shared/page-diff').PageDiffHunk[];
}

/**
 * The JSON response type of a server route handler, as the client receives it
 * (dates serialized to strings): `ApiResponse<typeof import('~~/server/api/version.get').default>`.
 * The app's `$fetch` and `useFetch` carry no route map (see the `types:extend`
 * hook in `nuxt.config.ts`), so a call site names its response type, with this
 * helper or with a type from this file.
 */
export type ApiResponse<H extends (...args: any[]) => unknown> = Simplify<Serialize<Awaited<ReturnType<H>>>>;
