import * as schema from '../../server/database/schema.sqlite';
import type { TempDb } from './temp-db';

/** Registers `names` in the pool of project `projectId`, their files directly in `trace-resources/`. */
export async function registerPoolFiles(db: TempDb, projectId: number, names: string[]): Promise<void> {
  await db.insert(schema.projects).values({ id: projectId, name: `pool-${projectId}` });
  await db
    .insert(schema.traceResources)
    .values(names.map((name) => ({ projectId, name, path: `project-${projectId}/trace-resources/${name}`, size: 1 })));
}
