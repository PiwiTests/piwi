/**
 * What the server supplies to the shared report-schedule handlers: the zone
 * schedules run in, a schedule owner's project access at run time, the
 * dashboard's public address and the Piwi version.
 */
import { eq } from 'drizzle-orm';
import type { H3Event } from 'h3';
import { users, type User } from '../../database/schema';
import type { DbClient } from '../../database';
import { getProjectScope } from '../project-access';
import { getRequestAccess, isAuthEnabled } from '../auth';
import { resolveLocaleSettings } from '../locale-settings';
import { scheduleTimeZone } from '#shared/reports/schedule';
import type { ProjectAccess } from '#shared/handlers/analytics/common';
import {
  canReadSnapshot,
  rescheduleReportSchedules,
  ReportScheduleError,
  type ReportActor,
} from '#shared/handlers/reports';
import { getAppSetting, setAppSetting } from '../app-settings';
import { ReportRequestError } from '#shared/reports/request';
import { apiError } from '../api-error';
import { isAdministrator } from '#shared/permissions';
import type { GenerateContext } from '#shared/handlers/reports';
import { canEncryptSecrets, decryptSecret, encryptSecret, getEncryptionKey, secretKeyNotConfigured } from '../crypto';
import { mintShareLink, shareLinksEnabled } from '../share-links';
import { dashboardVersion } from '../app-version';
import { siteBaseUrl } from '../site-url';

/** The instance time zone, or UTC when the instance leaves it to each browser. */
export async function reportScheduleTimeZone(db: DbClient): Promise<string> {
  return scheduleTimeZone((await resolveLocaleSettings(db)).timeZone);
}

/** The time zone the schedules' next firings were last computed in. */
const SCHEDULES_TIME_ZONE_SETTING = 'report_schedules_time_zone';

/**
 * The schedules' time zone, after moving their next firings onto it when it
 * changed since they were computed: through Settings, or through the
 * environment while the server was stopped. A write: callers check read-only
 * mode first.
 */
export async function syncReportScheduleTimeZone(db: DbClient): Promise<string> {
  const timeZone = await reportScheduleTimeZone(db);
  const stored = await getAppSetting<{ value?: string }>(db as any, SCHEDULES_TIME_ZONE_SETTING);
  if (stored?.value !== timeZone) {
    if (stored?.value) await rescheduleReportSchedules(db as any, timeZone);
    await setAppSetting(db as any, SCHEDULES_TIME_ZONE_SETTING, { value: timeZone });
  }
  return timeZone;
}

/**
 * Where a schedule's owner holds `permission` now: `report:write` for the
 * projects a firing covers, as the preview does, `share:create` for its share
 * link. A global schedule (no owner) covers every project.
 */
export async function scheduleOwnerAccess(
  db: DbClient,
  userId: number | null,
  permission: 'report:write' | 'share:create' = 'report:write',
): Promise<ProjectAccess> {
  if (userId === null) return 'all';
  const [user] = await db.select().from(users).where(eq(users.id, userId));
  if (!user) return new Set<number>();
  return getProjectScope(db, user, permission);
}

/**
 * Refuse a schedule that turns its share link on while secrets cannot be
 * sealed: the link's token travels encrypted in the outbox payload.
 */
export function requireSealableShareLink(body: unknown): void {
  const wanted =
    !!body && typeof body === 'object' && (body as { includeShareLink?: unknown }).includeShareLink === true;
  if (wanted && !canEncryptSecrets()) throw secretKeyNotConfigured();
}

/** The public address of the dashboard, for the links in a delivered report. */
export function reportBaseUrl(): string {
  return siteBaseUrl();
}

export function reportPiwiVersion(): string | null {
  return dashboardVersion() || null;
}

export async function reportActor(event: H3Event, user: User): Promise<ReportActor> {
  const authEnabled = isAuthEnabled(event);
  return {
    id: authEnabled ? user.id : null,
    isAdmin: !authEnabled || isAdministrator(await getRequestAccess(event)),
    authEnabled,
  };
}

/** Run a report-schedule handler, turning its refusals into API errors. */
export async function reportRoute<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ReportScheduleError) throw apiError({ statusCode: error.statusCode, message: error.message });
    if (error instanceof ReportRequestError) throw apiError({ statusCode: 400, message: error.message });
    throw error;
  }
}

/**
 * How a firing mints its snapshot's share link: the token, shown to nobody,
 * travels encrypted in the outbox payload to the email and Slack senders.
 * None while the owner lacks `share:create` on a covered project or secrets
 * cannot be sealed; undefined while share links are off.
 */
export function scheduledShareLinkMinter(db: DbClient): GenerateContext['mintShareLink'] {
  if (!shareLinksEnabled()) return undefined;
  return async (snapshotId, expiresAt, createdBy, projectIds) => {
    if (!canEncryptSecrets()) return null;
    if (!canReadSnapshot(projectIds, await scheduleOwnerAccess(db, createdBy, 'share:create'))) return null;
    const minted = await mintShareLink(db, {
      projectId: null,
      entityKind: 'report',
      entityId: snapshotId,
      createdBy,
      expiresAt,
    });
    return encryptSecret(minted.token, getEncryptionKey());
  };
}

/** The share link a delivery carries, or null (none minted, share links off since, or a key that changed). */
export function deliveredShareUrl(sealed: string | undefined): string | null {
  if (!sealed || !shareLinksEnabled()) return null;
  try {
    return `${reportBaseUrl()}/share/${decryptSecret(sealed, getEncryptionKey())}`;
  } catch {
    return null;
  }
}
