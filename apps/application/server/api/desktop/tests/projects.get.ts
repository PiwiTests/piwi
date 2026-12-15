// Desktop-only: the projects whose folder the desktop app links, for the Runs
// window's Tests panel to pick from. Responds 404 on the normal server build.
import { inArray } from 'drizzle-orm';
import { basename } from 'node:path';
import { getDatabase } from '../../../database';
import { projects } from '../../../database/schema';
import { requireAuth } from '../../../utils/auth';
import { apiError } from '../../../utils/api-error';
import { desktopLinkedFolders } from '../../../utils/desktop-links';

defineRouteMeta({
  openAPI: {
    tags: ['System'],
    summary: 'The projects with a linked folder (desktop app)',
    description:
      'Desktop build only — 404 on the server build. Answers `{ projects: [{ projectId, name, folderName }] }`: each project of this app whose folder the desktop app links, by name, with its folder’s name (never its path), in name order.',
    'x-required-permission': 'signed-in',
  },
});

export default eventHandler(async (event) => {
  if (!process.env.PIWI_DESKTOP_TOKEN) throw apiError({ statusCode: 404, message: 'Desktop build only' });
  await requireAuth(event);
  const links = desktopLinkedFolders();
  if (!links.length) return { projects: [] };
  const db = await getDatabase();
  const rows = await db
    .select({ id: projects.id, name: projects.name, label: projects.label })
    .from(projects)
    .where(
      inArray(
        projects.id,
        links.map((link) => link.id),
      ),
    );
  const names = new Map(rows.map((row) => [row.id, row.label || row.name]));
  const listed = links.flatMap((link) => {
    const name = names.get(link.id);
    return name === undefined ? [] : [{ projectId: link.id, name, folderName: basename(link.path) }];
  });
  listed.sort((a, b) => a.name.localeCompare(b.name) || a.projectId - b.projectId);
  return { projects: listed };
});
