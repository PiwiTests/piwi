import { and, eq, inArray } from 'drizzle-orm';
import { getDatabase } from '../database';
import type { DbClient } from '../database';
import { traceResources } from '../database/schema';
import { getStorage } from '../storage';
import { decodeResource } from './resource-compression';
import { POOLED_NAME_PREFIX } from './trace-manifest';

/** How many names one lookup of the pool takes. */
const NAMES_PER_QUERY = 500;

/** The first two digits of the hash a pool name starts with, past the prefix of the names the server gives. */
const NAME_HASH = new RegExp(`^(?:${POOLED_NAME_PREFIX})?([0-9a-f]{2})[0-9a-f]{38}`, 'i');

/**
 * Where ingestion writes a new pool file: `project-<id>/trace-resources/<first two digits of its hash>/<name>`. A pool
 * holds millions of files, so no folder may hold them all: Windows slows down with each file whose name starts like
 * those of its folder (its short 8.3 name must be unique there).
 *
 * For writing alone. The pool also holds files directly in `trace-resources/`, so a reader takes a file's path from its
 * row ({@link tracePoolRows}, {@link readTracePoolFile}), never from its name.
 */
export function tracePoolPath(projectId: number, name: string): string {
  const folder = NAME_HASH.exec(name)?.[1]?.toLowerCase();
  return `project-${projectId}/trace-resources/${folder ? `${folder}/` : ''}${name}`;
}

/** Those of `names` the project's pool holds, each with its row's id and where its file is stored. */
export async function tracePoolRows(
  db: DbClient,
  projectId: number,
  names: string[],
): Promise<Map<string, { id: number; path: string }>> {
  const rowsByName = new Map<string, { id: number; path: string }>();
  for (let i = 0; i < names.length; i += NAMES_PER_QUERY) {
    const rows = await db
      .select({ id: traceResources.id, name: traceResources.name, path: traceResources.path })
      .from(traceResources)
      .where(
        and(eq(traceResources.projectId, projectId), inArray(traceResources.name, names.slice(i, i + NAMES_PER_QUERY))),
      );
    for (const { name, ...row } of rows) rowsByName.set(name, row);
  }
  return rowsByName;
}

/**
 * One file of a project's pool, decoded, under the first of `names` it can be read by; null when there is none. The
 * names are looked up in one statement. With `maxBytes`, a file stored larger than that is not read, and one that
 * decodes larger stops decoding there.
 */
export async function readTracePoolFile(projectId: number, names: string[], maxBytes?: number): Promise<Buffer | null> {
  const rows = await getDatabase()
    .then((db) => tracePoolRows(db, projectId, names))
    .catch(() => null);
  const storage = getStorage();
  for (const name of names) {
    const path = rows?.get(name)?.path;
    if (!path) continue;
    try {
      if (maxBytes != null && ((await storage.fileSize(path)) ?? 0) > maxBytes) continue;
      return decodeResource(await storage.readFile(path), maxBytes);
    } catch {
      // Try the next name.
    }
  }
  return null;
}
