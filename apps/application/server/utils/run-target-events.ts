import { eq } from 'drizzle-orm';
import type { RunRequestOffer, RunRequestState } from '@piwitests/core/run-request';
import { runTargets, users, type RunRequestRow } from '../database/schema';
import type { DbClient } from '../database';
import { getUserAccessCached } from './auth';
import {
  markTestRequestUnanswerable,
  mayReceiveOn,
  runRequestOfferOf,
  targetProjectNames,
  type TargetProjectName,
} from './run-requests';
import { RUN_TARGET_ONLINE_MS } from '#shared/run-target-presence';

/**
 * What a connected target hears on its stream (`GET /api/run-targets/stream`): the requests, stops, held requests and
 * project names it would read from `GET /api/run-targets/requests` on connecting, then each new request sent to it with
 * its project's name, each stop of a request it
 * holds, each request it was offered that no longer waits for it (`withdrawn`: stopped, or claimed by another of its
 * owner's apps), and its own disconnection. A request can arrive twice (in the snapshot and as it is made): the target
 * keys them by id. Held in memory, as the run event bus is: an instance runs one replica.
 */
export type RunTargetEvent =
  | {
      type: 'snapshot';
      requests: RunRequestOffer[];
      stops: string[];
      held: { id: string; state: RunRequestState }[];
      projects: TargetProjectName[];
    }
  | { type: 'request'; request: RunRequestOffer; projects: TargetProjectName[] }
  | { type: 'stop'; id: string }
  | { type: 'withdrawn'; id: string }
  | { type: 'revoked' };

/** How often an open stream checks its target's key again. */
export const RUN_TARGET_RECHECK_MS = 60_000;

/** The streams one target may hold open at once. */
export const MAX_STREAMS_PER_TARGET = 3;

type Listener = (event: RunTargetEvent) => void;

/** Each target's open streams, each with the features its app declared as it opened it. */
const listeners = new Map<number, Map<Listener, readonly string[]>>();

/**
 * Listen to one target's events, as an app that declared `features` (`declaredFeatures`) opened its stream; answers
 * the call that stops listening.
 */
export function subscribeRunTarget(targetId: number, listener: Listener, features: readonly string[] = []): () => void {
  let set = listeners.get(targetId);
  if (!set) listeners.set(targetId, (set = new Map()));
  set.set(listener, features);
  return () => {
    const current = listeners.get(targetId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(targetId);
  };
}

/** How many streams a target holds open now. */
export function runTargetStreamCount(targetId: number): number {
  return listeners.get(targetId)?.size ?? 0;
}

/**
 * Whether a target is online, as **Connected apps** shows it: it holds its stream open and called the instance within
 * `RUN_TARGET_ONLINE_MS`.
 */
export function isRunTargetOnline(targetId: number, lastSeenAt: Date | null, now = Date.now()): boolean {
  return runTargetStreamCount(targetId) > 0 && lastSeenAt !== null && now - lastSeenAt.getTime() < RUN_TARGET_ONLINE_MS;
}

/**
 * Send an event to every stream a target holds open, or to those whose app declared `feature`. Answers how many
 * streams heard it.
 */
export function publishToRunTarget(targetId: number, event: RunTargetEvent, feature?: string): number {
  let heard = 0;
  for (const [listener, features] of [...(listeners.get(targetId) ?? [])]) {
    if (feature !== undefined && !features.includes(feature)) continue;
    heard++;
    try {
      listener(event);
    } catch {
      // One stream's failure never stops the others.
    }
  }
  return heard;
}

/**
 * Send a new request, still waiting for a claim, to the requester's targets that are online and may take it: the one
 * it names, or any of theirs whose owner holds `run:receive` on its project while **Run on my machine** is on there.
 * A test request goes to the streams of the target it names whose app declared `test-requests`; when none of its open
 * streams did, the request keeps the words why at once.
 */
export async function publishRunRequest(db: DbClient, row: RunRequestRow): Promise<void> {
  if (row.state !== 'waiting') return;
  const owned = await db.select({ id: runTargets.id }).from(runTargets).where(eq(runTargets.userId, row.requesterId));
  const online = owned.filter(
    (t) => runTargetStreamCount(t.id) > 0 && (row.targetId === null || row.targetId === t.id),
  );
  if (!online.length) return;
  const [owner] = await db.select().from(users).where(eq(users.id, row.requesterId));
  const request = owner ? runRequestOfferOf(row, owner) : null;
  if (!request || !owner) return;
  if (row.kind === 'test') {
    const heard = online.reduce(
      (sum, target) => sum + publishToRunTarget(target.id, { type: 'request', request, projects: [] }, 'test-requests'),
      0,
    );
    if (heard === 0) await markTestRequestUnanswerable(db, row.id);
    return;
  }
  if (row.projectId === null) return;
  if (!(await mayReceiveOn(db, await getUserAccessCached(db, owner), row.projectId))) return;
  const projects = await targetProjectNames(db, [row.projectId]);
  for (const target of online) publishToRunTarget(target.id, { type: 'request', request, projects });
}

/**
 * Tell a requester's targets that a request they were offered no longer waits for them: it was stopped, or `except`
 * claimed it. Each target drops it by id, and one that was never offered it ignores it.
 */
export async function publishWithdrawn(db: DbClient, requesterId: number, id: string, except?: number): Promise<void> {
  const owned = await db.select({ id: runTargets.id }).from(runTargets).where(eq(runTargets.userId, requesterId));
  for (const target of owned) if (target.id !== except) publishToRunTarget(target.id, { type: 'withdrawn', id });
}

/** Forget every listener; for tests. */
export function resetRunTargetEvents(): void {
  listeners.clear();
}
