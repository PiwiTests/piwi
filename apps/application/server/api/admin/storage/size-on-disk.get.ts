import { requireAuth } from '../../../utils/auth';
import { getStorageSizeOnDisk } from '../../../utils/data-location';
import type { StorageSizeOnDisk } from '../../../../types/api';

defineRouteMeta({
  openAPI: {
    tags: ['Admin'],
    summary: 'Get the storage size on disk',
    description:
      'Returns `storageSizeOnDisk`: the bytes under the local storage folder, measured file by file (null on S3), which exceed `totalBytes` of `GET /api/admin/storage` when untracked files linger, and `measuredAt`, when the measure ended (null on S3). The walk takes minutes on a folder of millions of files: requests that arrive during one wait for it, and its measure answers the requests of the next 5 minutes, unless a stored file was deleted since it began. `fresh=true` measures again instead of answering a measure already taken. Requires `storage:manage` (administrators only).',
    parameters: [
      {
        in: 'query',
        name: 'fresh',
        required: false,
        schema: { type: 'boolean' },
        description: 'Walk the folder again instead of answering the measure of the last 5 minutes.',
      },
    ],
    'x-required-permission': 'storage:manage',
  },
});

export default eventHandler(async (event): Promise<StorageSizeOnDisk> => {
  await requireAuth(event);
  const size = await getStorageSizeOnDisk({ fresh: getQuery(event).fresh === 'true' });
  return { storageSizeOnDisk: size?.bytes ?? null, measuredAt: size?.measuredAt ?? null };
});
