import { getDatabase } from '../../database';
import { requireAuth } from '../../utils/auth';
import { getPrFeedbackSettings } from '../../utils/scm/pr-feedback-settings';
import { githubAppStatus } from '../../utils/scm/github-app';
import { DEFAULT_PR_FEEDBACK } from '#shared/pr-feedback';
import { publicSiteUrl } from '#shared/site-url';

defineRouteMeta({
  openAPI: {
    tags: ['Settings'],
    summary: 'Get pull-request feedback settings',
    description:
      'Returns the settings controlling the run summary Piwi posts back to a pull request (comment, commit status and check run), plus the built-in defaults. `siteUrlConfigured` reports whether PIWI_SITE_URL is set — without it the feature stays inert, because comment links would be unusable. `githubApp` says whether a GitHub App is configured (`PIWI_GITHUB_APP_ID` and `PIWI_GITHUB_APP_PRIVATE_KEY`) and on which host: only an App publishes check runs. Requires `settings:manage` (administrators only).',
    'x-required-permission': 'settings:manage',
  },
});

export default eventHandler(async (event) => {
  await requireAuth(event);
  const db = await getDatabase();
  const settings = await getPrFeedbackSettings(db);
  return {
    settings,
    defaults: DEFAULT_PR_FEEDBACK,
    siteUrlConfigured: publicSiteUrl() !== null,
    githubApp: githubAppStatus(),
  };
});
