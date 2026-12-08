import { getDatabase } from '../../database';
import {
  capDiagnosisVersions,
  DEFAULT_ASSISTANT_RETENTION_DAYS,
  DEFAULT_REPORT_RETENTION_DAYS,
  deleteRunsOlderThan,
  pruneHealActions,
  pruneIntegrationActions,
  pruneAssistantConversations,
  pruneNotificationDeliveries,
  pruneReportSnapshots,
  pruneTestManagementCatalogs,
  reclaimSpace,
  retentionDays as keptDays,
  retentionMinRuns,
  sweepOrphans,
} from '../../utils/retention';
import { readOnlyNow } from '../../utils/operator-limits';
import { reclaimOrphanTraceBlobs, reclaimOrphanTraceResources } from '../../utils/delete-run-files';
import { reconcileRecentRollups } from '#shared/handlers/analytics/rollups';
import { emitTargetCrossings } from '../../utils/notifications/target-crossings';
import { pruneOutcomesOlderThan } from '../../utils/outcomes';
import { pruneMcpToolCalls } from '../../utils/mcp/write-log';
import { pruneMcpOAuth } from '../../utils/mcp-oauth';
import { endStaleRequests, pruneRunRequests } from '../../utils/run-requests';
import { endUnreportedCiDispatches, pruneCiDispatches } from '../../utils/ci-dispatches';
import { CI_DISPATCH_RETENTION_DAYS } from '#shared/ci-dispatches';
import { DEFAULT_CREDENTIAL_LOG_DAYS, pruneCredentialUses } from '../../utils/credentials';
import { DEFAULT_AUDIT_RETENTION_DAYS } from '#shared/audit-events';
import { pruneAuditEvents } from '#shared/handlers/audit-events';

/** Days of retained rollup rows the sweep recomputes before pruning. */
const RECONCILE_DAYS = 7;

function envInt(name: string): number | null {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export default defineTask({
  meta: {
    name: 'retention:sweep',
    description:
      'Reconcile the recent daily rollups and send the targets they cross, prune old test runs and hand-back outcomes (opt-in via the operator’s retention or PIWI_RETENTION_DAYS, a lowered one applying 14 days after it is set; kept runs and the newest PIWI_RETENTION_MIN_RUNS per project stay, and the pruned numbers stay in the rollups), settled notification deliveries, stored test cases of a test management project no binding names any more, report snapshots older than PIWI_RETENTION_REPORT_DAYS, assistant conversations idle for PIWI_ASSISTANT_RETENTION_DAYS, excess diagnosis versions, the credential log older than PIWI_RETENTION_CREDENTIAL_LOG_DAYS, the audit log older than PIWI_RETENTION_AUDIT_DAYS, run requests that ended or expired, CI dispatches older than 90 days (and those no run answered, marked unreported), trace blobs no execution has linked for a day, and expired MCP OAuth connections. Skipped while the instance is read-only',
  },
  async run() {
    const db = await getDatabase();
    if (await readOnlyNow(db)) return { result: { skipped: 'read-only' } };
    const result: Record<string, unknown> = {};

    // Destructive run pruning is strictly opt-in: unset or 0 = keep everything.
    // Kept runs and each project's newest runs are never pruned.
    const retentionDays = keptDays();

    // Recompute the retained rollup rows of the last days before pruning, so a
    // write path that missed the ingest hook is corrected while its runs exist.
    const reconcileDays = retentionDays && retentionDays > 0 ? Math.min(RECONCILE_DAYS, retentionDays) : RECONCILE_DAYS;
    try {
      const reconciled = await reconcileRecentRollups(db, reconcileDays);
      if (reconciled > 0) result.rollupCellsReconciled = reconciled;
    } catch (err) {
      console.error('[retention:sweep] rollup reconcile failed', err);
    }
    // A target can cross with no run: the oldest open cluster ages, a bad day leaves the 7 days.
    try {
      const crossed = await emitTargetCrossings(db, 'all');
      if (crossed > 0) result.targetsCrossed = crossed;
    } catch (err) {
      console.error('[retention:sweep] target crossings failed', err);
    }
    if (retentionDays && retentionDays > 0) {
      const { deletedRuns, deletedCases, skippedKept, skippedNewest } = await deleteRunsOlderThan(db, retentionDays, {
        keepNewestPerProject: retentionMinRuns(),
      });
      result.deletedRuns = deletedRuns;
      result.deletedCases = deletedCases;
      if (skippedKept > 0) result.keptRunsSkipped = skippedKept;
      if (skippedNewest > 0) result.newestRunsSkipped = skippedNewest;

      // Hand-back outcomes follow run retention; their daily counters stay.
      const outcomesPruned = await pruneOutcomesOlderThan(db, retentionDays);
      if (outcomesPruned > 0) result.outcomesPruned = outcomesPruned;
    }

    const orphans = await sweepOrphans(db);
    const orphanTotal = Object.values(orphans).reduce((a, b) => a + b, 0);
    if (orphanTotal > 0) result.orphansRemoved = orphanTotal;

    // Delete trace blobs no execution links (past a day's grace), then shared
    // trace resources nothing references any more (in fully-indexed projects).
    const orphanBlobs = await reclaimOrphanTraceBlobs(db);
    if (orphanBlobs > 0) result.orphanTraceBlobsRemoved = orphanBlobs;
    const orphanResources = await reclaimOrphanTraceResources(db);
    if (orphanResources > 0) result.orphanResourcesRemoved = orphanResources;

    const notificationDays = envInt('PIWI_RETENTION_NOTIFICATION_DAYS') ?? 30;
    if (notificationDays > 0) {
      const pruned = await pruneNotificationDeliveries(db, notificationDays);
      if (pruned > 0) result.deliveriesPruned = pruned;
    }

    const reportDays = envInt('PIWI_RETENTION_REPORT_DAYS') ?? DEFAULT_REPORT_RETENTION_DAYS;
    if (reportDays > 0) {
      const pruned = await pruneReportSnapshots(db, reportDays);
      if (pruned > 0) result.reportSnapshotsPruned = pruned;
    }

    const assistantDays = envInt('PIWI_ASSISTANT_RETENTION_DAYS') ?? DEFAULT_ASSISTANT_RETENTION_DAYS;
    if (assistantDays > 0) {
      const pruned = await pruneAssistantConversations(db, assistantDays);
      if (pruned > 0) result.assistantConversationsPruned = pruned;
    }

    const keepVersions = envInt('PIWI_RETENTION_DIAGNOSIS_VERSIONS') ?? 20;
    if (keepVersions > 0) {
      const pruned = await capDiagnosisVersions(db, keepVersions);
      if (pruned > 0) result.diagnosisVersionsPruned = pruned;
    }

    // Reuse the notification-outbox horizon for settled heal actions.
    if (notificationDays > 0) {
      const pruned = await pruneHealActions(db, notificationDays);
      if (pruned > 0) result.healActionsPruned = pruned;
    }

    // …and for settled integration actions.
    if (notificationDays > 0) {
      const pruned = await pruneIntegrationActions(db, notificationDays);
      if (pruned > 0) result.integrationActionsPruned = pruned;
    }

    // Test cases read from a test management tool for a project no binding names any more.
    const catalogsPruned = await pruneTestManagementCatalogs(db);
    if (catalogsPruned > 0) result.testManagementCatalogRowsPruned = catalogsPruned;

    // …and for the agents' write log.
    if (notificationDays > 0) {
      const pruned = await pruneMcpToolCalls(db, notificationDays);
      if (pruned > 0) result.mcpToolCallsPruned = pruned;
    }

    const credentialLogDays = envInt('PIWI_RETENTION_CREDENTIAL_LOG_DAYS') ?? DEFAULT_CREDENTIAL_LOG_DAYS;
    if (credentialLogDays > 0) {
      const pruned = await pruneCredentialUses(db, credentialLogDays);
      if (pruned > 0) result.credentialUsesPruned = pruned;
    }

    const auditDays = envInt('PIWI_RETENTION_AUDIT_DAYS') ?? DEFAULT_AUDIT_RETENTION_DAYS;
    if (auditDays > 0) {
      const pruned = await pruneAuditEvents(db, auditDays);
      if (pruned > 0) result.auditEventsPruned = pruned;
    }

    // …and for run requests that ended or expired, after ending those nobody can act on any more.
    const staleEnded = await endStaleRequests(db);
    if (staleEnded > 0) result.runRequestsEnded = staleEnded;
    if (notificationDays > 0) {
      const pruned = await pruneRunRequests(db, notificationDays);
      if (pruned > 0) result.runRequestsPruned = pruned;
    }

    // …and for CI dispatches: those no run answered, then the ones past their retention.
    const unreported = await endUnreportedCiDispatches(db);
    if (unreported > 0) result.ciDispatchesUnreported = unreported;
    const dispatchesPruned = await pruneCiDispatches(db, CI_DISPATCH_RETENTION_DAYS);
    if (dispatchesPruned > 0) result.ciDispatchesPruned = dispatchesPruned;

    // MCP clients' OAuth connections whose refresh token expired, with their API keys.
    const oauthEnded = await pruneMcpOAuth(db);
    if (oauthEnded > 0) result.mcpOAuthGrantsEnded = oauthEnded;

    const space = await reclaimSpace(db);
    if (space.attempted) result.spaceReclaim = space.note;

    if (Object.keys(result).length > 0) {
      console.info(`[retention:sweep] ${JSON.stringify(result)}`);
    }
    return { result };
  },
});
