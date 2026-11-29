import { getDatabase } from '../../../../database';
import { connectionAuditEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../../../utils/audit';
import { requireAuth } from '../../../../utils/auth';
import { clearWebhookToken, getConnectionRow } from '../../../../utils/integrations/connections';
import { providerHasCapability } from '#shared/integrations/registry';
import { requireRouteId } from '../../../../utils/project-access';

defineRouteMeta({
  openAPI: {
    tags: ['Integrations'],
    summary: 'Disable the inbound webhook',
    description:
      'Clear the connection webhook secret, turning the inbound webhook off. A provider with no inbound webhook answers HTTP 400. Requires `connections:manage` (administrators only).',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
    'x-required-permission': 'connections:manage',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const id = requireRouteId(event, 'id', 'connection ID');

  const db = await getDatabase();
  const row = await getConnectionRow(db, id);
  if (!row) throw apiError({ statusCode: 404, message: 'Connection not found' });
  if (!providerHasCapability(row.provider, 'webhook')) {
    throw apiError({ statusCode: 400, message: 'This provider has no inbound webhook' });
  }

  await clearWebhookToken(db, id);
  await recordAuditEvent(
    db,
    requestAuditActor(event, user),
    connectionAuditEvent('connection.webhook-token-cleared', row),
  );
  return { success: true };
});
