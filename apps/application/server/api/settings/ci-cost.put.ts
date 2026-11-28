import { getDatabase } from '../../database';
import { settingsChangedEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../utils/audit';
import { requireAuth } from '../../utils/auth';
import { CiCostError, resolveCiCost, saveCiCost } from '#shared/handlers/ci-cost';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Save the cost of a CI minute',
    description:
      'Sets the cost of one CI minute with `{ "cost": { "amount": 0.008, "currency": "USD" } }`, or clears it with `{ "cost": null }`. Refused with HTTP 409 while PIWI_CI_MINUTE_COST pins the value. Requires `settings:manage` (administrators only).',
    'x-required-permission': 'settings:manage',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const body = ((await readBody(event)) ?? {}) as { cost?: unknown };
  try {
    const db = await getDatabase();
    const before = await resolveCiCost(db);
    const saved = await saveCiCost(db, body);
    const changed = settingsChangedEvent('ci-cost', before, saved);
    if (changed) await recordAuditEvent(db, requestAuditActor(event, user), changed);
    return saved;
  } catch (error) {
    if (error instanceof CiCostError) throw apiError({ statusCode: error.statusCode, message: error.message });
    throw error;
  }
});
