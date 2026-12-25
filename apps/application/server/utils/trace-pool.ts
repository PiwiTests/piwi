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
 * holds millions of files, and Windows gives each a short (8.3) name of its own within its folder, made from its first
 * letters: a folder of a million `pooled-…` names has none left, and each new file there takes longer than the one
 * before. 256 folders keep each one small.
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
 * One file of a project's pool, decoded; null when the pool holds none of that name or it cannot be read. With
 * `maxBytes`, a file stored larger than that is not read, and one that decodes larger stops decoding there.
 */
export async function readTracePoolFile(projectId: number, name: string, maxBytes?: number): Promise<Buffer | null> {
  try {
    const path = (await tracePoolRows(await getDatabase(), projectId, [name])).get(name)?.path;
    if (!path) return null;
    const storage = getStorage();
    if (maxBytes != null && ((await storage.fileSize(path)) ?? 0) > maxBytes) return null;
    return decodeResource(await storage.readFile(path), maxBytes);
  } catch {
    return null;
  }
}
