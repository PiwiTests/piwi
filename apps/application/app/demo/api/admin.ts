/**
 * Client-side implementation of the /api/admin endpoints for demo mode.
 *
 * Thin wrapper that delegates to the shared handler.
 */

import { compactDemoDb, getDemoDb } from '../db.client';
import { readDatabaseSpace } from '~~/server/utils/database-space';
import type { DatabaseCompaction, StorageSizeOnDisk } from '~~/types/api';
import { getAdminStats } from '#shared/handlers/admin';
import { getStorageAnalysis } from '#shared/handlers/admin-storage';
import { instanceLimitsOf } from '#shared/operator-limits';
import { getRunsInProgress, type InstanceActivity } from '#shared/handlers/admin-activity';

/** GET /api/admin/stats */
export async function apiGetAdminStats() {
  const stats = await getAdminStats(await getDemoDb());
  return {
    ...stats,
    databaseLocation: 'In-browser database (demo)',
    storageLocation: 'In-browser storage (demo)',
  };
}

/** GET /api/admin/storage */
export async function apiGetStorageAnalysis() {
  const db = await getDemoDb();
  const analysis = await getStorageAnalysis(db);
  return {
    ...analysis,
    databaseLocation: 'In-browser database (demo)',
    storageLocation: 'In-browser storage (demo)',
    quota: null,
    // The demo has no operator and no environment: every limit is its default.
    limits: instanceLimitsOf({}, {}, new Date()),
    database: await readDatabaseSpace(db),
  };
}

/** GET /api/admin/storage/size-on-disk: the demo stores its files in the browser, with no folder to measure. */
export async function apiGetStorageSizeOnDisk(): Promise<StorageSizeOnDisk> {
  return { storageSizeOnDisk: null, measuredAt: null };
}

/** POST /api/admin/database/compact: the server's full VACUUM, run on the in-browser database. */
export async function apiCompactDatabase(): Promise<DatabaseCompaction> {
  const db = await getDemoDb();
  const before = await compactDemoDb();
  const database = await readDatabaseSpace(db);
  return { freedBytes: Math.max(0, before - database.fileBytes), database };
}

/**
 * GET /api/admin/activity: the demo's runs in progress. The in-browser demo has no server to restart, so it counts no
 * request, diagnosis, answer or stream.
 */
export async function apiGetAdminActivity(): Promise<InstanceActivity> {
  return {
    runsInProgress: await getRunsInProgress(await getDemoDb()),
    requestsInProgress: 0,
    diagnosesInProgress: 0,
    assistantAnswersInProgress: 0,
    openEventStreams: 0,
  };
}
