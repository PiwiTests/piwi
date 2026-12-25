import { getDatabase } from '../../database';
import { reconcileStorageTotal, reconcileTraceResourceDays, storageUsedBytes } from '../../utils/storage-quota';
import { readOnlyNow } from '../../utils/operator-limits';

export default defineTask<unknown>({
  meta: {
    name: 'storage:reconcile',
    description:
      'Recount the pooled trace resources by project and day, then the stored bytes from the files, trace blobs, those days and the results of runs, putting right what the running totals missed. Skipped while the instance is read-only',
  },
  async run() {
    const db = await getDatabase();
    if (await readOnlyNow(db)) return { result: { skipped: 'read-only' } };
    // A project deleted during this recount can fail it: the total is recounted all the same.
    let days = 0;
    try {
      days = await reconcileTraceResourceDays(db);
      if (days > 0) console.info(`[storage:reconcile] corrected the pooled trace resources of ${days} day(s)`);
    } catch (error) {
      console.error('[storage:reconcile] recounting the pooled trace resources failed:', error);
    }
    const before = await storageUsedBytes(db);
    const after = await reconcileStorageTotal(db);
    if (after !== before) console.info(`[storage:reconcile] the running total was ${before} bytes, recounted ${after}`);
    return { result: { before, after, days } };
  },
});
