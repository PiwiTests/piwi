import { inArray } from 'drizzle-orm';
import { failureClusters } from '../../../server/database/schema';
import type { DrizzleDB } from '../db';
import { describeCluster, type DescribableCluster } from '../../describe-cluster';

type NamedRow = Omit<DescribableCluster, 'sampleError'> & { id: number };

/**
 * Each row's cluster name (`describeCluster`). The sample error, which names
 * the spec file and can be long, is read for these rows only, and only for
 * those with no AI title.
 */
export async function clusterNames(db: DrizzleDB, rows: NamedRow[]): Promise<Map<number, string>> {
  const untitled = rows.filter((r) => !r.title?.trim()).map((r) => r.id);
  const samples: { id: number; sampleError: string | null }[] = untitled.length
    ? await (db
        .select({ id: failureClusters.id, sampleError: failureClusters.sampleError })
        .from(failureClusters)
        .where(inArray(failureClusters.id, untitled)) as Promise<{ id: number; sampleError: string | null }[]>)
    : [];
  const sampleById = new Map(samples.map((s) => [s.id, s.sampleError]));
  return new Map(rows.map((r) => [r.id, describeCluster({ ...r, sampleError: sampleById.get(r.id) ?? null })]));
}
