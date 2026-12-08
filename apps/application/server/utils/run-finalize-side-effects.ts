import { closePendingStatus } from './scm/pending-status';
import { attachRunPlan } from './pass-reuse';
import { applyBugReportLifecycle } from '#shared/handlers/bug-reports';
import { followBugReportTickets } from './integrations/bug-reports';
import { runTestManagementSync, runTrackerAutomation } from './integrations/automation';
import { linkDeclaredIssues } from './integrations/declared-issues';
import type { DbClient } from '../database';
import { computeRegressionSignals } from './compute-regression-signals';
import { autoDiagnoseRun } from './ai-diagnosis';
import { clustersToAnnounce, emitIncidentNotification, emitRunNotifications } from './notifications/run-notifications';
import { analyzeFinishedRunInBackground, postRunPrFeedbackInBackground } from './scm/pr-feedback';
import { maybeEnqueueHealActionInBackground } from './heal/policy';
import { syncAutoMarkersForRun, syncEnvironmentMarkersForRun } from '#shared/handlers/markers';
import { classifyRunFlakyTests } from '#shared/handlers/flaky-classify';
import { INCIDENT_RUN_METADATA_KEY, isEligibleRun, isIncidentRun } from '#shared/run-eligibility';
import { recordRunHealth } from '#shared/handlers/run-health';
import { upsertDailyRollup } from '#shared/handlers/analytics/rollups';
import { recordRunResourceFindings } from '#shared/handlers/resource-findings';
import { runEventBus } from './run-events';
import { matchRunToCiDispatch } from './ci-dispatches';
import { inferRunOutcomes } from './outcome-inference';
import { pinProjectRepository } from './scm/project-repository';
import { emitTargetCrossings } from './notifications/target-crossings';

/** A run's metadata without its incident flag, for the rules that read the run apart from the flag. */
function withoutIncidentFlag(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  const rest: Record<string, unknown> = { ...(metadata as Record<string, unknown>) };
  delete rest[INCIDENT_RUN_METADATA_KEY];
  return rest;
}

/**
 * The finalize side effects for a finished run: first the CI dispatch it
 * answers (`matchRunToCiDispatch`), for every run, a lab run included, so the
 * origin a match gives it is the one the verdicts read; then the reused results of its
 * pass reuse plan, the environment-incident check, the daily rollup of its cell, regression signals, auto markers, flaky root causes, the history of its
 * resource findings, its analysis (the scenario gaps, change coverage, fix
 * verification and the hand-back outcomes it shows), the links to the issues
 * its failing tests name, and its outbound effects
 * (AI diagnosis, the issues automatic creation files once fix verification
 * is done, the results sent to the project's test management tool, notifications, the pull-request comment and
 * commit status, auto-heal). A run whose outbound effects do not go closes the pending commit status it posted while
 * it ran (`closePendingStatus`).
 *
 * Every ingest path (finish, upload, submit) routes its finalization through
 * this one helper so the run eligibility rule is honored everywhere: none of
 * these fire for a run whose origin the `run-health` use leaves out (a probe
 * run or a flake-lab run replays a test with an injected fault or condition,
 * so it never counts as a real run), exactly as imports are silent. The
 * incident check runs first and is awaited: a run it flags as an environment
 * incident gets its rollup, its auto markers and its
 * resource findings, and in place of regression signals, the analysis, AI
 * diagnosis, the run and cluster notifications, pull-request feedback and
 * auto-heal it sends one `environment.incident` event. Flaky root causes skip
 * runs the `flakiness` use leaves out, and fix verification, auto-heal and the
 * bug-report lifecycle apply their own uses.
 *
 * Every other run gets its analysis, each step under its own use, and its
 * outcomes once its change coverage is stored. Only the outbound effects
 * follow the `notifications` use, which reads the run's origin from its
 * metadata as the incident check read it, its final `status` and `isFullRun`:
 * never for a run from an editor, a bisect step or a reproduction, and for a
 * run from a developer's machine or the desktop app only when it ran the whole
 * suite. The results sent to a test management tool follow the `test-management` use instead, so a run the
 * notifications leave out can still send them. A run the use leaves out
 * sends no incident event either: the use reads a flagged run as if it carried
 * no flag.
 *
 * The returned promise settles once the gate reads the run's incident flag;
 * everything else runs in the background. The run's rollup cell is recomputed
 * once, after the regression signals it counts are written (at once for an
 * incident run, which has none), and followed by one `rollup-updated` event:
 * the widget cache and the live dashboards wait for it, since `run-finished`
 * and `run-submitted` go out before the rollup counts the run. With
 * `awaitRollup` the promise also waits for that event, so a one-shot import
 * answers only when the analytics count the run.
 */
export async function runFinalizeSideEffects(
  db: DbClient,
  id: number,
  run: { projectId: number; metadata?: unknown; isFullRun?: number | boolean | null; status?: string | null },
  { awaitRollup = false }: { awaitRollup?: boolean } = {},
): Promise<void> {
  // The dispatch a run answers ends with it, a lab run's too, and its origin is settled before any verdict reads it.
  await matchRunToCiDispatch(db, id, 'finish').catch((e) =>
    console.error('[ci-dispatches] matching a finished run failed', e),
  );
  if (!isEligibleRun(run, 'run-health')) return;
  await pinProjectRepository(db, run.projectId, run.metadata).catch((e) =>
    console.error('[scm] pinning the project repository failed', e),
  );
  // The tests the run's pass reuse plan skipped, before any verdict reads the run.
  await attachRunPlan(db, id, run).catch((e) => console.error('[pass-reuse] attachRunPlan failed', e));
  const health = await recordRunHealth(db, id).catch((e) => {
    console.error('[run-health] recordRunHealth failed', e);
    return null;
  });
  const current = { ...run, metadata: health?.metadata ?? run.metadata };
  const incident = isIncidentRun(current.metadata);

  const signals = incident
    ? Promise.resolve()
    : computeRegressionSignals(db, id).catch((e) =>
        console.error('[regression-signals] computeRegressionSignals failed', e),
      );
  const rollup = signals
    .then(() => upsertDailyRollup(db, id))
    .then(() => runEventBus.publishGlobal({ type: 'rollup-updated', runId: id, projectId: run.projectId }))
    .catch((e) => console.error('[analytics] upsertDailyRollup failed', e));
  // A project's targets are read again over the rollups the run changed: a verdict that crossed is sent once.
  void rollup.then(() =>
    emitTargetCrossings(db, [run.projectId]).catch((e) =>
      console.error('[notifications] emitTargetCrossings failed', e),
    ),
  );
  const settle = () => (awaitRollup ? rollup : undefined);
  syncAutoMarkersForRun(db, id)
    .catch((e) => console.error('[markers] syncAutoMarkersForRun failed', e))
    .then(() => syncEnvironmentMarkersForRun(db, id))
    .catch((e) => console.error('[markers] syncEnvironmentMarkersForRun failed', e));
  if (isEligibleRun(current, 'flakiness')) {
    classifyRunFlakyTests(db, run.projectId, id).catch((e) =>
      console.error('[flaky-classify] classifyRunFlakyTests failed', e),
    );
  }
  recordRunResourceFindings(db, id).catch((e) =>
    console.error('[resource-findings] recordRunResourceFindings failed', e),
  );
  applyBugReportLifecycle(db, id)
    .then((moved) => followBugReportTickets(db, id, moved))
    .catch((e) => console.error('[bug-reports] applyBugReportLifecycle failed', e));
  if (incident) {
    // The incident event takes the place of the verdicts of a run that sends them.
    if (
      health?.flagged &&
      isEligibleRun({ ...current, metadata: withoutIncidentFlag(current.metadata) }, 'notifications')
    ) {
      emitIncidentNotification(db, id).catch((e) =>
        console.error('[notifications] emitIncidentNotification failed', e),
      );
    }
    closePendingStatus(id, run.status ?? 'ended').catch((e) =>
      console.error('[pr-feedback] closePendingStatus failed', e),
    );
    return settle();
  }
  const notifies = isEligibleRun(current, 'notifications');
  // The clusters the run announces are read before its verdicts: fix verification reopens a cluster a person
  // resolved, which the run announces as regressed. Read again when sending them if this read fails.
  const announce = notifies
    ? await clustersToAnnounce(db, id).catch((e) => {
        console.error('[notifications] clustersToAnnounce failed', e);
        return undefined;
      })
    : undefined;
  // The issues the run's failing tests name are linked first, so every step that reads a cluster's links counts
  // them. It never holds up the rollup the caller awaits.
  const linked = isEligibleRun(current, 'tracker')
    ? linkDeclaredIssues(db, id).catch((e) => console.error('[integrations] linkDeclaredIssues failed', e))
    : Promise.resolve();
  const analysis = analyzeFinishedRunInBackground(db, id, linked);
  void analysis.coverage.then(() =>
    inferRunOutcomes(db, id).catch((e) => console.error('[outcomes] inferRunOutcomes failed', e)),
  );
  if (notifies) {
    autoDiagnoseRun(db, run.projectId, id).catch((e) => console.error('[ai-diagnosis] autoDiagnoseRun failed', e));
  }
  // The issues the project's rules file go out first, so the run's notifications name them. They
  // wait for fix verification: a regression's reopen transition is then queued, and a rule does not
  // file a second issue beside the Done one it moves out of Done.
  const filing =
    notifies && isEligibleRun(current, 'tracker')
      ? analysis.fixed
          .then(() => runTrackerAutomation(db, id))
          .catch((e) => console.error('[integrations] runTrackerAutomation failed', e))
      : Promise.resolve();
  // A run the notifications use leaves out can still be the one the test management tool wants.
  if (isEligibleRun(current, 'test-management')) {
    void filing
      .then(() => runTestManagementSync(db, id))
      .catch((e) => console.error('[integrations] runTestManagementSync failed', e));
  }
  if (!notifies) {
    closePendingStatus(id, run.status ?? 'ended').catch((e) =>
      console.error('[pr-feedback] closePendingStatus failed', e),
    );
    return settle();
  }
  void filing.then(() =>
    emitRunNotifications(db, id, { announce }).catch((e) =>
      console.error('[notifications] emitRunNotifications failed', e),
    ),
  );
  // Healing's diff-rename step reads the locator breaks change coverage stores.
  void postRunPrFeedbackInBackground(db, id, analysis).then(() => maybeEnqueueHealActionInBackground(db, id));
  return settle();
}
