import type { H3Event } from 'h3';
import type { AuditActor } from '#shared/audit-events';
import { rateLimitClientIp } from './rate-limit';

/**
 * The client's address, as the rate limits read it (`PIWI_TRUST_PROXY`); null when the request has none, or when the
 * event carries no Node request (an event built in a test or by an internal call).
 */
export function auditClientIp(event: H3Event): string | null {
  if (!event.node?.req) return null;
  const ip = rateLimitClientIp(event);
  return ip === 'unknown' ? null : ip;
}

/**
 * Who a request acts as in the audit log: its signed-in user, through the API key it came with, or nobody on an
 * instance without sign-in (whose virtual administrator has id 0).
 */
export function requestAuditActor(
  event: H3Event,
  user: { id: number; username: string } | null | undefined,
): AuditActor {
  const ip = auditClientIp(event);
  if (!user || user.id <= 0) return { kind: 'anonymous', ip };
  return {
    kind: 'user',
    userId: user.id,
    apiKeyId: (event.context?.apiKeyId as number | undefined) ?? null,
    name: user.username,
    ip,
  };
}

/** The operator, for a request its token made. */
export function operatorAuditActor(event: H3Event): AuditActor {
  return { kind: 'operator', ip: auditClientIp(event) };
}
