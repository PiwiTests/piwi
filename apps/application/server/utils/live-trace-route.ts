/**
 * What the trace view's routes of a live run's worker (`/api/test-runs/:id/live-view/watch/:watch/trace/*`) read once
 * they checked the person's access to the run: the worker named by `worker` and `shard`, the person's watch with
 * Inspect open on it, and the trace view built from its trace lines (`liveRunningTrace`); each refusal as the route
 * answers it.
 */
import type { H3Event } from 'h3';
import { liveWorkerKey, readLiveWorkerId } from '@piwitests/core/live-view';
import { isAuthEnabled } from './auth';
import { liveViewRelay } from './live-view';
import { liveRunningTrace } from './live-trace-lines';

/**
 * The trace view so far of the worker a live trace route of run `id` names, for the watch of `user` (who may read the
 * run); a refusal throws.
 */
export function requireLiveWorkerTrace(event: H3Event, id: number, user: { id: number }) {
  const query = getQuery(event);
  const worker = readLiveWorkerId(query.shard, query.worker);
  if (!worker) throw apiError({ statusCode: 400, message: 'Name the worker: worker from 0, and shard from 1' });
  const watch = getRouterParam(event, 'watch') ?? '';
  const inspect = liveViewRelay.inspectOf(id, watch, isAuthEnabled(event) ? user.id : null);
  if ('status' in inspect) throw apiError({ statusCode: inspect.status, message: inspect.message });
  const read = liveRunningTrace(inspect, liveWorkerKey(worker));
  if ('status' in read) throw apiError({ statusCode: read.status, message: read.message });
  return read;
}
