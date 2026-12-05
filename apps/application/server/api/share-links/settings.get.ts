import { requireAuth } from '../../utils/auth';
import { resolveShareLinkMaxTtlDays, shareLinksEnabled } from '../../utils/share-links';
import { canEncryptSecrets } from '../../utils/crypto';

defineRouteMeta({
  openAPI: {
    tags: ['Share Links'],
    summary: 'Share-link settings',
    description:
      'Whether share links are enabled on this instance, the longest allowed link lifetime in days (0 = links may be minted without an expiry), and whether a report schedule can send one (`scheduledLinks`: its token is sealed with `PIWI_SECRET_KEY`).',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  await requireAuth(event);
  return {
    enabled: shareLinksEnabled(),
    maxTtlDays: resolveShareLinkMaxTtlDays(),
    scheduledLinks: canEncryptSecrets(),
  };
});
