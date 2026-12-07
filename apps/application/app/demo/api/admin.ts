/**
 * Client-side implementation of the /api/admin endpoints for demo mode.
 *
 * Thin wrapper that delegates to the shared handler.
 */

import { sql } from 'drizzle-orm';
import { getDemoDb } from '../db.client';
import { readDatabaseSpace } from '~~/server/utils/database-space';
import type { DatabaseCompaction } from '~~/types/api';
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
    storageSizeOnDisk: null,
    databaseLocation: 'In-browser database (demo)',
    storageLocation: 'In-browser storage (demo)',
    quota: null,
    // The demo has no operator and no environment: every limit is its default.
    limits: instanceLimitsOf({}, {}, new Date()),
    database: await readDatabaseSpace(db),
  };
}

/** POST /api/admin/database/compact: the server's full VACUUM, run on the in-browser database. */
export async function apiCompactDatabase(): Promise<DatabaseCompaction> {
  const db = await getDemoDb();
  const before = await readDatabaseSpace(db);
  await db.run(sql`PRAGMA auto_vacuum = INCREMENTAL`);
  await db.run(sql`VACUUM`);
  const database = await readDatabaseSpace(db);
  return { freedBytes: Math.max(0, before.fileBytes - database.fileBytes), database };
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
