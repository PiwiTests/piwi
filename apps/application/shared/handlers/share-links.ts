/**
 * The share-link reads and the revoke the server's routes and the demo share: a link as the dashboard lists it
 * (everything but the token's hash) and its revocation. Minting and resolving a token stay on the server.
 */
import { and, desc, eq, isNull } from 'drizzle-orm';
import { shareLinks, type ShareLink } from '../../server/database/schema';
import type { ExportKind } from '#shared/export/types';
import type { DrizzleDB } from './db';

/**
 * What a share link opens: an execution or a failure cluster (an offline
 * export), a report snapshot (its stored quality report), or a saved
 * dashboard (rendered live as a quality report at every view).
 */
export type ShareLinkKind = ExportKind | 'report' | 'dashboard';

/** UI-facing row — everything except the hash, which never leaves the server. */
export interface ShareLinkSummary {
  id: number;
  entityKind: string;
  entityId: number;
  tokenPrefix: string;
  createdBy: number | null;
  createdAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastViewedAt: Date | null;
  viewCount: number;
}

function toSummary(link: ShareLink): ShareLinkSummary {
  return {
    id: link.id,
    entityKind: link.entityKind,
    entityId: link.entityId,
    tokenPrefix: link.tokenPrefix,
    createdBy: link.createdBy,
    createdAt: link.createdAt,
    expiresAt: link.expiresAt,
    revokedAt: link.revokedAt,
    lastViewedAt: link.lastViewedAt,
    viewCount: link.viewCount,
  };
}

export async function listEntityShareLinks(
  db: DrizzleDB,
  entityKind: ShareLinkKind,
  entityId: number,
): Promise<ShareLinkSummary[]> {
  const rows = await db
    .select()
    .from(shareLinks)
    .where(and(eq(shareLinks.entityKind, entityKind), eq(shareLinks.entityId, entityId)))
    .orderBy(desc(shareLinks.createdAt));
  return rows.map(toSummary);
}

export async function listProjectShareLinks(db: DrizzleDB, projectId: number): Promise<ShareLinkSummary[]> {
  const rows = await db
    .select()
    .from(shareLinks)
    .where(eq(shareLinks.projectId, projectId))
    .orderBy(desc(shareLinks.createdAt));
  return rows.map(toSummary);
}

export async function getShareLink(db: DrizzleDB, id: number): Promise<ShareLink | null> {
  const rows = await db.select().from(shareLinks).where(eq(shareLinks.id, id));
  return rows[0] ?? null;
}

/** Revokes a link now; a link already revoked keeps the time it was revoked. */
export async function revokeShareLink(db: DrizzleDB, id: number): Promise<void> {
  await db
    .update(shareLinks)
    .set({ revokedAt: new Date() })
    .where(and(eq(shareLinks.id, id), isNull(shareLinks.revokedAt)));
}
