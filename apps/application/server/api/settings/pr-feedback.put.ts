import { getDatabase } from '../../database';
import { settingsChangedEvent } from '#shared/audit-events';
import { recordAuditEvent } from '#shared/handlers/audit-events';
import { requestAuditActor } from '../../utils/audit';
import { requireAuth } from '../../utils/auth';
import { setAppSetting, deleteAppSetting } from '../../utils/app-settings';
import { getPrFeedbackSettings } from '../../utils/scm/pr-feedback-settings';
import { githubAppStatus } from '../../utils/scm/github-app';
import {
  DEFAULT_PR_FEEDBACK,
  PR_FEEDBACK_KEY,
  resolvePrFeedbackSettings,
  type StoredPrFeedbackSettings,
} from '#shared/pr-feedback';
import { publicSiteUrl } from '#shared/site-url';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Save pull-request feedback settings',
    description:
      'Updates what Piwi posts back to a pull request when a run finishes. Send `settings: null` to reset to the built-in defaults (feedback off). Requires `settings:manage` (administrators only).',
    'x-required-permission': 'settings:manage',
  },
});

export default eventHandler(async (event) => {
  const user = await requireAuth(event);
  const db = await getDatabase();
  const before = await getPrFeedbackSettings(db);

  const body = (await readBody(event)) as { settings?: StoredPrFeedbackSettings | null };

  if (body.settings === null) {
    await deleteAppSetting(db, PR_FEEDBACK_KEY);
  } else {
    // Store the fully-resolved object so a partial payload can never leave a
    // half-configured state that posts something unintended to a pull request.
    await setAppSetting(db, PR_FEEDBACK_KEY, resolvePrFeedbackSettings(body.settings));
  }

  const settings = await getPrFeedbackSettings(db);
  const changed = settingsChangedEvent('pr-feedback', before, settings);
  if (changed) await recordAuditEvent(db, requestAuditActor(event, user), changed);
  return {
    settings,
    defaults: DEFAULT_PR_FEEDBACK,
    siteUrlConfigured: publicSiteUrl() !== null,
    githubApp: githubAppStatus(),
  };
});
