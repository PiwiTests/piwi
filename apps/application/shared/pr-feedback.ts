/**
 * Pull-request feedback — settings, and the pure builders that turn a finished
 * run into the comment body and commit-status text posted back to the SCM.
 *
 * Everything here is dependency-free and side-effect-free so both the server
 * and the unit tests can build the exact bytes that get posted. The pieces that
 * talk to GitHub / GitLab live in `server/utils/scm/`.
 */

import type { GatePolicy } from '@piwitests/core/gate';
import type { WireResourceFinding } from '#shared/types';
import { findingView } from '#shared/resource-copy';
import { lineRangesText, unreachedLinesText, type ChangedLines, type PatchCoverage } from '#shared/patch-coverage';
import type { ChangeReach, NotCountedChanges } from '#shared/handlers/change-coverage';
import { coveragePercent } from '#shared/coverage-combine';
import { durationShort } from '#shared/relative-time';
import { literalMarkdown, markdownLinkTarget } from '#shared/markdown-text';
import { safeHttpUrl } from '#shared/utils/safe-url';

/** `app_settings` key holding the resolved `PrFeedbackSettings`. */
export const PR_FEEDBACK_KEY = 'pr_feedback';

/**
 * The marker of a pull-request comment that names neither its project nor its
 * suite: an HTML comment, so it renders as nothing. A run without a suite
 * adopts a comment carrying it, which then takes the run's own marker
 * ({@link prCommentMarker}).
 */
export const PR_COMMENT_MARKER = '<!-- piwi-dashboard:run-summary -->';

/** A marker's value written so that it ends neither an HTML comment nor a Markdown link title. */
function markerToken(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*~]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Marks the comment a project's runs of one suite own on a pull request, so a
 * run updates its previous comment instead of appending one to every push,
 * and the comments of two projects or two suites on one pull request keep
 * apart. Matched on edit: only a comment carrying it is ever edited.
 */
export function prCommentMarker(projectId: number, suite: string | null): string {
  return `<!-- piwi-dashboard:run-summary project=${projectId}${suite ? ` suite=${markerToken(suite)}` : ''} -->`;
}

/** The longest suite name a run keeps. */
export const MAX_SUITE_LENGTH = 100;

/**
 * The suite a run reports (`metadata.suite`, the reporter's `suite` option),
 * on one line and at most {@link MAX_SUITE_LENGTH} characters, or null for
 * none.
 */
export function runSuite(metadata: unknown): string | null {
  const raw = (metadata as { suite?: unknown } | null)?.suite;
  if (typeof raw !== 'string') return null;
  const suite = raw
    // eslint-disable-next-line no-control-regex -- control characters become spaces
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SUITE_LENGTH)
    .trim();
  return suite || null;
}

/**
 * The commit a run's statuses and check run go to: the pull request's head
 * commit when the build ran on another one (`scm.headSha`, a merge commit
 * GitHub Actions checks out on a `pull_request` event), else the commit it
 * ran on. Null when the run names neither.
 */
export function runHeadCommit(metadata: unknown): string | null {
  const scm = (metadata as { scm?: { headSha?: unknown; commit?: unknown } | null } | null)?.scm;
  const head = typeof scm?.headSha === 'string' ? scm.headSha.trim() : '';
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(head)) return head.toLowerCase();
  const commit = typeof scm?.commit === 'string' ? scm.commit.trim() : '';
  return commit || null;
}

/** A commit status context or check run name with its scope (`piwi/tests / smoke`, `piwi/tests / web / smoke`): the name alone without one. */
export function withSuite(name: string, scope: string | null): string {
  return scope ? `${name} / ${scope}` : name;
}

/** When the summary comment is posted. */
export type PrCommentWhen = 'always' | 'failure' | 'change';

export const PR_COMMENT_WHEN: readonly PrCommentWhen[] = ['always', 'failure', 'change'];

export interface PrFeedbackSettings {
  /** Master switch. Off by default — posting to a PR needs an explicit opt-in. */
  enabled: boolean;
  /** Post (and update) a summary comment on the pull request. */
  comment: boolean;
  /**
   * When the comment is posted: on every run (`always`), on a run with a
   * failure (`failure`), or when the run's verdict differs from the last one
   * its project and suite posted on the pull request (`change`). The commit
   * status and the check run are set either way (a status is a state, not a
   * message).
   */
  commentWhen: PrCommentWhen;
  /** Post a commit status against the run's commit. */
  status: boolean;
  /** Context label for the commit status, as shown in the PR checks list. */
  statusContext: string;
  /** Publish a check run on the run's commit, with annotations on the failing tests: through the GitHub App only. */
  checkRun: boolean;
  /** The check run's name, as shown in the PR checks list. */
  checkName: string;
  /** A failing run's check run concludes `neutral` rather than `failure`: it reports without blocking a merge. */
  checkNeutral: boolean;
  /** Flaky tests get a warning annotation, beside the failure annotation of each failed test. */
  flakyAnnotations: boolean;
  /** The most annotations one check run carries, failures first. */
  maxAnnotations: number;
}

/** The most annotations a check run may be set to carry. */
export const MAX_CHECK_ANNOTATIONS = 1000;

export const DEFAULT_PR_FEEDBACK: PrFeedbackSettings = {
  enabled: false,
  comment: true,
  commentWhen: 'always',
  status: true,
  statusContext: 'piwi/tests',
  checkRun: true,
  checkName: 'Piwi',
  checkNeutral: false,
  flakyAnnotations: true,
  maxAnnotations: 50,
};

/** A setting's stored form: `onlyOnFailure: true` stands for `commentWhen: 'failure'`. */
export type StoredPrFeedbackSettings = Partial<PrFeedbackSettings> & { onlyOnFailure?: boolean };

/** Merge a partial (possibly untrusted) payload onto the defaults. */
export function resolvePrFeedbackSettings(input?: StoredPrFeedbackSettings | null): PrFeedbackSettings {
  const context = typeof input?.statusContext === 'string' ? input.statusContext.trim().slice(0, 80) : '';
  const checkName = typeof input?.checkName === 'string' ? input.checkName.trim().slice(0, 80) : '';
  const when = PR_COMMENT_WHEN.includes(input?.commentWhen as PrCommentWhen)
    ? (input!.commentWhen as PrCommentWhen)
    : input?.onlyOnFailure === true
      ? 'failure'
      : DEFAULT_PR_FEEDBACK.commentWhen;
  // An emptied number field stores '': it reads as the default, never as 0.
  const rawMax: unknown = input?.maxAnnotations;
  const max =
    typeof rawMax === 'number' ? rawMax : typeof rawMax === 'string' && rawMax.trim() ? Number(rawMax) : Number.NaN;
  return {
    enabled: input?.enabled === true,
    comment: input?.comment !== false,
    commentWhen: when,
    status: input?.status !== false,
    statusContext: context || DEFAULT_PR_FEEDBACK.statusContext,
    checkRun: input?.checkRun !== false,
    checkName: checkName || DEFAULT_PR_FEEDBACK.checkName,
    checkNeutral: input?.checkNeutral === true,
    flakyAnnotations: input?.flakyAnnotations !== false,
    maxAnnotations: Number.isFinite(max)
      ? Math.min(MAX_CHECK_ANNOTATIONS, Math.max(0, Math.floor(max)))
      : DEFAULT_PR_FEEDBACK.maxAnnotations,
  };
}

// ── Summary input ────────────────────────────────────────────────────────────

/** One failing test named in the comment. */
export interface PrFailureEntry {
  title: string;
  filePath: string;
  /** The test's line in its file, for the check run's annotation; null when the reporter sent none. */
  line?: number | null;
  /** The one-line failure headline, plain text; leads the entry when set. */
  headline?: string | null;
  /** The error's message head, already trimmed for display. */
  errorExcerpt: string | null;
  executionId: number;
  /** Set when the failure joined a cluster, so the comment can link the cause. */
  clusterId?: number | null;
  clusterSignature?: string | null;
  /** The tracker issue the failure's cluster is known by, when one exists. */
  issue?: { key: string; url: string } | null;
  /** Ranked replacement suggested for the locator that broke, when there is one. */
  suggestedLocator?: string | null;
  /** An auto-heal PR already open for this locator, so the reader isn't sent to fix it twice. */
  healPrNumber?: number | null;
  healPrUrl?: string | null;
  /** Tags declared on the test, for routing the reader to an owning team. */
  tags?: string[] | null;
  owner?: string | null;
  /**
   * Set when this test is also flaky on the default branch, so the comment can
   * exonerate a failure the change probably did not cause. `flakinessScore` is
   * the test's flakiness score on recent default-branch runs (1–100), as the
   * flaky tests list ranks it.
   */
  flakyOnDefaultBranch?: { branch: string; flakinessScore: number } | null;
}

export interface PrSummaryInput {
  runId: number;
  runUrl: string;
  projectName: string;
  status: string;
  totalTests: number;
  passedTests: number;
  failedTests: number;
  flakyTests: number;
  skippedTests?: number;
  didNotRunTests?: number;
  /** The suite the run reports (`runSuite`), when it names one. */
  suite?: string | null;
  /** The commit the run's statuses and check run went to. */
  commit?: string | null;
  /** The CI build that ran it, and which attempt of that build, when the CI names them. */
  ciBuildUrl?: string | null;
  ciAttempt?: number | null;
  /** The run's environment and the tags it was reported with. */
  environment?: string | null;
  runTags?: string[] | null;
  /** Why the job failed before its tests, for a run `piwi run declare` reported. */
  declaredReason?: string | null;
  /** Tests the run reused from earlier passes under a pass reuse plan, instead of executing them. */
  reusedTests?: number;
  durationMs: number | null;
  /** Failures that did not fail in the baseline — the ones this change caused. */
  newRegressions: PrFailureEntry[];
  /** Failures that were already failing before this change. */
  preExisting: PrFailureEntry[];
  /** Tests that passed in this run after an earlier attempt failed. */
  flaky: PrFailureEntry[];
  /** The failed and flaky tests a check run annotates, with their errors at length. */
  annotatedTests?: AnnotatedTest[];
  /** `test.fail()` tests that passed: the bug each reproduces looks fixed. */
  looksFixed?: Array<{
    title: string;
    filePath: string;
    executionId: number;
    bugId?: number | null;
    /** The bug id names a report of this project, so the line links it. */
    bugReportExists?: boolean;
  }>;
  /** Failure clusters first seen in this run. */
  newClusters: Array<{ id: number; signature: string; caseCount: number }>;
  /** Clusters this run stopped failing — the answer to "did my fix work?". */
  fixedClusters?: Array<{
    id: number;
    label: string;
    testCount: number;
    /** `diagnosis-verified` means the change touched the file the diagnosis named. */
    verification: 'stopped-failing' | 'diagnosis-verified';
    timeToResolutionMs: number | null;
    /** The auto-heal pull request whose commit landed the fix. */
    healPr?: { number: number; url: string };
  }>;
  /** CI minutes this run spent on waits and failed attempts, when known. */
  wastedMinutes: number | null;
  /** The named selection this run resolved from, when it came from `piwi run`. */
  selection?: { key: string; testCount: number } | null;
  /** Locks held on two shards at once in this run — the guarantee sharding is meant to keep. */
  splitLocks?: string[] | null;
  /** True when a previous green run existed to compare against. */
  hasBaseline: boolean;
  /** Failures of tests that are currently quarantined, counted in `failedTests`. */
  quarantinedFailures?: number;
  /** The project's setting: a quarantined failure still turns the commit status red. */
  quarantineFailsStatus?: boolean;
  /** Uncovered-changes section, when the run was pull-request-stamped with a diff. */
  changeCoverage?: PrChangeCoverage | null;
  /** Locators the diff breaks whose tests this run did not exercise. */
  locatorBreaks?: PrLocatorBreaks | null;
  /** Browsers, contexts, pages and Node handles this run left open that the base branch never showed. */
  newLeaks?: PrNewLeaks | null;
}

// ── New leaks ────────────────────────────────────────────────────────────────

/** The leaks a run introduces against its base branch, and those it no longer shows. */
export interface PrNewLeaks {
  baseBranch: string;
  leaks: WireResourceFinding[];
  /** Open leaks and handles of the base branch that this run could have shown and did not. */
  closed?: WireResourceFinding[];
}

/** Max new leaks listed in the pull-request comment. */
const MAX_LEAKS_LISTED = 10;

/** How the reporter's detail of a probable leak names one only hooks opened (`resource-verdicts.ts`). */
export const HOOK_OPENED = 'a beforeAll or afterAll hook';

/** A leak that `leakCheck: 'fail'` fails its test on: one a test opened itself, past its test. */
function isTestLeak(finding: WireResourceFinding): boolean {
  return (
    finding.verdict === 'leaked' &&
    finding.scope !== 'describe' &&
    !finding.where.startsWith('fixture "') &&
    !finding.closedByPiwi
  );
}

/**
 * Where a leak's close goes: a fixture's teardown, an `afterAll` for what a
 * `beforeAll` opened (a probable leak says so in its detail, as the reporter
 * writes it), else its own test.
 */
function leakFix(finding: WireResourceFinding): string {
  if (finding.verdict === 'leaked' && finding.where.startsWith('fixture "')) {
    return "close it in the fixture's teardown, after `use()`";
  }
  if (finding.verdict === 'leaked' && finding.scope === 'describe') return 'close it in an `afterAll`';
  if (finding.verdict === 'probable' && finding.detail?.endsWith(HOOK_OPENED)) return 'close it in an `afterAll`';
  if (finding.verdict === 'handle') return 'stop it before its test ends';
  return 'close it before its test ends';
}

/**
 * Render the new-leaks section: one line per leak the base branch never
 * showed, with the line or fixture that opened it, its facts, its last use
 * and where its close goes. Null when there is none.
 */
export function renderNewLeaks(nl: PrNewLeaks): string | null {
  if (nl.leaks.length === 0) return null;
  const n = nl.leaks.length;
  const listed = nl.leaks.slice(0, MAX_LEAKS_LISTED);
  const lines = listed.map((finding) => {
    const view = findingView(finding);
    const facts = view.facts.join(' · ');
    const lastUse = view.lastUse ? ` · last used at ${codeSpan(view.lastUse)}` : '';
    const where = view.where ? ` · ${codeSpan(view.where)}` : '';
    return `- **${escapeInline(view.label)}**${where}${facts ? ` · ${escapeInline(facts)}` : ''}${lastUse} · ${leakFix(finding)}`;
  });
  const leakCheck = nl.leaks.some(isTestLeak)
    ? " Set `leakCheck: 'fail'` to catch the next one a test leaves open, locally."
    : '';
  const blocks = [
    `#### 🟠 Left open by this change (${n})`,
    `Never seen on ${codeSpan(nl.baseBranch)}.${leakCheck}`,
    lines.join('\n'),
  ];
  if (n > MAX_LEAKS_LISTED) blocks.push(`…and ${n - MAX_LEAKS_LISTED} more`);
  return blocks.join('\n\n');
}

/**
 * Render the closed-leaks section: one line per open leak or handle of the
 * base branch this run could have shown and did not, with the line that
 * opened it when it is known. Null when there is none.
 */
export function renderClosedLeaks(nl: PrNewLeaks): string | null {
  const closed = nl.closed ?? [];
  if (closed.length === 0) return null;
  const lines = closed.slice(0, MAX_LEAKS_LISTED).map((finding) => {
    const view = findingView(finding);
    return `- **${escapeInline(view.label)}**${view.where ? ` · ${codeSpan(view.where)}` : ''}`;
  });
  const blocks = [
    `#### 🟢 Closed by this change (${closed.length})`,
    `Open on ${codeSpan(nl.baseBranch)}, and not in this run, where a test of its file passed and none failed.`,
    lines.join('\n'),
  ];
  if (closed.length > MAX_LEAKS_LISTED) blocks.push(`…and ${closed.length - MAX_LEAKS_LISTED} more`);
  return blocks.join('\n\n');
}

// ── Change coverage ──────────────────────────────────────────────────────────

/** One changed file in the uncovered-changes section. */
export interface PrChangeCoverageFile {
  filePath: string;
  additions: number;
  deletions: number;
  /** Whether a test reached the file, by the rule of change coverage. */
  reach: ChangeReach;
  /** The file's changed lines as the head commit's coverage counts them, when it counts some. */
  lines?: ChangedLines | null;
  /** The file's *changed, unreached* gap, which the comment links to, when there is one. */
  gapId?: number | null;
}

export interface PrChangeCoverageTicket {
  ticket: string | null;
  files: PrChangeCoverageFile[];
}

/** The pre-shaped uncovered-changes data the comment renders. */
export interface PrChangeCoverage {
  /**
   * Whether the files no test reached are shown: the Test Map's part of the
   * section, off when the project declined it or its detector is muted. The
   * changed lines are coverage's part and show either way.
   */
  fileReach: boolean;
  /** Counted files: reached and uncovered. */
  totalFiles: number;
  uncoveredFiles: number;
  reachedFiles: number;
  notCounted: NotCountedChanges;
  ticketCount: number;
  windowRuns: number;
  tickets: PrChangeCoverageTicket[];
  /** True when the diff had more changed files than the provider cap returned. */
  filesTruncated?: boolean;
  /** The changed lines the head commit's combined coverage counts. */
  patchCoverage?: PatchCoverage | null;
  /** The project the gaps are in, for their links. */
  projectId?: number | null;
  /** The pull request the gaps are tagged with, for the link to all of them. */
  prNumber?: number | null;
  /** The gaps the change-time detectors raised on the change: new error paths, new controls, an intent no test names. */
  changeTimeGaps?: number;
  /** For a run of a deployed environment not at the head: what its reach of the application is of. */
  deployedNote?: string | null;
}

/**
 * The patch coverage line: "Patch coverage 82.9%: 34 of the 41 changed lines
 * ran (unit 28, end to end 19)", and by area when the project names some:
 * "By area: front 28 of 30, back 6 of 11."
 */
export function renderPatchCoverage(pc: PatchCoverage): string {
  const percent = coveragePercent(pc.executedLines, pc.changedLines);
  const kinds = new Set(pc.suites.map((s) => s.kind));
  const parts = [
    ...(kinds.has('unit') ? [`unit ${pc.unitLines}`] : []),
    ...(kinds.has('e2e') ? [`end to end ${pc.e2eLines}`] : []),
  ];
  const lines = pc.changedLines === 1 ? 'changed line' : 'changed lines';
  let text = `**Patch coverage ${percent}%**: ${pc.executedLines} of the ${pc.changedLines} ${lines} ran`;
  if (parts.length > 0) text += ` (${parts.join(', ')})`;
  text += `, at ${codeSpan(pc.commit.slice(0, 7))}.`;
  if (pc.areas.length > 0) {
    text += ` By area: ${pc.areas.map((a) => `${escapeInline(a.name)} ${a.executedLines} of ${a.changedLines}`).join(', ')}.`;
  }
  if (pc.undeterminedLines > 0) {
    text += ` ${pc.undeterminedLines} more ${pc.undeterminedLines === 1 ? 'is' : 'are'} undetermined: in functions the browser ran.`;
  }
  return text;
}

/** Max files listed per list of the uncovered-changes section. */
const MAX_UNCOVERED_LISTED = 10;
/** Max ranges named per file in the changed lines no suite ran. */
const MAX_RANGES_NAMED = 6;

/** "3 files", "1 file". */
function files(n: number): string {
  return `${n} ${n === 1 ? 'file' : 'files'}`;
}

/** "57 to 59, 64", the first few ranges and how many more. */
function notRunRanges(lines: ChangedLines): string {
  const shown = lineRangesText(lines.notRun.slice(0, MAX_RANGES_NAMED));
  const more = lines.notRun.length - MAX_RANGES_NAMED;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** The *Not counted* line: changed files no test could run, by reason; null when there are none. */
function notCountedLine(cc: PrChangeCoverage): string | null {
  const parts = [
    ...(cc.notCounted.notObservable > 0 ? [`${files(cc.notCounted.notObservable)} Piwi cannot observe`] : []),
    ...(cc.notCounted.outOfScope > 0 ? [`${files(cc.notCounted.outOfScope)} outside the coverage scope`] : []),
    ...(cc.notCounted.deleted > 0 ? [`${files(cc.notCounted.deleted)} deleted`] : []),
  ];
  return parts.length > 0 ? `Not counted: ${parts.join(', ')}.` : null;
}

/** Whether the section has something to say: counted files to show, or changed lines the coverage counts. */
export function hasChangeCoverage(cc: PrChangeCoverage): boolean {
  return (cc.fileReach && cc.totalFiles > 0) || cc.patchCoverage != null || (cc.changeTimeGaps ?? 0) > 0;
}

/**
 * Render the uncovered-changes section: the changed files no test reached,
 * grouped by ticket, each with a link to its gap, then the changed lines no
 * suite ran of the files the coverage counts, then the gaps the change-time
 * detectors raised. The files are the Test Map's
 * part (`fileReach`), the lines coverage's; returns null when neither has
 * anything to say.
 */
export function renderChangeCoverage(cc: PrChangeCoverage, origin: string | null = null): string | null {
  if (!hasChangeCoverage(cc)) return null;
  const patch = cc.patchCoverage ?? null;
  const all = cc.tickets.flatMap((group) => group.files);

  const header = !cc.fileReach
    ? `#### 🟣 Uncovered changes · patch coverage ${coveragePercent(patch!.executedLines, patch!.changedLines)}%`
    : cc.uncoveredFiles > 0
      ? `#### 🟣 Uncovered changes · ${cc.uncoveredFiles} of ${cc.totalFiles} files · ${cc.ticketCount} ${cc.ticketCount === 1 ? 'ticket' : 'tickets'}`
      : `#### 🟣 Uncovered changes · 0 of ${cc.totalFiles} files`;
  const preface = !cc.fileReach
    ? "Changed lines no suite ran, in the head commit's coverage."
    : patch
      ? `Changed files no test reached, in this run or the last ${cc.windowRuns} runs, and changed lines no suite ran, in the head commit's coverage.`
      : `Changed files no test reached, in this run or the last ${cc.windowRuns} runs. Observed reach, not instrumented coverage.`;
  const blocks: string[] = [`${header}\n${preface}`];
  if (cc.deployedNote) blocks.push(cc.deployedNote);
  if (patch) blocks.push(renderPatchCoverage(patch));

  // The files no test reached, by ticket: the uncovered changes.
  let listed = 0;
  if (cc.fileReach) {
    for (const group of cc.tickets) {
      const lines: string[] = [];
      for (const file of group.files) {
        if (file.reach !== 'unreached' || listed >= MAX_UNCOVERED_LISTED) continue;
        listed++;
        let line = `- ${codeSpan(file.filePath)} · changed (+${file.additions} −${file.deletions}) · 0 tests in ${cc.windowRuns} runs`;
        if (file.lines) line += ` · ${unreachedLinesText(file.lines)}`;
        if (file.gapId != null && cc.projectId != null && origin) {
          line += `\n  → [open its gap](${origin}/projects/${cc.projectId}?tab=coverage&gap=${file.gapId}): **Accept** copies a draft test`;
        }
        lines.push(line);
      }
      if (lines.length === 0) continue;
      const label = group.ticket ? `**${escapeInline(group.ticket)}**` : '**No ticket**';
      blocks.push([label, ...lines].join('\n'));
    }
    const hidden = cc.uncoveredFiles - listed;
    if (hidden > 0) blocks.push(`…and ${hidden} more`);
  }

  // The change-time gaps: what the change adds that no test names.
  const raised = cc.changeTimeGaps ?? 0;
  if (raised > 0) {
    const link = origin && cc.projectId != null && cc.prNumber != null ? gapsOfPullRequestUrl(origin, cc) : null;
    const what = `${raised} ${raised === 1 ? 'gap' : 'gaps'} this change adds: a new error path, a new control or an intent no test names`;
    blocks.push(link ? `${what}, [on the Coverage tab](${link}).` : `${what}.`);
  }

  // The changed lines no suite ran, of the files a test reached or, without the file list, of every file.
  const partly = all.filter((file) => file.lines?.notRun.length && (!cc.fileReach || file.reach !== 'unreached'));
  if (partly.length > 0) {
    const lines = partly
      .slice(0, MAX_UNCOVERED_LISTED)
      .map(
        (file) =>
          `- ${codeSpan(file.filePath)} · ${file.lines!.ran} of ${file.lines!.changed} ran · not run: ${notRunRanges(file.lines!)}`,
      );
    if (partly.length > MAX_UNCOVERED_LISTED) lines.push(`…and ${partly.length - MAX_UNCOVERED_LISTED} more`);
    blocks.push(['**Changed lines no suite ran**', ...lines].join('\n'));
  }

  if (cc.fileReach && cc.uncoveredFiles === 0 && partly.length === 0 && cc.totalFiles > 0) {
    blocks.push(`All ${cc.totalFiles} changed ${cc.totalFiles === 1 ? 'file is' : 'files are'} reached.`);
  }
  if (cc.filesTruncated) blocks.push('The diff was capped, so more files changed than are counted here.');
  if (cc.fileReach) {
    const earlier = all.filter((file) => file.reach === 'reached-earlier').length;
    if (earlier > 0) blocks.push(`${files(earlier)} reached only in the last ${cc.windowRuns} runs, not this run.`);
    if (cc.uncoveredFiles > 0 && cc.reachedFiles > 0) blocks.push(`${files(cc.reachedFiles)} reached.`);
    const notCounted = notCountedLine(cc);
    if (notCounted) blocks.push(notCounted);
  }
  return blocks.join('\n\n');
}

// ── Locator breaks ───────────────────────────────────────────────────────────

/** One locator the diff breaks, as the comment lists it. */
export interface PrLocatorBreak {
  locator: string;
  /** The same chain with the new string; null for a removal or a regex. */
  rewrite: string | null;
  /** The changed application file and its line in the new file. */
  file: string;
  line: number;
  before: string;
  after: string | null;
  /** The translation key, when the string was a translation value. */
  key: string | null;
  testCount: number;
  /** Call sites (`file:line:col`), the most used first. */
  callSites: string[];
}

/** The locators a diff breaks that the run did not exercise. */
export interface PrLocatorBreaks {
  /** Likely breaks whose tests did not run here. */
  breaks: PrLocatorBreak[];
  /** Possible breaks (a bare string matched) left out of the list. */
  possible: number;
  /** The branch whose locator index the diff was matched against. */
  baseBranch: string | null;
}

/** Max locator breaks listed in the pull-request comment. */
const MAX_BREAKS_LISTED = 10;

/**
 * Render the locator-breaks section: the locators whose strings the diff
 * removes or renames and whose tests this run did not exercise (outside the
 * selection, on another shard set, or only in a nightly suite). Null when
 * there is none.
 */
export function renderLocatorBreaks(lb: PrLocatorBreaks): string | null {
  if (lb.breaks.length === 0) return null;
  const n = lb.breaks.length;
  const base = lb.baseBranch ? ` on ${codeSpan(lb.baseBranch)}` : '';
  const blocks = [
    `#### 🟠 Locators this change breaks · ${n} not run here`,
    `The diff removes or renames strings these locators find their element by${base}, and none of their tests ran in this run.`,
  ];
  const lines = lb.breaks.slice(0, MAX_BREAKS_LISTED).map((b) => {
    const change = b.after != null ? `${codeSpan(b.before)} → ${codeSpan(b.after)}` : `${codeSpan(b.before)} removed`;
    const key = b.key ? ` (key ${codeSpan(b.key)})` : '';
    const tests = `${b.testCount} ${b.testCount === 1 ? 'test' : 'tests'}`;
    const site = b.callSites[0] ? ` · ${codeSpan(b.callSites[0].replace(/:\d+$/, ''))}` : '';
    const fix = b.rewrite ? `\n  → ${codeSpan(b.rewrite)}` : '';
    return `- ${codeSpan(`${b.file}:${b.line}`)} ${change}${key}\n  ${codeSpan(b.locator)} · ${tests}${site}${fix}`;
  });
  blocks.push(lines.join('\n'));
  if (n > MAX_BREAKS_LISTED) blocks.push(`…and ${n - MAX_BREAKS_LISTED} more`);
  if (lb.possible > 0) {
    blocks.push(
      `${lb.possible} more ${lb.possible === 1 ? 'locator matches' : 'locators match'} a bare string the diff changes. \`npx @piwitests/reporter preflight\` lists every one.`,
    );
  }
  return blocks.join('\n\n');
}

// ── Rendering ────────────────────────────────────────────────────────────────

const MAX_LISTED = 5;
/** Max characters of an error excerpt quoted in the pull-request comment. */
export const PR_EXCERPT_MAX = 200;

/** Text on one line, trimmed: a line break would end the list item or the cell it sits in. */
function oneLine(text: string): string {
  return text.replace(/\r?\n|\r/g, ' ').trim();
}

/**
 * Wrap arbitrary text as an inline code span that no backtick run can break out
 * of. A backtick inside the text (a file path or branch name may carry one) would
 * otherwise close the span and inject markdown into the comment; the CommonMark
 * rule is a fence one backtick longer than the longest run inside, padded with a
 * space so a leading/trailing backtick is not eaten.
 */
function codeSpan(text: string): string {
  const clean = oneLine(text);
  const longest = Math.max(0, ...(clean.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = longest > 0 ? ' ' : '';
  return `${fence}${pad}${clean}${pad}${fence}`;
}

/** Text a run or a repository wrote (a test title, an error headline, a cluster signature, a project or ticket name), trimmed and rendered as written. */
function escapeInline(text: string): string {
  return literalMarkdown(oneLine(text));
}

/** A one-line code block that no backtick run in the text can close. */
function codeBlock(text: string, indent: string): string {
  const clean = oneLine(text);
  const longest = Math.max(2, ...(clean.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${indent}${fence}\n${indent}${clean}\n${indent}${fence}`;
}

/** Coarse age for a cluster's lifetime — days, hours, or minutes. */
function formatAge(ms: number): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function statusEmoji(status: string, failedTests: number): string {
  if (failedTests > 0 || status === 'failed' || status === 'timedout') return '❌';
  if (status === 'interrupted' || status === 'cancelled') return '⚠️';
  return '✅';
}

function renderFailureList(entries: PrFailureEntry[], runUrl: string): string {
  const origin = originOf(runUrl);
  const lines = entries.slice(0, MAX_LISTED).map((entry) => {
    const link = origin
      ? `[${escapeInline(entry.title)}](${origin}/test-run-cases/${entry.executionId})`
      : escapeInline(entry.title);
    const parts = [`- ${link} — ${codeSpan(entry.filePath)}`];
    if (entry.owner) parts.push(`owner ${codeSpan(entry.owner)}`);
    if (entry.tags?.length) parts.push(entry.tags.map((tag) => codeSpan(`@${tag}`)).join(' '));
    let line = parts.join(' · ');
    if (entry.headline) line += `\n  **${escapeInline(entry.headline)}**`;
    if (entry.errorExcerpt) line += `\n${codeBlock(entry.errorExcerpt, '  ')}`;
    if (entry.healPrNumber) {
      const pr = entry.healPrUrl
        ? `[#${entry.healPrNumber}](${markdownLinkTarget(entry.healPrUrl)})`
        : `#${entry.healPrNumber}`;
      line += `\n  🩹 Piwi opened ${pr} to heal this locator.`;
    } else if (entry.suggestedLocator) {
      line += `\n  💡 Try ${codeSpan(entry.suggestedLocator)} instead.`;
    }
    if (entry.flakyOnDefaultBranch) {
      const { branch, flakinessScore } = entry.flakyOnDefaultBranch;
      line += `\n  🎲 Also flaky on ${codeSpan(branch)} (flakiness score ${flakinessScore}/100) — likely not yours.`;
    }
    if (entry.issue) {
      line += `\n  🎫 Tracked in [${escapeInline(entry.issue.key)}](${markdownLinkTarget(entry.issue.url)}).`;
    }
    return line;
  });

  const hidden = entries.length - Math.min(entries.length, MAX_LISTED);
  if (hidden > 0) lines.push(`- …and ${hidden} more`);
  return lines.join('\n');
}

/** The dashboard origin, derived from the run URL so links stay self-hosted. */
function originOf(runUrl: string): string | null {
  try {
    return new URL(runUrl).origin;
  } catch {
    return null;
  }
}

/**
 * Build the markdown comment posted on the pull request.
 *
 * The ordering is deliberate: what this change broke comes first, what was
 * already broken second, and everything else after — a reviewer should be able
 * to stop reading after the first section.
 */
export function buildPrComment(input: PrSummaryInput, marker: string | null = PR_COMMENT_MARKER): string {
  const emoji = statusEmoji(input.status, input.failedTests);
  const sections: string[] = marker ? [marker] : [];

  const suite = input.suite ? ` · ${escapeInline(input.suite)}` : '';
  sections.push(`### ${emoji} Piwi — ${escapeInline(input.projectName)}${suite}`);

  if (input.declaredReason) {
    sections.push(`#### ⛔ The job failed before the tests\n${quoteBlock(input.declaredReason)}`);
  }

  const counters = [
    `**${input.passedTests}** passed`,
    `**${input.failedTests}** failed`,
    input.flakyTests > 0 ? `**${input.flakyTests}** flaky` : null,
    input.skippedTests ? `**${input.skippedTests}** skipped` : null,
    input.didNotRunTests ? `**${input.didNotRunTests}** did not run` : null,
    input.reusedTests
      ? `**${input.reusedTests}** ${input.reusedTests === 1 ? 'test' : 'tests'} reused (code unchanged since they passed)`
      : null,
    `${input.durationMs == null ? '—' : durationShort(input.durationMs)}`,
  ].filter(Boolean);
  sections.push(`${counters.join(' · ')} — [full run](${input.runUrl})`);

  const where = [
    input.environment ? `environment ${codeSpan(input.environment)}` : null,
    input.runTags?.length ? input.runTags.map((tag) => codeSpan(tag)).join(' ') : null,
  ].filter(Boolean);
  if (where.length > 0) sections.push(capitalize(where.join(' · ')));

  if (input.selection) {
    const n = input.selection.testCount;
    sections.push(`🎯 Selection **${codeSpan(input.selection.key)}** — ${n} ${n === 1 ? 'test' : 'tests'}`);
  }

  if (input.splitLocks && input.splitLocks.length > 0) {
    const names = input.splitLocks.map((lock) => codeSpan(lock)).join(', ');
    const plural = input.splitLocks.length === 1 ? 'Lock' : 'Locks';
    sections.push(
      `🔓 ${plural} ${names} held on two shards at once — locks serialize only within one \`playwright test\` process, so sharded runs don't coordinate. Shard with \`piwi run --shard\` (lock-aware) to keep each lock in one shard.`,
    );
  }

  if (input.newRegressions.length > 0) {
    sections.push(
      `#### 🔴 New failures (${input.newRegressions.length})\nNot failing in the last green run.\n\n${renderFailureList(input.newRegressions, input.runUrl)}`,
    );
  }

  if (input.preExisting.length > 0) {
    sections.push(
      `#### 🟠 Pre-existing failures (${input.preExisting.length})\nAlready failing before this change.\n\n${renderFailureList(input.preExisting, input.runUrl)}`,
    );
  }

  if (input.flaky.length > 0) {
    sections.push(
      `#### 🟡 Flaky (${input.flaky.length})\nPassed after an earlier attempt failed.\n\n${renderFailureList(input.flaky, input.runUrl)}`,
    );
  }

  const looksFixed = input.looksFixed ?? [];
  if (looksFixed.length > 0) {
    const origin = originOf(input.runUrl);
    const list = looksFixed
      .slice(0, MAX_LISTED)
      .map((entry) => {
        const spec = origin ? `[the spec](${origin}/test-run-cases/${entry.executionId})` : 'the spec';
        const bug =
          entry.bugId && entry.bugReportExists && origin
            ? `[bug #${entry.bugId}](${origin}/bug-reports/${entry.bugId})`
            : `bug #${entry.bugId}`;
        const subject = entry.bugId ? `${spec} of ${bug}` : `${spec} ${codeSpan(entry.title)}`;
        return `- ${subject} now passes: remove \`test.fail()\` in ${codeSpan(entry.filePath)}`;
      })
      .join('\n');
    sections.push(
      `#### 🐞 Looks fixed (${looksFixed.length})\nMarked \`test.fail()\` and passed: the bug they reproduce no longer shows.\n\n${list}`,
    );
  }

  if (input.newClusters.length > 0) {
    const origin = originOf(input.runUrl);
    const list = input.newClusters
      .slice(0, MAX_LISTED)
      .map((cluster) => {
        const label = escapeInline(cluster.signature);
        const link = origin ? `[${label}](${origin}/failure-clusters/${cluster.id})` : label;
        return `- ${link} — ${cluster.caseCount} ${cluster.caseCount === 1 ? 'test' : 'tests'}`;
      })
      .join('\n');
    sections.push(`#### 🧩 New failure clusters (${input.newClusters.length})\n${list}`);
  }

  const fixedClusters = input.fixedClusters ?? [];
  if (fixedClusters.length > 0) {
    const origin = originOf(input.runUrl);
    const list = fixedClusters
      .slice(0, MAX_LISTED)
      .map((cluster) => {
        const label = escapeInline(cluster.label);
        const link = origin ? `[${label}](${origin}/failure-clusters/${cluster.id})` : label;
        const tests = `${cluster.testCount} ${cluster.testCount === 1 ? 'test' : 'tests'}`;
        const age = cluster.timeToResolutionMs != null ? `, open ${formatAge(cluster.timeToResolutionMs)}` : '';
        const verified = cluster.verification === 'diagnosis-verified' ? ' — matches the diagnosed change' : '';
        const healed = cluster.healPr
          ? ` — landed by auto-heal [#${cluster.healPr.number}](${markdownLinkTarget(cluster.healPr.url)})`
          : '';
        return `- ${link} — ${tests}${age}${verified}${healed}`;
      })
      .join('\n');
    sections.push(`#### 🟢 Fixed by this change (${fixedClusters.length})\n${list}`);
  }

  if (input.newLeaks) {
    for (const section of [renderNewLeaks(input.newLeaks), renderClosedLeaks(input.newLeaks)]) {
      if (section) sections.push(section);
    }
  }

  if (input.changeCoverage) {
    const section = renderChangeCoverage(input.changeCoverage, originOf(input.runUrl));
    if (section) sections.push(section);
  }

  if (input.locatorBreaks) {
    const section = renderLocatorBreaks(input.locatorBreaks);
    if (section) sections.push(section);
  }

  if (!input.hasBaseline && input.failedTests > 0) {
    sections.push(
      '> No previous green run for this project, so failures could not be split into new and pre-existing.',
    );
  }

  if (input.wastedMinutes != null && input.wastedMinutes >= 1) {
    sections.push(`🕒 ${input.wastedMinutes.toFixed(1)} CI minutes went to waits and failed attempts in this run.`);
  }

  if (input.failedTests === 0 && input.flakyTests === 0 && !isFailingRun(input)) {
    sections.push('No failures. 🎉');
  }

  const ciBuildUrl = safeHttpUrl(input.ciBuildUrl);
  const origin = [
    input.commit ? `Commit ${codeSpan(shortSha(input.commit))}` : null,
    ciBuildUrl
      ? `[CI run](${markdownLinkTarget(ciBuildUrl)})${input.ciAttempt && input.ciAttempt > 1 ? ` (attempt ${input.ciAttempt})` : ''}`
      : null,
  ].filter(Boolean);
  if (origin.length > 0) sections.push(`<sub>${origin.join(' · ')}</sub>`);

  return sections.join('\n\n');
}

/** A text as a Markdown quote, each of its lines quoted, at most {@link PR_EXCERPT_MAX} characters. */
function quoteBlock(text: string): string {
  const cut = text.length > PR_EXCERPT_MAX ? `${text.slice(0, PR_EXCERPT_MAX)}…` : text;
  return cut
    .split(/\r?\n/)
    .map((line) => `> ${escapeInline(line)}`)
    .join('\n');
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** A commit SHA cut to its first 7 characters. */
function shortSha(sha: string): string {
  return /^[0-9a-f]{8,64}$/i.test(sha) ? sha.slice(0, 7) : sha;
}

/** State vocabulary shared by GitHub commit statuses and GitLab commit statuses. */
export type CommitStatusState = 'success' | 'failure' | 'error' | 'pending';

export interface CommitStatusInput {
  state: CommitStatusState;
  description: string;
  targetUrl: string;
  context: string;
}

type FailureCounts = Pick<PrSummaryInput, 'failedTests' | 'quarantinedFailures' | 'quarantineFailsStatus'>;

/** The run's failures of quarantined tests, at most its failures. */
function quarantinedFailureCount(input: FailureCounts): number {
  return Math.min(input.failedTests, Math.max(0, input.quarantinedFailures ?? 0));
}

/**
 * The failures that count against a run: every failure when the project's
 * `quarantineFailsStatus` is on, else the failures of tests not quarantined.
 */
export function countedFailures(input: FailureCounts): number {
  return input.failedTests - (input.quarantineFailsStatus ? 0 : quarantinedFailureCount(input));
}

/**
 * True when the change left an uncovered change: a counted file no test reached,
 * shown while the Test Map's part of the section is. Changed lines no suite ran
 * stay in the section and the change-coverage status, and never make a comment
 * on their own.
 */
export function hasUncoveredChanges(cc: PrChangeCoverage | null | undefined): boolean {
  return !!cc && cc.fileReach && cc.uncoveredFiles > 0;
}

/** The run statuses that fail a run whatever its tests did: a global setup that threw, a global timeout, an interrupted run. */
const FAILED_RUN_STATUSES = new Set(['failed', 'timedout', 'interrupted']);

/**
 * True when a run's verdict is a failure: a failure counts against it
 * (`countedFailures`), or the run failed with no failed test (its global setup
 * threw, it timed out or was interrupted, or its job failed before the tests).
 */
export function isFailingRun(
  input: FailureCounts & Pick<PrSummaryInput, 'status'> & Partial<Pick<PrSummaryInput, 'declaredReason'>>,
): boolean {
  if (input.declaredReason) return true;
  if (countedFailures(input) > 0) return true;
  return input.failedTests === 0 && FAILED_RUN_STATUSES.has(input.status);
}

/** A run's verdict as its commit status, its check run and the `change` comment rule read it. */
export type PrOutcome = 'success' | 'failure';

export function runOutcome(input: Parameters<typeof isFailingRun>[0]): PrOutcome {
  return isFailingRun(input) ? 'failure' : 'success';
}

/**
 * True when the comment stays off a run, by `commentWhen`: with `failure`,
 * a run that is not failing (`isFailingRun`), fixed no cluster, opened or
 * closed no leak and whose change left no uncovered change; with `change`, a
 * run whose verdict is the one its project and suite last posted on the pull
 * request (`previous`, a success when none was).
 */
export function isQuietRun(
  settings: Pick<PrFeedbackSettings, 'commentWhen'>,
  summary: PrSummaryInput,
  previous: PrOutcome | null = null,
): boolean {
  if (settings.commentWhen === 'change') return runOutcome(summary) === (previous ?? 'success');
  return (
    settings.commentWhen === 'failure' &&
    !isFailingRun(summary) &&
    (summary.fixedClusters?.length ?? 0) === 0 &&
    (summary.newLeaks?.leaks.length ?? 0) === 0 &&
    (summary.newLeaks?.closed?.length ?? 0) === 0 &&
    !hasUncoveredChanges(summary.changeCoverage)
  );
}

/**
 * Build the commit status for a finished run. Failures of quarantined tests
 * leave it green unless the project's `quarantineFailsStatus` says otherwise;
 * the description counts them either way. Descriptions are capped at the 140
 * characters GitHub accepts.
 */
export function buildCommitStatus(input: PrSummaryInput, context: string): CommitStatusInput {
  const quarantined = quarantinedFailureCount(input);
  const failing = isFailingRun(input);
  const parts = [`${input.passedTests}/${input.totalTests} passed`];
  if (input.newRegressions.length > 0) parts.push(`${input.newRegressions.length} new`);
  if (input.flakyTests > 0) parts.push(`${input.flakyTests} flaky`);
  if (input.reusedTests) parts.push(`${input.reusedTests} reused`);
  if (quarantined > 0) parts.push(`${quarantined} quarantined`);
  if (failing && countedFailures(input) === 0 && !input.declaredReason)
    parts.push(`run ${RUN_STATUS_WORDS[input.status] ?? input.status}`);
  const description = input.declaredReason
    ? `Failed before the tests: ${oneLine(input.declaredReason)}`
    : parts.join(', ');

  return {
    state: failing ? 'failure' : 'success',
    description: description.slice(0, 140),
    targetUrl: input.runUrl,
    context,
  };
}

/** How a status names a run's own end. */
const RUN_STATUS_WORDS: Record<string, string> = {
  failed: 'failed',
  timedout: 'timed out',
  interrupted: 'interrupted',
};

// ── Check run ────────────────────────────────────────────────────────────────

/** The longest summary GitHub keeps in a check run's output. */
export const CHECK_SUMMARY_MAX = 65_535;

/** The most annotations GitHub takes in one request. */
export const CHECK_ANNOTATIONS_PER_REQUEST = 50;

/** A check run's conclusion, as GitHub names it. */
export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'cancelled' | 'timed_out';

/** A check run's output: its title and its Markdown summary. */
export interface CheckRunOutput {
  title: string;
  summary: string;
}

/**
 * A finished run's check run conclusion: `timed_out` for a run its global
 * timeout ended, `cancelled` for an interrupted one, `failure` for a failing
 * one (`isFailingRun`), else `success`. With `neutral`, any conclusion but
 * `success` is `neutral`, so the check reports without blocking a merge.
 */
export function checkRunConclusion(input: PrSummaryInput, neutral: boolean): CheckConclusion {
  let conclusion: CheckConclusion = 'success';
  if (input.status === 'timedout') conclusion = 'timed_out';
  else if (input.status === 'interrupted') conclusion = 'cancelled';
  else if (isFailingRun(input)) conclusion = 'failure';
  return neutral && conclusion !== 'success' ? 'neutral' : conclusion;
}

/**
 * A finished run's check run output: the counts as its title, and the
 * comment's body as its summary (without the comment's marker), cut to what
 * GitHub keeps.
 */
export function buildCheckRunOutput(input: PrSummaryInput): CheckRunOutput {
  const counts = [`${input.passedTests} passed`, `${input.failedTests} failed`];
  if (input.flakyTests > 0) counts.push(`${input.flakyTests} flaky`);
  if (input.skippedTests) counts.push(`${input.skippedTests} skipped`);
  if (input.didNotRunTests) counts.push(`${input.didNotRunTests} did not run`);
  const title = input.declaredReason ? 'The job failed before the tests' : counts.join(', ');
  let summary = buildPrComment(input, null);
  if (summary.length > CHECK_SUMMARY_MAX) {
    const tail = `\n\n…cut here: [the whole run](${input.runUrl}) is on Piwi.`;
    summary = summary.slice(0, CHECK_SUMMARY_MAX - tail.length) + tail;
  }
  return { title, summary };
}

/**
 * The conclusion of a check run whose run ended with no verdict to post
 * (`status`, null for a deleted run): `neutral` for a passed run, `cancelled`
 * for a cancelled or deleted one, `timed_out` for one that timed out or was
 * interrupted for its silence, `failure` for any other end, so a required
 * check passes only a run that passed.
 */
export function closingCheckConclusion(status: string | null): CheckConclusion {
  if (status === 'passed') return 'neutral';
  if (status === 'cancelled' || status === null) return 'cancelled';
  if (status === 'interrupted' || status === 'timedout') return 'timed_out';
  return 'failure';
}

/** What a check run's in-progress output says of a run's tally so far. */
export function checkRunProgressOutput(
  progress: {
    totalTests: number;
    passedTests: number;
    failedTests: number;
    skippedTests: number;
    didNotRunTests: number;
  },
  runUrl: string,
): CheckRunOutput {
  const results = progress.passedTests + progress.failedTests + progress.skippedTests + progress.didNotRunTests;
  const total = Math.max(0, progress.totalTests);
  const done =
    total > 0 ? `${Math.min(results, total)} of ${total} tests` : results > 0 ? `${results} tests` : 'Starting';
  const failed = progress.failedTests > 0 ? `, ${progress.failedTests} failed` : '';
  return {
    title: `Running: ${done}${failed}`,
    summary: `The run is in progress: [watch it live](${runUrl}) on Piwi.`,
  };
}

/** A test a check run annotates: a failure, or a flaky test. */
export interface AnnotatedTest {
  title: string;
  /** Its spec file, relative to the folder test paths are stored from. */
  filePath: string;
  line: number | null;
  /** Its error, or for a flaky test what failed before it passed. */
  message: string | null;
  flaky: boolean;
}

/** A check run annotation, as GitHub's API takes it. */
export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: 'failure' | 'warning';
  title: string;
  message: string;
}

/**
 * A spec file's path from the repository's root: `rootPath` (where test paths
 * start inside the repository, `scm.rootPath`) joined with `filePath`, in
 * forward slashes. Null for a path that leaves the repository.
 */
export function repositoryFilePath(rootPath: string | null | undefined, filePath: string): string | null {
  const parts: string[] = [];
  for (const segment of `${rootPath ?? ''}/${filePath}`.replace(/\\/g, '/').split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(segment);
  }
  if (/^[A-Za-z]:$/.test(parts[0] ?? '') || filePath.startsWith('/')) return null;
  return parts.length > 0 ? parts.join('/') : null;
}

/**
 * The annotations of a run's check run: one `failure` per failed test, then
 * one `warning` per flaky test when `flaky` is on, each on its spec file's
 * line from the repository's root (`repositoryFilePath`), at most `max`. None
 * for a run that does not say where its test paths start in the repository
 * (`rootPath` missing): its paths could name the wrong files.
 */
export function buildCheckAnnotations(
  tests: AnnotatedTest[],
  rootPath: string | null | undefined,
  { max, flaky }: { max: number; flaky: boolean },
): CheckAnnotation[] {
  if (typeof rootPath !== 'string') return [];
  const ordered = [...tests.filter((t) => !t.flaky), ...(flaky ? tests.filter((t) => t.flaky) : [])];
  const annotations: CheckAnnotation[] = [];
  for (const test of ordered) {
    if (annotations.length >= max) break;
    const path = repositoryFilePath(rootPath, test.filePath);
    if (!path) continue;
    const line = test.line && test.line > 0 ? Math.floor(test.line) : 1;
    const fallback = test.flaky ? 'Passed after an earlier attempt failed.' : 'Failed.';
    annotations.push({
      path,
      start_line: line,
      end_line: line,
      annotation_level: test.flaky ? 'warning' : 'failure',
      title: (test.flaky ? `Flaky: ${test.title}` : test.title).slice(0, 255),
      message: (test.message?.trim() || fallback).slice(0, 4000),
    });
  }
  return annotations;
}

/**
 * Where the change-coverage status leads: the Coverage tab on the pull request's
 * gaps, when its change raised some and they carry its number; else the run.
 */
export function changeCoverageStatusUrl(cc: PrChangeCoverage, runUrl: string): string {
  const origin = originOf(runUrl);
  const gaps = (cc.fileReach ? cc.uncoveredFiles : 0) + (cc.changeTimeGaps ?? 0);
  if (!origin || gaps === 0 || cc.projectId == null || cc.prNumber == null) return runUrl;
  return gapsOfPullRequestUrl(origin, cc);
}

/** The Coverage tab on the gaps a pull request's change raised. */
function gapsOfPullRequestUrl(origin: string, cc: PrChangeCoverage): string {
  return `${origin}/projects/${cc.projectId}?tab=coverage&gapPr=${cc.prNumber}`;
}

/** The informational commit status for change coverage: always `success`, since it reports and never blocks. */
export function buildChangeCoverageStatus(cc: PrChangeCoverage, targetUrl: string, context: string): CommitStatusInput {
  const parts: string[] = [];
  if (cc.fileReach && cc.totalFiles > 0) {
    parts.push(
      cc.uncoveredFiles > 0
        ? `${cc.uncoveredFiles} of ${cc.totalFiles} changed files no test reached`
        : `all ${cc.totalFiles} changed files reached`,
    );
  }
  if (cc.patchCoverage) {
    parts.push(`patch coverage ${coveragePercent(cc.patchCoverage.executedLines, cc.patchCoverage.changedLines)}%`);
  }
  const description = parts.join(', ');
  return {
    state: 'success',
    description: description.slice(0, 140),
    targetUrl,
    context,
  };
}

/** The gate verdict, violations and policy `buildGateStatus` reads. */
export interface GateStatusInput {
  verdict: 'passed' | 'failed';
  violations: Array<{ message: string }>;
  policy: GatePolicy;
}

/**
 * A policy's rules as the `piwi gate` flags that ask for them, without their dashes (`max-failed 0`), the ones that
 * name what must have run first.
 */
export function gatePolicyRules(policy: GatePolicy): string[] {
  const counts: Array<[flag: string, value: number | undefined, unit?: string]> = [
    ['max-failed', policy.maxFailed],
    ['max-new-regressions', policy.maxNewRegressions],
    ['max-new-flaky', policy.maxNewFlaky],
    ['max-quarantined', policy.maxQuarantined],
    ['max-leaks', policy.maxLeaks],
    ['max-new-leaks', policy.maxNewLeaks],
    ['max-reused', policy.maxReused],
    ['max-reused', policy.maxReusedPercent, '%'],
  ];
  return [
    ...(policy.requireSelection ? [`require-selection ${policy.requireSelection}`] : []),
    ...(policy.requireTags ?? []).map((tag) => `require-tag ${tag}`),
    ...(policy.requireExecuted ?? []).map((tag) => `require-executed ${tag}`),
    ...counts.flatMap(([flag, value, unit = '']) => (value == null ? [] : [`${flag} ${value}${unit}`])),
    ...(policy.failOnNewCluster ? ['fail-on-new-cluster'] : []),
    ...(policy.failOnFlaky ? ['fail-on-flaky'] : []),
  ];
}

/** `lead` and the rules after it, whole ones only, within `max` characters: the rest are counted (`and 3 more`). */
function rulesWithin(lead: string, rules: string[], max: number): string {
  for (let kept = rules.length; kept > 0; kept--) {
    const more = kept < rules.length ? ` and ${rules.length - kept} more` : '';
    const text = `${lead}${rules.slice(0, kept).join(', ')}${more}`;
    if (text.length <= max) return text;
  }
  return `${lead}${rules.length} rules`;
}

/**
 * Build the `<statusContext>/gate` commit status for a gate evaluation: green
 * with the policy that passed, which the pipeline sent and a pull request can
 * change, red with the first violation when it failed.
 */
export function buildGateStatus(input: GateStatusInput, targetUrl: string, context: string): CommitStatusInput {
  if (input.verdict === 'passed') {
    return {
      state: 'success',
      description: rulesWithin('Gate policy satisfied: ', gatePolicyRules(input.policy), 140),
      targetUrl,
      context,
    };
  }
  const count = input.violations.length;
  const first = input.violations[0]?.message ?? 'policy violated';
  const description = count > 1 ? `${count} violations: ${first}` : first;
  return { state: 'failure', description: description.slice(0, 140), targetUrl, context };
}
