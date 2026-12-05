/** What `GET /api/share-links/settings` answers. */
export interface ShareLinkSettings {
  enabled: boolean;
  /** The longest link lifetime in days; `0` allows links with no expiry. */
  maxTtlDays: number;
  /** Whether a report schedule can send a share link: its token travels sealed with `PIWI_SECRET_KEY`. */
  scheduledLinks: boolean;
}

/**
 * Whether the dashboard mints share links: the switches that put a link in a
 * report or an issue, and the Share dialog's create form. Only where the
 * instance turns them on (`PIWI_SHARE_LINKS_ENABLED`), and never in the
 * desktop app, whose server has no public address, nor in the demo, which has
 * no server to open a link. The **Share** button and the *Live dashboard
 * links* item follow `shareButtonOffered`.
 */
export function shareLinksOffered(where: { enabled: boolean; desktop: boolean; demo: boolean }): boolean {
  return where.enabled && !where.desktop && !where.demo;
}

/**
 * Whether a page offers its **Share** button and its *Live dashboard links*:
 * where the dashboard offers share links, and in the demo too, which lists the
 * links it seeded without minting one.
 */
export function shareButtonOffered(where: { enabled: boolean; desktop: boolean; demo: boolean }): boolean {
  return shareLinksOffered(where) || (where.demo && !where.desktop);
}
