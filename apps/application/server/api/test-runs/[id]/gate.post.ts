import { isVisibleRun } from '#shared/run-eligibility';
import { and, eq } from 'drizzle-orm';
import { getDatabase } from '../../../database';
import { failureClusters, projects, reusedResults, testCases, testRuns, testRunsCases } from '../../../database/schema';
import { requireAuth } from '../../../utils/auth';
import { holdsProjectPermission, requireProjectPermission, requireRouteId } from '../../../utils/project-access';
import { computeRunInsights } from '#shared/handlers/run-insights';
import { evaluateGatePolicy, isEmptyPolicy, type GateFacts, type GatePolicy } from '@piwitests/core/gate';
import { parseTagFilter } from '#shared/utils/tag-filter';
import { attemptKey } from '#shared/utils/test-counts';
import { getQuarantinedCaseIds } from '#shared/handlers/quarantine';
import { getSelection, resolveSelectionDefinition } from '#shared/handlers/selections';
import { readChangeCoverage } from '../../../utils/scm/change-coverage';
import { patchCoverageWarning, uncoveredChangesWarning } from '#shared/patch-coverage';
import { runLeakFacts } from '#shared/handlers/resource-findings';
import { readRunIncident } from '#shared/run-incident';
import {
  GATE_CLIENT_HEADER,
  gateSource,
  postGateCommitStatus,
  recordGateEvaluation,
} from '../../../utils/gate-evaluations';
import { publicRunUrl } from '#shared/run-url';

defineRouteMeta({
  openAPI: {
    tags: ['Test Runs'],
    summary: 'Evaluate a CI gate policy against a finished run',
    description:
      'Applies a pass/fail policy to a run and returns every violation, so a pipeline can block a merge on the analysis rather than on the raw exit code of `playwright test`. Rules: `requireTags` (every test carrying the tag must pass), `maxFailed`, `maxNewRegressions`, `maxNewFlaky`, `failOnNewCluster`, `failOnFlaky` (any flaky test in the run), `requireSelection` (re-resolves a named selection and fails if any test it currently matches did not run, or ran and failed — catching a silently shrunk smoke job), `maxLeaks` (browsers, contexts, pages and API contexts the run left open past the scope that opened them, one per opening line, from the reporter’s resource report) and `maxNewLeaks` (those no earlier run of the base branch showed: the pull request’s target, else the default branch), `maxReused` and `maxReusedPercent` (the tests the run reused from earlier passes under a pass reuse plan, by count or as a share of its executed and reused tests) and `requireExecuted` (tags whose tests must have executed, not been reused). A reused test counts as passed for `requireTags` and `requireSelection` in a run that passed with no run error, unless a `requireExecuted` tag names it; a run that claimed a plan whose reused tests could not be recorded fails every reuse rule. A leak rule on a run that sent no resource report, or of a project that declined the `resources` capability, is a violation: its leaks are not measured. A required tag that matches no test in the run is itself a violation, so a typo cannot silently pass. A run flagged as an environment incident gets the verdict `inconclusive` (with `passed: false` and the incident under `facts.incident`), distinct from `passed` and `failed`, whatever the policy. `maxUncoveredChanges` is warn-only: it warns when more of the run’s changed files than the threshold are uncovered changes (counted files no test reached, in the run or the project’s last 30 runs, and no suite ran a changed line of; files outside the coverage scope, deleted or that nothing maps to a test are not counted), without changing the verdict. `minPatchCoverage` (a percentage), its line form, is warn-only too: it warns when fewer of the change’s added and modified lines ran, in the head commit’s combined coverage (the uploaded suites and the commit’s complete runs), or when that coverage counts none of them. Either warns when the run has no source control diff to count. Evaluation does not modify the run. Any reader of the project may evaluate a policy. An evaluation by a caller who holds `run:submit` or `run:control` on the project (the CI key `piwi gate` sends) is stored with its policy, verdict and pull request, so a later merge despite a failed gate is counted; with the project setting `gateStatus` on and pull-request feedback posting commit statuses, its verdict is also posted as the `<statusContext>/gate` commit status, unless the policy holds only warn-only rules; a green one lists the rules it passed. Any other caller gets the verdict only.',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'project:read',
    requestBody: {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              requireTags: { type: 'array', items: { type: 'string' } },
              maxReused: {
                type: 'integer',
                description: 'Maximum tests the run reused from earlier passes (pass reuse)',
              },
              maxReusedPercent: {
                type: 'number',
                description: 'Maximum share, in percent, of the run’s tests (executed or reused) that it reused',
              },
              requireExecuted: {
                type: 'array',
                items: { type: 'string' },
                description: 'Tags whose tests must have executed in this run, not been reused from an earlier pass',
              },
              maxFailed: { type: 'integer', minimum: 0 },
              maxNewRegressions: { type: 'integer', minimum: 0 },
              maxNewFlaky: { type: 'integer', minimum: 0 },
              failOnNewCluster: { type: 'boolean' },
              maxQuarantined: { type: 'integer', minimum: 0 },
              failOnFlaky: { type: 'boolean' },
              requireSelection: { type: 'string' },
              maxUncoveredChanges: { type: 'integer', minimum: 0 },
              minPatchCoverage: { type: 'number', minimum: 0, maximum: 100 },
              maxLeaks: { type: 'integer', minimum: 0 },
              maxNewLeaks: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    },
  },
});

const FAIL_STATUSES = ['failed', 'timedOut', 'timedout'];

/** Read a percentage, or undefined when the rule was not requested. */
function optionalPercent(value: unknown): number | undefined {
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : undefined;
}

/** Read a non-negative integer, or undefined when the rule was not requested. */
function optionalCount(value: unknown): number | undefined {
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'test run ID');

  const user = await requireAuth(event);
  const db = await getDatabase();
  const [run] = await db.select().from(testRuns).where(eq(testRuns.id, id));
  if (!run || !isVisibleRun(run, user.id)) throw apiError({ statusCode: 404, message: 'Test run not found' });

  await requireProjectPermission(event, run.projectId);

  const body = (await readBody(event)) as Record<string, unknown> | null;
  const policy: GatePolicy = {
    requireTags: parseTagFilter(Array.isArray(body?.requireTags) ? body.requireTags.join(',') : undefined),
    maxFailed: optionalCount(body?.maxFailed),
    maxNewRegressions: optionalCount(body?.maxNewRegressions),
    maxNewFlaky: optionalCount(body?.maxNewFlaky),
    maxQuarantined: optionalCount(body?.maxQuarantined),
    failOnNewCluster: body?.failOnNewCluster === true,
    failOnFlaky: body?.failOnFlaky === true,
    requireSelection:
      typeof body?.requireSelection === 'string' && body.requireSelection.trim()
        ? body.requireSelection.trim()
        : undefined,
    maxLeaks: optionalCount(body?.maxLeaks),
    maxNewLeaks: optionalCount(body?.maxNewLeaks),
    maxReused: optionalCount(body?.maxReused),
    maxReusedPercent: optionalPercent(body?.maxReusedPercent),
    requireExecuted: parseTagFilter(Array.isArray(body?.requireExecuted) ? body.requireExecuted.join(',') : undefined),
  };

  // `maxUncoveredChanges` is warn-only in its first release: it is reported but
  // never changes the verdict, so a project can watch the number before a
  // blocking mode ships. Off by default; a value (including 0) turns it on.
  const maxUncoveredChanges = optionalCount(body?.maxUncoveredChanges);
  // `minPatchCoverage` is warn-only as well: the number informs, it is not a target.
  const minPatchCoverage = optionalPercent(body?.minPatchCoverage);

  if (isEmptyPolicy(policy) && maxUncoveredChanges == null && minPatchCoverage == null) {
    throw apiError({
      statusCode: 400,
      message:
        'Gate policy is empty — pass at least one of requireTags, maxFailed, maxNewRegressions, maxNewFlaky, maxQuarantined, failOnNewCluster, failOnFlaky, requireSelection, maxLeaks, maxNewLeaks, maxReused, maxReusedPercent, requireExecuted, maxUncoveredChanges or minPatchCoverage',
    });
  }

  if (run.status === 'running' || run.status === 'initializing') {
    throw apiError({ statusCode: 409, message: `Run #${id} has not finished yet (status: ${run.status})` });
  }

  const [project] = await db.select().from(projects).where(eq(projects.id, run.projectId));

  const caseRows = await db
    .select({
      id: testRunsCases.id,
      testCaseId: testRunsCases.testCaseId,
      browserName: testRunsCases.browserName,
      repeatEachIndex: testRunsCases.repeatEachIndex,
      status: testRunsCases.status,
      tags: testRunsCases.tags,
      failureClusterId: testRunsCases.failureClusterId,
      title: testCases.title,
      filePath: testCases.filePath,
    })
    .from(testRunsCases)
    .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
    .where(eq(testRunsCases.testRunId, id));

  // A test with retries has one row per attempt. It counts as passing when any
  // attempt passed, so a flaky-but-recovered test does not trip a required tag
  // — `maxNewFlaky` is the rule for that, and conflating the two would make
  // `requireTags` impossible to satisfy on any suite with retries enabled. Each
  // Playwright project and each `--repeat-each` repetition retries on its own
  // (`attemptKey`): a failure in one stays failed whatever the others did.
  const passedRepetitions = new Set<string>();
  for (const row of caseRows) {
    if (row.status === 'passed') passedRepetitions.add(attemptKey(row));
  }
  const failedForGood = (row: (typeof caseRows)[number]) =>
    FAIL_STATUSES.includes(row.status) && !passedRepetitions.has(attemptKey(row));

  // A quarantined test still ran and still reported — it is only excluded from
  // the verdict. Counting it would defeat the point; hiding that it failed
  // would make a green gate untrustworthy, so the count is reported instead.
  const quarantined = await getQuarantinedCaseIds(db, run.projectId);
  const failingCaseIds = new Set(caseRows.filter(failedForGood).map((row) => row.testCaseId));
  const quarantinedFailures = [...failingCaseIds].filter((id) => quarantined.has(id)).length;
  const countedFailures = Math.max(0, failingCaseIds.size - quarantinedFailures);

  // The tests the run reused from earlier passes (pass reuse): they passed there and stand for this run's result.
  const reusedRows = await db
    .select({
      testCaseId: reusedResults.testCaseId,
      projects: reusedResults.projects,
      tags: testCases.tags,
      title: testCases.title,
      filePath: testCases.filePath,
    })
    .from(reusedResults)
    .innerJoin(testCases, eq(testCases.id, reusedResults.testCaseId))
    .where(eq(reusedResults.runId, id));
  const tagsOf = (tags: unknown) =>
    Array.isArray(tags) ? (tags as unknown[]).filter((t): t is string => typeof t === 'string') : [];
  // Reuse stands for a pass only in a run that passed with no run error: a run whose global setup or web server
  // failed executed nothing, and its reused tests vouch for nothing.
  const reuseVouches =
    run.status === 'passed' && !(Array.isArray(run.runErrors) && (run.runErrors as unknown[]).length > 0);
  const vouching = reuseVouches ? reusedRows : [];
  const reusedIds = new Set(vouching.map((row) => row.testCaseId));
  const mustExecute = new Set(
    reusedRows
      .filter((row) => tagsOf(row.tags).some((t) => policy.requireExecuted?.includes(t)))
      .map((row) => row.testCaseId),
  );

  const failingByTag: GateFacts['failingByTag'] = {};
  const unmatchedTags: string[] = [];

  for (const tag of policy.requireTags ?? []) {
    const tagged = caseRows.filter((row) => (Array.isArray(row.tags) ? (row.tags as string[]) : []).includes(tag));
    const reusedTagged = vouching.some((row) => tagsOf(row.tags).includes(tag));
    if (tagged.length === 0 && reusedTagged) {
      failingByTag[tag] = [];
      continue;
    }
    if (tagged.length === 0) {
      unmatchedTags.push(tag);
      failingByTag[tag] = [];
      continue;
    }

    // One entry per failing test, not per failing attempt.
    const reported = new Set<number>();
    failingByTag[tag] = tagged
      .filter((row) => {
        if (!failedForGood(row)) return false;
        if (quarantined.has(row.testCaseId)) return false;
        if (reported.has(row.testCaseId)) return false;
        reported.add(row.testCaseId);
        return true;
      })
      .map((row) => ({ title: row.title, filePath: row.filePath, executionId: row.id }));
  }

  // require-selection: re-resolve the named selection's current definition and
  // check every test it matches ran and passed in this run. A quarantined test
  // is exempt — quarantine already means "do not gate on this test".
  let selectionFacts: GateFacts['selection'];
  if (policy.requireSelection) {
    const failingExecByCase = new Map<number, number>();
    for (const row of caseRows) {
      if (failedForGood(row) && !failingExecByCase.has(row.testCaseId)) failingExecByCase.set(row.testCaseId, row.id);
    }
    const selection = await getSelection(db, run.projectId, policy.requireSelection);
    const matchedTests = selection
      ? (await resolveSelectionDefinition(db, run.projectId, selection.definition, { format: 'json' })).tests
      : [];
    const notRun: NonNullable<GateFacts['selection']>['notRun'] = [];
    const failed: NonNullable<GateFacts['selection']>['failed'] = [];
    const passedCaseIds = new Set(caseRows.filter((row) => row.status === 'passed').map((row) => row.testCaseId));
    // A reused test stands for a pass, unless a `requireExecuted` tag asks that it execute.
    for (const testCaseId of reusedIds) if (!mustExecute.has(testCaseId)) passedCaseIds.add(testCaseId);
    for (const test of matchedTests) {
      if (quarantined.has(test.testCaseId)) continue;
      if (failingExecByCase.has(test.testCaseId)) {
        failed.push({
          title: test.title,
          filePath: test.filePath,
          executionId: failingExecByCase.get(test.testCaseId)!,
        });
      } else if (!passedCaseIds.has(test.testCaseId)) {
        // Absent from the run, or present only as a skip — never verified.
        notRun.push({ title: test.title, filePath: test.filePath });
      }
    }
    selectionFacts = {
      key: policy.requireSelection,
      matched: matchedTests.length,
      notRun: notRun.slice(0, 50),
      failed: failed.slice(0, 50),
    };
  }

  const insights = await computeRunInsights(db, id).catch(() => null);
  const caseIdByExecution = new Map(caseRows.map((row) => [row.id, row.testCaseId]));
  const notQuarantined = (entry: { executionId: number }) =>
    !quarantined.has(caseIdByExecution.get(entry.executionId) ?? -1);

  const newClusters = await db
    .select({ id: failureClusters.id })
    .from(failureClusters)
    .where(and(eq(failureClusters.firstSeenRunId, id), eq(failureClusters.projectId, run.projectId)));

  const resourceFacts: GateFacts['resources'] =
    policy.maxLeaks != null || policy.maxNewLeaks != null ? await runLeakFacts(db, id) : undefined;

  const facts: GateFacts = {
    runId: id,
    runUrl: publicRunUrl(id),
    projectName: project?.label || project?.name || 'unknown',
    status: run.status,
    totalTests: run.totalTests,
    failedTests: countedFailures,
    newRegressions: insights?.newRegressions.filter(notQuarantined).length ?? 0,
    newFlaky: insights?.newFlaky.filter(notQuarantined).length ?? 0,
    newClusters: newClusters.length,
    failingByTag,
    unmatchedTags,
    quarantinedFailures,
    quarantinedTotal: quarantined.size,
    flakyTests: run.flakyTests ?? 0,
    selection: selectionFacts,
    resources: resourceFacts,
  };
  if (reusedRows.length > 0 || run.reusedCount < 0) {
    const byRequiredTag: NonNullable<GateFacts['reused']>['byRequiredTag'] = {};
    for (const tag of policy.requireExecuted ?? []) {
      byRequiredTag[tag] = reusedRows
        .filter((row) => tagsOf(row.tags).includes(tag))
        .map((row) => ({ title: row.title, filePath: row.filePath }));
    }
    facts.reused = {
      count: reusedRows.length,
      results: reusedRows.reduce(
        (sum, row) => sum + Math.max(1, Array.isArray(row.projects) ? row.projects.length : 0),
        0,
      ),
      ...(run.reusedCount < 0 ? { unrecorded: true } : {}),
      byRequiredTag,
    };
  }

  const incident = readRunIncident(run.metadata);
  if (incident) facts.incident = { rule: incident.rule, reason: incident.reason, host: incident.host };

  const result = evaluateGatePolicy(facts, policy);

  // Warn-only uncovered changes: the change's files no test reached (the file
  // form) and its patch coverage (the line form), reported without touching the
  // pass/fail verdict.
  const warnings: string[] = [];
  if (maxUncoveredChanges != null || minPatchCoverage != null) {
    const coverage = await readChangeCoverage(db, run.projectId, { runId: id }).catch((e) => {
      console.error(`[gate] could not read the change coverage of run #${id}`, e);
      return null;
    });
    if (!coverage) {
      warnings.push('Uncovered changes could not be counted: reading the change failed — warn-only.');
    } else if (!coverage.scmAvailable) {
      warnings.push('Uncovered changes could not be counted: this run has no source control diff — warn-only.');
    } else {
      if (maxUncoveredChanges != null && coverage.uncoveredFiles > maxUncoveredChanges) {
        warnings.push(
          uncoveredChangesWarning(
            coverage.files.filter((f) => f.reach === 'unreached').map((f) => f.filePath),
            coverage.uncoveredFiles,
            maxUncoveredChanges,
          ),
        );
      }
      if (minPatchCoverage != null) {
        const warning = patchCoverageWarning(coverage.patchCoverage, minPatchCoverage);
        if (warning) warnings.push(warning);
      }
    }
  }

  // Only a caller who submits or controls the project's runs stores the
  // evaluation and posts its commit status; anyone else gets the verdict only.
  const response = warnings.length > 0 ? { ...result, warnings } : result;
  if (!(await holdsProjectPermission(event, run.projectId, ['run:submit', 'run:control']))) return response;

  // Store the evaluation for the PR state sweep, then post the opt-in commit
  // status. Neither can fail the request: the verdict is the answer.
  const clusterByExecution = new Map(caseRows.map((row) => [row.id, row.failureClusterId]));
  const clusterIds = (insights?.newRegressions ?? [])
    .filter(notQuarantined)
    .map((entry) => clusterByExecution.get(entry.executionId))
    .filter((clusterId): clusterId is number => clusterId != null);
  try {
    await recordGateEvaluation(db, {
      projectId: run.projectId,
      runId: id,
      runMetadata: run.metadata,
      policy: { ...policy, maxUncoveredChanges, minPatchCoverage },
      result,
      warnings,
      source: gateSource(getRequestHeader(event, GATE_CLIENT_HEADER)),
      clusterIds,
    });
  } catch (e) {
    console.error(`[gate] could not store the evaluation of run #${id}`, e);
  }
  // A policy of warn-only rules alone checks nothing a status could pass.
  if (!isEmptyPolicy(policy)) {
    void postGateCommitStatus(db, {
      projectId: run.projectId,
      runId: id,
      runMetadata: run.metadata,
      runUrl: facts.runUrl,
      policy,
      result,
    });
  }

  return response;
});
