import { getDatabase, getDialect } from '../../../database';
import { requireAuth } from '../../../utils/auth';
import { readDatabaseSpace } from '../../../utils/database-space';
import { inlineStepsMoved } from '../../../utils/execution-steps';
import { reclaimSpace } from '../../../utils/retention';
import type { DatabaseCompaction } from '../../../../types/api';

defineRouteMeta({
  openAPI: {
    tags: ['Admin'],
    summary: 'Compact the database',
    description:
      'Runs a full `VACUUM` on the SQLite database: it rewrites the file without its free pages, giving them back to the filesystem, and turns incremental auto-vacuum on, so the database gives free pages back by itself from then on. The server answers no other request while it runs, health checks included (about 10 seconds per gigabyte of data that stays), and it needs free memory and disk about the size of that data. Returns `freedBytes` and `database`, the file once compacted: `{ fileBytes, freeBytes, autoVacuum }`. Answers 409 on PostgreSQL, whose autovacuum reuses the space, and until the steps stored inline have moved to their own table at startup and the space that move freed has been given back: that move frees most of the file, and the `VACUUM` would need memory for all of it. Requires `storage:manage` (administrators only).',
    'x-required-permission': 'storage:manage',
  },
});

export default eventHandler(async (event): Promise<DatabaseCompaction> => {
  await requireAuth(event);

  if (getDialect() !== 'sqlite') {
    throw apiError({ statusCode: 409, message: 'PostgreSQL reuses the space through its autovacuum' });
  }
  const db = await getDatabase();
  if (!(await inlineStepsMoved(db as never))) {
    throw apiError({
      statusCode: 409,
      message:
        'The stored steps are still moving to their own table: compact once the move has finished, with far less memory',
    });
  }
  const before = await readDatabaseSpace(db as never);
  await reclaimSpace(db, { full: true });
  const database = await readDatabaseSpace(db as never);
  return { freedBytes: Math.max(0, before.fileBytes - database.fileBytes), database };
});
