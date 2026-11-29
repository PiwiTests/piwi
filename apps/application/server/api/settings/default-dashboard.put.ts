import { getDatabase } from '../../database';
import { settingsChangedEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../utils/audit';
import { requireAuth } from '../../utils/auth';
import { dashboardRoute } from '../../utils/dashboards';
import { getInstanceDefaultDashboard, setInstanceDefaultDashboard } from '#shared/handlers/dashboards';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Set the instance default dashboard',
    description:
      'Sets the dashboard `/analytics` opens for everyone who has not picked their own: `{ "dashboard": "executive" }` (a built-in key) or a shared saved dashboard’s id; `null` or `"overview"` restores Overview. Stored as the `analytics.default_dashboard` app setting. Requires `settings:manage` (administrators only).',
    'x-required-permission': 'settings:manage',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const body = ((await readBody(event)) ?? {}) as { dashboard?: unknown };
  return dashboardRoute(async () => {
    const db = await getDatabase();
    const before = await getInstanceDefaultDashboard(db);
    const saved = await setInstanceDefaultDashboard(db, body.dashboard ?? null);
    const changed = settingsChangedEvent('default-dashboard', before, saved.dashboard);
    if (changed) await recordAuditEvent(db, requestAuditActor(event, user), changed);
    return saved;
  });
});
