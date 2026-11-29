import { getDatabase } from '../../database';
import { settingsChangedEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../utils/audit';
import { requireAuth } from '../../utils/auth';
import { setAppSetting, deleteAppSetting } from '../../utils/app-settings';
import { resolveLocaleSettings } from '../../utils/locale-settings';
import { rescheduleReportSchedules } from '#shared/handlers/reports';
import { scheduleTimeZone } from '#shared/reports/schedule';
import { LOCALE_SETTING_KEY, TIME_ZONE_SETTING_KEY, coerceLocale, coerceTimeZone } from '#shared/i18n/locale-format';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Save date & time localization settings',
    description:
      'Sets the instance-default locale and/or time zone for formatting dates and times. A field accepts a BCP-47 locale / IANA time zone, the keyword "auto" (follow the browser), or null to reset it to the built-in default. A field pinned by PIWI_LOCALE / PIWI_TIME_ZONE is env-managed and any write to it is refused with HTTP 409. Requires `settings:manage` (administrators only).',
    'x-required-permission': 'settings:manage',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();

  const current = await resolveLocaleSettings(db);
  const body = (await readBody(event)) as { locale?: string | null; timeZone?: string | null };

  // Both fields are checked before either is written.
  if (body.locale !== undefined && current.localeEnvManaged) {
    throw apiError({ statusCode: 409, message: 'The locale is managed by the PIWI_LOCALE environment variable' });
  }
  if (body.timeZone !== undefined && current.timeZoneEnvManaged) {
    throw apiError({
      statusCode: 409,
      message: 'The time zone is managed by the PIWI_TIME_ZONE environment variable',
    });
  }
  const locale = body.locale == null ? null : coerceLocale(body.locale);
  if (body.locale != null && !locale) throw apiError({ statusCode: 400, message: `Invalid locale: ${body.locale}` });
  const timeZone = body.timeZone == null ? null : coerceTimeZone(body.timeZone);
  if (body.timeZone != null && !timeZone) {
    throw apiError({ statusCode: 400, message: `Invalid time zone: ${body.timeZone}` });
  }

  if (body.locale !== undefined) {
    if (locale) await setAppSetting(db, LOCALE_SETTING_KEY, { value: locale });
    else await deleteAppSetting(db, LOCALE_SETTING_KEY);
  }
  if (body.timeZone !== undefined) {
    if (timeZone) await setAppSetting(db, TIME_ZONE_SETTING_KEY, { value: timeZone });
    else await deleteAppSetting(db, TIME_ZONE_SETTING_KEY);
  }

  const resolved = await resolveLocaleSettings(db);
  const changed = settingsChangedEvent('localization', current, resolved);
  if (changed) await recordAuditEvent(db, requestAuditActor(event, user), changed);
  // Report schedules fire in the instance time zone: move their next firings onto the new one.
  if (body.timeZone !== undefined && resolved.timeZone !== current.timeZone) {
    await rescheduleReportSchedules(db as any, scheduleTimeZone(resolved.timeZone));
  }
  return resolved;
});
