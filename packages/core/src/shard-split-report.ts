/**
 * The split each shard of a sharded run reports (`WireShardSplit`), read from untrusted input, and the check of a
 * settled run's shards against each other: shards that split the run differently may each run a test, or none of
 * them.
 */
import type { WireShardSplit } from './wire';

/** The longest reason, or listing hash, a split report keeps. */
const MAX_SPLIT_TEXT = 200;

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647 ? value : null;
}

/** A string of untrusted input without its control characters, cut to `MAX_SPLIT_TEXT`; null for an empty one. */
function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // oxlint-disable-next-line no-control-regex
  const kept = value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_SPLIT_TEXT);
  return kept.length > 0 ? kept : null;
}

/** A shard's split read from untrusted input; null for anything that is not one. Pure. */
export function sanitizeShardSplit(value: unknown): WireShardSplit | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const split = value as Record<string, unknown>;
  if (split.kind === 'playwright' || split.kind === 'whole') {
    const reason = text(split.reason);
    return reason === null ? null : { kind: split.kind, reason };
  }
  if (split.kind !== 'balanced' || (split.source !== 'dashboard' && split.source !== 'timings')) return null;
  const listingHash = text(split.listingHash);
  const splitHash = text(split.splitHash);
  const listed = count(split.listed);
  const kept = count(split.kept);
  if (listingHash === null || splitHash === null || listed === null || kept === null || kept > listed) return null;
  const predictedMs = count(split.predictedMs);
  const timingsHash = split.source === 'timings' ? text(split.timingsHash) : null;
  return {
    kind: 'balanced',
    source: split.source,
    listingHash,
    splitHash,
    listed,
    kept,
    ...(predictedMs !== null && { predictedMs }),
    ...(timingsHash !== null && { timingsHash }),
  };
}

/** One shard's split, as the check reads it. */
export interface ReportedShardSplit {
  shardIndex: number | null;
  split: WireShardSplit;
}

function shardList(shards: ReportedShardSplit[]): string {
  const indexes = shards.map((shard) => shard.shardIndex).filter((index): index is number => index !== null);
  indexes.sort((a, b) => a - b);
  if (indexes.length === 0) return `${shards.length} shard${shards.length === 1 ? '' : 's'}`;
  return `shard${indexes.length === 1 ? '' : 's'} ${indexes.join(', ')}`;
}

/** The key under which shards that split alike are grouped: one split of one listing, wherever it came from. */
function splitKey(split: WireShardSplit): string {
  return split.kind === 'balanced' ? `balanced\u0000${split.listingHash}\u0000${split.splitHash}` : split.kind;
}

function describeGroup(shards: ReportedShardSplit[]): string {
  const split = shards[0]!.split;
  if (split.kind !== 'balanced') {
    const reasons = [...new Set(shards.map((shard) => (shard.split as { reason: string }).reason))];
    return `${shardList(shards)} used Playwright's split (${reasons.join('; ')})`;
  }
  const sources = new Set(shards.map((shard) => (shard.split.kind === 'balanced' ? shard.split.source : null)));
  const from = [
    ...(sources.has('dashboard') ? ['the dashboard'] : []),
    ...(sources.has('timings') ? ['a timings file'] : []),
  ].join(' and ');
  return `${shardList(shards)} used the balanced split ${split.splitHash.slice(0, 12)} of listing ${split.listingHash.slice(0, 12)}, from ${from}`;
}

/**
 * Why the shards of a settled run may have run a test twice or not at all, as a run error's message; null when they
 * agree. `shards` holds the shards that reported a split, `shardTotal` how many the run had. Shards agree when all
 * used Playwright's split, or all used one balanced split (the same answer for the same listing) whose shards, when
 * every shard reported, kept the listing's tests between them. A shard that ran the whole suite leaves no test out,
 * whatever the others did, so none is checked. Pure.
 */
export function shardSplitDivergence(shards: ReportedShardSplit[], shardTotal: number): string | null {
  if (shards.length === 0 || shards.some((shard) => shard.split.kind === 'whole')) return null;
  const groups = new Map<string, ReportedShardSplit[]>();
  for (const shard of shards) {
    const key = splitKey(shard.split);
    groups.set(key, [...(groups.get(key) ?? []), shard]);
  }
  if (groups.size > 1) {
    const parts = [...groups.values()].map(describeGroup);
    return `The shards of this run were split differently, so some tests may have run in two shards and others in none: ${parts.join('; ')}.`;
  }
  const split = shards[0]!.split;
  if (split.kind !== 'balanced' || shards.length < shardTotal) return null;
  const kept = shards.reduce((sum, shard) => sum + (shard.split.kind === 'balanced' ? shard.split.kept : 0), 0);
  if (kept === split.listed) return null;
  return `The shards of this run kept ${kept} of the ${split.listed} tests of their balanced split, so ${
    kept < split.listed ? `${split.listed - kept} ran in no shard` : `${kept - split.listed} ran in more than one`
  }.`;
}
