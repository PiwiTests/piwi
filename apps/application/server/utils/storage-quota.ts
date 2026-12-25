import { eq, sql, type SQL } from 'drizzle-orm';
import type { DrizzleDB } from '#shared/handlers/db';
import {
  FILES_REFUSED_MESSAGE,
  RUNS_REFUSED_MESSAGE,
  nextStorageOver,
  nextStorageWarning,
  readStorageOver,
  readStorageWarningLevel,
  storageQuotaStateOf,
  storageWarningTitle,
  type StorageQuotaState,
  type StorageWarningLevel,
} from '#shared/storage-quota';
import { heldOperatorLimits, storageQuotaSetting } from '#shared/operator-limits';
import { idRanges, letOthersRun } from '#shared/handlers/id-ranges';
import { utcDaySql } from '#shared/utils/utc-day-sql';
import { getDialect } from '../database';
import { files, storageTotals, testRuns, traceBlobs, traceResourceDays, traceResources } from '../database/schema';
import { administratorEmails } from './administrators';
import { apiError } from './api-error';
import { deleteAppSetting, getAppSetting, setAppSetting } from './app-settings';
import { isReadOnly } from './operator-limits';

/**
 * The stored bytes against `PIWI_STORAGE_QUOTA_BYTES`. The total is the `storage_totals` rows, which the database's
 * triggers keep as files, trace blobs and trace resources are written and deleted (counted as Settings → Storage
 * counts them), and as runs' results arrive and runs are deleted (`test_runs.results_bytes`), and
 * `reconcileStorageTotal` recounts each night. `storageQuotaState` says what the quota refuses: files once the total
 * reaches it, new runs past its ceiling. `watchStorageQuota` tells the administrators, by email, each time the usage
 * crosses 80% or 95% of the quota, the quota itself and the ceiling.
 */

/** The `app_settings` key of the level the administrators were last told of. */
const TOLD_KEY = 'storage_quota_warning';

/** The `app_settings` key of when the instance went over its quota, its bytes then and that quota (`StorageOver`). */
const OVER_KEY = 'storage_quota_over';

let warnedUnusable = false;

/**
 * The quota in bytes: the operator's (`/api/operator/limits`), else `PIWI_STORAGE_QUOTA_BYTES`, else null. A variable
 * that is not a whole number of at least 1 MiB sets none, said once in the log.
 */
export function storageQuotaBytes(): number | null {
  const setting = storageQuotaSetting(heldOperatorLimits(), process.env);
  if (setting.source === 'default' && process.env.PIWI_STORAGE_QUOTA_BYTES?.trim() && !warnedUnusable) {
    warnedUnusable = true;
    console.warn('[storage] PIWI_STORAGE_QUOTA_BYTES is not a whole number of bytes, 1 MiB at least: no quota is set.');
  }
  return setting.value;
}

/** The bytes Settings → Storage counts, and the runs' results, as the triggers keep them. */
export async function storageUsedBytes(db: DrizzleDB): Promise<number> {
  const [row] = await db.select({ bytes: sql<number>`coalesce(sum(${storageTotals.bytes}), 0)` }).from(storageTotals);
  return Number(row?.bytes ?? 0);
}

/**
 * The bytes counted from the tables themselves: the same rule as the triggers, Settings → Storage's and the results. The
 * pool's come from its days, never from its millions of rows: {@link reconcileTraceResourceDays} recounts those, today's
 * once it is over.
 */
const COUNTED_BYTES = sql`(SELECT coalesce(sum(CASE WHEN ${files.blobId} IS NULL THEN coalesce(${files.size}, 0) ELSE 0 END), 0) FROM ${files})
  + (SELECT coalesce(sum(coalesce(${traceBlobs.storedSize}, ${traceBlobs.size})), 0) FROM ${traceBlobs})
  + (SELECT coalesce(sum(${traceResourceDays.bytes}), 0) FROM ${traceResourceDays})
  + (SELECT coalesce(sum(${testRuns.resultsBytes}), 0) FROM ${testRuns})`;

/** The pool's bytes by project and UTC day, as `trace_resource_days` holds them. */
async function traceResourceDayBytes(db: DrizzleDB): Promise<Map<string, number>> {
  const days = await db.select().from(traceResourceDays);
  return new Map(days.map(({ projectId, day, bytes }) => [`${projectId}:${day}`, bytes]));
}

/**
 * Recounts `trace_resource_days` from the pool's rows and puts right the days its triggers missed (a restore, a table
 * rebuilt without them). The pool is read one range of ids at a time, outside a transaction, so traces are stored and
 * deleted meanwhile. Only the days before today are corrected: they gain no resource, so one that holds as many bytes
 * after the count as before it did not change; one that lost some is left for the next recount. A day is written only
 * while it still holds the bytes it was compared by, so another recount that runs at once corrects nothing twice.
 * Returns how many days it corrected.
 */
export async function reconcileTraceResourceDays(db: DrizzleDB): Promise<number> {
  const today = Math.floor(Date.now() / 86_400_000);
  const before = await traceResourceDayBytes(db);
  const counted = new Map<string, number>();
  for await (const range of idRanges(db, traceResources)) {
    const groups = await db
      .select({
        projectId: traceResources.projectId,
        day: utcDaySql(traceResources.createdAt),
        bytes: sql<number>`sum(${traceResources.size})`,
      })
      .from(traceResources)
      .where(range)
      .groupBy(sql`1`, sql`2`);
    for (const { projectId, day, bytes } of groups) {
      const key = `${projectId}:${Number(day)}`;
      counted.set(key, (counted.get(key) ?? 0) + Number(bytes));
    }
  }

  let corrected = 0;
  const after = await traceResourceDayBytes(db);
  for (const key of new Set([...counted.keys(), ...after.keys()])) {
    const kept = after.get(key) ?? 0;
    const bytes = counted.get(key) ?? 0;
    const [projectId, day] = key.split(':').map(Number) as [number, number];
    if (bytes === kept || day >= today || kept !== (before.get(key) ?? 0)) continue;
    if (corrected > 0) await letOthersRun();
    await db
      .insert(traceResourceDays)
      .values({ projectId, day, bytes })
      .onConflictDoUpdate({
        target: [traceResourceDays.projectId, traceResourceDays.day],
        set: { bytes },
        setWhere: eq(traceResourceDays.bytes, kept),
      });
    corrected++;
  }
  // The days whose resources are all gone.
  await db.delete(traceResourceDays).where(eq(traceResourceDays.bytes, 0));
  return corrected;
}

/**
 * Recounts the total from the tables: slot 0 takes the count and every other slot 0, so what the triggers missed (a
 * row written while they did not exist, a restore) is put right, and a missing slot is made again. On PostgreSQL the
 * table is locked first, which waits for the writes in flight to end and holds the next ones until the count is
 * written, so none of them is lost. Answers the total.
 */
export async function reconcileStorageTotal(db: DrizzleDB): Promise<number> {
  const postgres = getDialect() === 'postgres';
  // The rows the triggers write to: one on SQLite, 16 on PostgreSQL, where a session writes to `pid % 16`.
  const slots = postgres ? 16 : 1;
  await db
    .insert(storageTotals)
    .values(Array.from({ length: slots }, (_, slot) => ({ slot, bytes: 0 })))
    .onConflictDoNothing();
  await db.transaction(async (tx) => {
    if (postgres) {
      // The client is typed as SQLite's; on PostgreSQL its transaction runs raw SQL with `execute`.
      await (tx as unknown as { execute(query: SQL): Promise<unknown> }).execute(
        sql`LOCK TABLE ${storageTotals} IN EXCLUSIVE MODE`,
      );
    }
    // A statement of its own, after the lock: it counts what the writes it waited for committed.
    await tx
      .update(storageTotals)
      .set({ bytes: sql`CASE WHEN ${storageTotals.slot} = 0 THEN (${COUNTED_BYTES}) ELSE 0 END` });
  });
  return storageUsedBytes(db);
}

/**
 * Compares the total with the quota and its ceiling, keeping `storage_quota_over` current (`storageQuotaState`), and,
 * when the usage crosses a level the administrators were not told of, tells each by `tell`, which answers whether the
 * message went out. The level counts as told once one did: until then, without SMTP or with every message refused,
 * each later watch tries again. Answers what it found, or null without a quota, which clears `storage_quota_over`.
 */
export async function watchStorageQuota(
  db: DrizzleDB,
  tell: (to: string, state: StorageQuotaState, level: Exclude<StorageWarningLevel, 0>) => Promise<boolean>,
  quotaBytes: number | null = storageQuotaBytes(),
): Promise<{ usedBytes: number; told: StorageWarningLevel; announced: boolean; state: StorageQuotaState } | null> {
  if (!quotaBytes) {
    if ((await getAppSetting(db, OVER_KEY)) !== null) await deleteAppSetting(db, OVER_KEY);
    return null;
  }
  const state = await storageQuotaState(db, quotaBytes);
  if (!state) return null;
  const { usedBytes } = state;
  const before = readStorageWarningLevel((await getAppSetting<{ told: unknown }>(db, TOLD_KEY))?.told);
  const next = nextStorageWarning(before, usedBytes, state.quotaBytes, state.over?.ceilingBytes ?? null);
  let announced = false;
  if (next.announce && next.told !== 0) {
    const level = next.told;
    const results = await Promise.allSettled((await administratorEmails(db)).map((to) => tell(to, state, level)));
    announced = results.some((result) => result.status === 'fulfilled' && result.value);
    const failed = results.filter((result) => result.status === 'rejected').length;
    if (failed) console.error(`[storage] ${failed} administrator(s) could not be told: ${storageWarningTitle(level)}`);
  }
  const told = next.announce && !announced ? before : next.told;
  if (told !== before) await setAppSetting(db, TOLD_KEY, { told });
  return { usedBytes, told, announced, state };
}

/**
 * The quota against the stored bytes, and what it refuses, keeping `storage_quota_over` current (`nextStorageOver`):
 * written by the first check that finds the bytes at the quota, or over a quota that changed, and removed by the first
 * that finds them below, so a check that changes nothing writes nothing, and one while the instance is read-only
 * neither. Null without a quota, which reads nothing.
 */
export async function storageQuotaState(
  db: DrizzleDB,
  quotaBytes: number | null = storageQuotaBytes(),
  now = new Date(),
): Promise<StorageQuotaState | null> {
  if (!quotaBytes) return null;
  const usedBytes = await storageUsedBytes(db);
  const setting = await getAppSetting(db, OVER_KEY);
  const stored = readStorageOver(setting);
  const over = nextStorageOver(stored, usedBytes, quotaBytes, now);
  if (!isReadOnly()) {
    if (over && over !== stored) await setAppSetting(db, OVER_KEY, over);
    else if (!over && setting !== null) await deleteAppSetting(db, OVER_KEY);
  }
  return storageQuotaStateOf(quotaBytes, usedBytes, over);
}

/** The 409 of a request whose files the quota refuses: it stores nothing of them. */
export function filesRefusedError() {
  return apiError({ statusCode: 409, errorCode: 'STORAGE_QUOTA_FILES_REFUSED', message: FILES_REFUSED_MESSAGE });
}

/** The 409 of a request that would create a run past the ceiling. */
export function runsRefusedError() {
  return apiError({ statusCode: 409, errorCode: 'STORAGE_QUOTA_EXCEEDED', message: RUNS_REFUSED_MESSAGE });
}

/** Refuses a request that brings files (409 `STORAGE_QUOTA_FILES_REFUSED`) while the quota is reached. */
export async function refuseFilesAtQuota(db: DrizzleDB): Promise<void> {
  if ((await storageQuotaState(db))?.filesRefused) throw filesRefusedError();
}

/** Refuses a request that creates a run (409 `STORAGE_QUOTA_EXCEEDED`) past the ceiling. */
export async function refuseRunsPastCeiling(db: DrizzleDB): Promise<void> {
  if ((await storageQuotaState(db))?.runsRefused) throw runsRefusedError();
}

/**
 * Refuses an import, which creates a run with its files: past the ceiling as a run (`STORAGE_QUOTA_EXCEEDED`), at
 * the quota for its files (`STORAGE_QUOTA_FILES_REFUSED`).
 */
export async function refuseImportAtQuota(db: DrizzleDB): Promise<void> {
  const state = await storageQuotaState(db);
  if (state?.runsRefused) throw runsRefusedError();
  if (state?.filesRefused) throw filesRefusedError();
}
