/**
 * A SQLite database's size and the part of it that holds no data, read from its pragmas. SQLite only: PostgreSQL has
 * no such file. Shared by the server and the demo mirror.
 */
import { sql } from 'drizzle-orm';
import type { DrizzleDB } from '#shared/handlers/db';
import type { DatabaseSpace } from '../../types/api';

const AUTO_VACUUM_MODES = ['none', 'full', 'incremental'] as const;

export async function readDatabaseSpace(db: DrizzleDB): Promise<DatabaseSpace> {
  const [row] = await db
    .select({
      pageSize: sql<number>`page_size`,
      pageCount: sql<number>`page_count`,
      freePages: sql<number>`freelist_count`,
      autoVacuum: sql<number>`auto_vacuum`,
    })
    .from(sql`pragma_page_size(), pragma_page_count(), pragma_freelist_count(), pragma_auto_vacuum()`);
  const pageSize = Number(row?.pageSize ?? 0);
  return {
    fileBytes: Number(row?.pageCount ?? 0) * pageSize,
    freeBytes: Number(row?.freePages ?? 0) * pageSize,
    autoVacuum: AUTO_VACUUM_MODES[Number(row?.autoVacuum ?? 0)] ?? 'none',
  };
}
