import { getDatabase } from '../../database';
import { getAdminStats } from '#shared/handlers/admin';
import { requireAuth } from '../../utils/auth';
import { getDataLocation } from '../../utils/data-location';

defineRouteMeta({
  openAPI: {
    tags: ['Admin'],
    summary: 'Get admin statistics',
    description:
      'Returns aggregate statistics about projects, test runs, test cases and files (their tracked size), and where the database and the storage live. It reads no file in the storage folder: `GET /api/admin/storage/size-on-disk` measures its size on disk. Requires `storage:manage` (administrators only).',
    'x-required-permission': 'storage:manage',
  },
});

export default eventHandler(async (event) => {
  await requireAuth(event);

  const stats = await getAdminStats(await getDatabase());
  return { ...stats, ...getDataLocation() };
});
