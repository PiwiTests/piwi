import { requireAuth } from '../../../utils/auth';
import { getStorageSizeOnDisk } from '../../../utils/data-location';
import type { StorageSizeOnDisk } from '../../../../types/api';

defineRouteMeta({
  openAPI: {
    tags: ['Admin'],
    summary: 'Get the storage size on disk',
    description:
      'Returns `storageSizeOnDisk`: the bytes under the local storage folder, measured file by file (null on S3), which exceed `totalBytes` of `GET /api/admin/storage` when untracked files linger. The walk takes minutes on a folder of millions of files: requests that arrive during one wait for it, unless a stored file was deleted since it began. Requires `storage:manage` (administrators only).',
    'x-required-permission': 'storage:manage',
  },
});

export default eventHandler(async (event): Promise<StorageSizeOnDisk> => {
  await requireAuth(event);
  return { storageSizeOnDisk: await getStorageSizeOnDisk() };
});
