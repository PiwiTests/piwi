import { getDatabase } from '../../database';
import { settingsChangedEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../utils/audit';
import { requireAuth } from '../../utils/auth';
import { setAppSetting, deleteAppSetting } from '../../utils/app-settings';
import { getAutoHealSettings } from '../../utils/heal/settings';
import { AUTO_HEAL_KEY, DEFAULT_AUTO_HEAL, resolveAutoHealSettings, type AutoHealSettings } from '#shared/auto-heal';
import { publicSiteUrl } from '#shared/site-url';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Save auto-heal settings',
    description:
      'Configure whether Piwi opens a fix pull request when a locator breaks on the default branch, and on which projects. Off by default, with an explicit per-project allowlist. Send `settings: null` to reset to the built-in defaults. Requires `settings:manage` (administrators only).',
    'x-required-permission': 'settings:manage',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();
  const before = await getAutoHealSettings(db);

  const body = (await readBody(event)) as { settings?: Partial<AutoHealSettings> | null };

  if (body.settings === null) {
    await deleteAppSetting(db, AUTO_HEAL_KEY);
  } else {
    // Store the fully-resolved object so a partial payload can never leave a
    // half-configured state that writes something unintended to a repository.
    await setAppSetting(db, AUTO_HEAL_KEY, resolveAutoHealSettings(body.settings));
  }

  const settings = await getAutoHealSettings(db);
  const changed = settingsChangedEvent('auto-heal', before, settings);
  if (changed) await recordAuditEvent(db, requestAuditActor(event, user), changed);
  return {
    settings,
    defaults: DEFAULT_AUTO_HEAL,
    siteUrlConfigured: publicSiteUrl() !== null,
  };
});
