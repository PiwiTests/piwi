/**
 * `piwi shards merge`: the next timings file from the previous one and a pipeline's shard records, and the offline
 * check of those records. Each shard counts once, by its latest attempt. Each test keeps its last `MERGE_WINDOW`
 * executions, newest last: their outcomes (`outcomes`: `p` passed or skipped at once, `r` passed after a retry, `f`
 * failed) and the durations of those that passed or were skipped (`durationsMs`). `retried` is the share of them that
 * retried or failed, as a count over `durationsMs`, which is how `@piwitests/shards` reads it. A test
 * no record has named for `DROP_AFTER_DAYS` days leaves the file. The file lists its tests in a stable order, so a
 * committed one diffs well. Pure, but for `readShardRecords`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeShardSplit, shardSplitDivergence } from '@piwitests/core/shard-split-report';
import type { WireShardSplit } from '../../types/wire.js';
import { SHARD_RECORD_VERSION } from './shard-record.js';

/** How many of a test's latest durations a timings file keeps. */
export const MERGE_WINDOW = 20;
/** How many days a test stays in the file after the last record that named it. */
export const DROP_AFTER_DAYS = 30;
/** The most shards a record may name. */
const MAX_SHARD_TOTAL = 1000;
/** The timings file version this command writes. */
export const TIMINGS_FILE_VERSION = 1;

export interface MergedRecordTest {
  project: string | null;
  file: string;
  suitePath: string[];
  title: string;
  repeatEachIndex: number;
  status: string;
  durationMs: number;
  retries: number;
}

/** A shard record as the merge reads it. */
export interface MergedRecord {
  /** Where it was read from, to name it. */
  source: string;
  shardIndex: number;
  shardTotal: number;
  split: WireShardSplit | null;
  /** `provider:pipeline`, or null for a record written outside CI. */
  pipeline: string | null;
  attempt: number;
  startedAt: string;
  endedAt: string;
  status: string;
  tests: MergedRecordTest[];
}

export interface TimingsEntry {
  project: string | null;
  file: string;
  suitePath: string[];
  title: string;
  durationsMs: number[];
  retried: number;
  /** The outcome of each of its last executions, newest last: `p`, `r` or `f`. */
  outcomes: string;
  lastSeen: string;
}

export interface TimingsFileOut {
  kind: 'timings';
  version: typeof TIMINGS_FILE_VERSION;
  tests: TimingsEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function stringList(value: unknown): string[] | null {
  if (value === undefined) return [];
  return Array.isArray(value) && value.every((part) => typeof part === 'string') ? value : null;
}

function readRecordTest(value: unknown): MergedRecordTest | null {
  if (!isRecord(value)) return null;
  const { project, file, suitePath, title, repeatEachIndex, status, durationMs, retries } = value;
  const path = stringList(suitePath);
  if (typeof file !== 'string' || typeof title !== 'string' || typeof status !== 'string' || path === null) return null;
  if (project !== null && typeof project !== 'string') return null;
  return {
    project,
    file,
    suitePath: path,
    title,
    repeatEachIndex: isCount(repeatEachIndex) ? repeatEachIndex : 0,
    status,
    durationMs: typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0,
    retries: isCount(retries) ? retries : 0,
  };
}

/** A shard record read from untrusted JSON; null for anything that is not one of this version. Pure. */
export function readShardRecord(value: unknown, source: string): MergedRecord | null {
  if (!isRecord(value) || value.kind !== 'shard-record' || value.version !== SHARD_RECORD_VERSION) return null;
  const { shardIndex, shardTotal, ci, startedAt, endedAt, status, tests } = value;
  if (!isCount(shardIndex) || !isCount(shardTotal) || shardIndex < 1 || shardIndex > shardTotal) return null;
  if (shardTotal > MAX_SHARD_TOTAL) return null;
  if (!Array.isArray(tests) || typeof endedAt !== 'string' || typeof startedAt !== 'string') return null;
  const read = tests.map(readRecordTest);
  if (read.some((test) => test === null)) return null;
  let pipeline: string | null = null;
  let attempt = 1;
  if (isRecord(ci) && typeof ci.provider === 'string' && typeof ci.pipeline === 'string') {
    pipeline = `${ci.provider}:${ci.pipeline}`;
    if (isCount(ci.attempt) && ci.attempt > 0) attempt = ci.attempt;
  }
  return {
    source,
    shardIndex,
    shardTotal,
    split: sanitizeShardSplit(value.split),
    pipeline,
    attempt,
    startedAt,
    endedAt,
    status: typeof status === 'string' ? status : 'unknown',
    tests: read as MergedRecordTest[],
  };
}

/** Every `.json` file under `dir`, in a stable order, each with its path relative to `dir`. */
function jsonFiles(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: false }) as string[])
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.split(path.sep).join('/'))
    .sort();
}

/** The shard records under `dir`, and the files it found that are not one. */
export function readShardRecords(dir: string): { records: MergedRecord[]; skipped: string[] } {
  const records: MergedRecord[] = [];
  const skipped: string[] = [];
  for (const name of jsonFiles(dir)) {
    let json: unknown;
    try {
      json = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      skipped.push(name);
      continue;
    }
    const record = readShardRecord(json, name);
    if (record) records.push(record);
    else skipped.push(name);
  }
  return { records, skipped };
}

/** The latest attempt of each shard of each pipeline (by attempt, then end time). Pure. */
export function latestAttempts(records: readonly MergedRecord[]): MergedRecord[] {
  const latest = new Map<string, MergedRecord>();
  for (const record of records) {
    const key = JSON.stringify([record.pipeline, record.shardTotal, record.shardIndex]);
    const held = latest.get(key);
    if (!held || record.attempt > held.attempt || (record.attempt === held.attempt && record.endedAt > held.endedAt)) {
      latest.set(key, record);
    }
  }
  return [...latest.values()].sort(
    (a, b) =>
      compareText(a.pipeline ?? '', b.pipeline ?? '') || a.shardTotal - b.shardTotal || a.shardIndex - b.shardIndex,
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function testKey(test: { project: string | null; file: string; suitePath: string[]; title: string }): string {
  return JSON.stringify([test.project, test.file, test.suitePath, test.title]);
}

function readTimingsEntry(value: unknown): TimingsEntry | null {
  if (!isRecord(value)) return null;
  const { project, file, suitePath, title, durationsMs, retried, outcomes, lastSeen } = value;
  const path = stringList(suitePath);
  if (typeof file !== 'string' || typeof title !== 'string' || path === null) return null;
  if (project !== null && typeof project !== 'string') return null;
  const durations = Array.isArray(durationsMs)
    ? durationsMs.filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0)
    : [];
  const retries = Math.min(isCount(retried) ? retried : 0, durations.length);
  return {
    project,
    file,
    suitePath: path,
    title,
    durationsMs: durations,
    retried: retries,
    // A file without outcomes counts its retries as its oldest executions.
    outcomes:
      typeof outcomes === 'string' && /^[prf]*$/.test(outcomes)
        ? outcomes
        : 'r'.repeat(retries) + 'p'.repeat(durations.length - retries),
    lastSeen: typeof lastSeen === 'string' ? lastSeen : '',
  };
}

/** A timings file's tests read from untrusted JSON; null for anything that is not one of this version. Pure. */
export function readPreviousTimings(value: unknown): TimingsEntry[] | null {
  if (!isRecord(value) || value.kind !== 'timings' || value.version !== TIMINGS_FILE_VERSION) return null;
  if (!Array.isArray(value.tests)) return null;
  return value.tests.map(readTimingsEntry).filter((entry): entry is TimingsEntry => entry !== null);
}

/** The day `iso` falls on, `YYYY-MM-DD` in UTC; '' for a time that cannot be read. */
function dayOf(iso: string): string {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? '' : new Date(time).toISOString().slice(0, 10);
}

/** Keep the last `MERGE_WINDOW` executions, and `retried` as the share of them that retried or failed. */
function windowed(entry: TimingsEntry): TimingsEntry {
  const outcomes = entry.outcomes.slice(-MERGE_WINDOW);
  const durationsMs = entry.durationsMs.slice(-MERGE_WINDOW);
  const troubled = [...outcomes].filter((outcome) => outcome !== 'p').length;
  const retried =
    outcomes.length === 0 || durationsMs.length === 0
      ? troubled
      : Math.round((troubled * durationsMs.length) / outcomes.length);
  return { ...entry, durationsMs, retried, outcomes };
}

/**
 * The next timings file: `previous`'s tests, each record's tests added in the order the records ended, a test no
 * record named in `DROP_AFTER_DAYS` days before `today` dropped. Pure.
 */
export function mergeTimings(
  previous: readonly TimingsEntry[],
  records: readonly MergedRecord[],
  today: Date,
): TimingsFileOut {
  const entries = new Map<string, TimingsEntry>();
  for (const entry of previous) entries.set(testKey(entry), { ...entry, durationsMs: [...entry.durationsMs] });
  const ordered = [...records].sort((a, b) => compareText(a.endedAt, b.endedAt));
  for (const record of ordered) {
    const day = dayOf(record.endedAt);
    for (const test of record.tests) {
      const ran = test.status === 'passed' || test.status === 'skipped';
      const failed = test.status === 'failed' || test.status === 'timedOut';
      if (!ran && !failed) continue;
      const key = testKey(test);
      const entry = entries.get(key) ?? {
        project: test.project,
        file: test.file,
        suitePath: test.suitePath,
        title: test.title,
        durationsMs: [],
        retried: 0,
        outcomes: '',
        lastSeen: '',
      };
      if (ran) entry.durationsMs.push(Math.round(test.durationMs));
      entry.outcomes += failed ? 'f' : test.retries > 0 ? 'r' : 'p';
      if (day > entry.lastSeen) entry.lastSeen = day;
      entries.set(key, entry);
    }
  }
  const cutoff = new Date(today.getTime() - DROP_AFTER_DAYS * 86_400_000).toISOString().slice(0, 10);
  const tests = [...entries.entries()]
    .filter(([, entry]) => entry.lastSeen >= cutoff)
    .sort(([a], [b]) => compareText(a, b))
    .map(([, entry]) => windowed(entry));
  return { kind: 'timings', version: TIMINGS_FILE_VERSION, tests };
}

/** What the check found in one pipeline's shards. */
export interface ShardCheck {
  pipeline: string | null;
  shardTotal: number;
  /** The shards of the run that left no record. */
  missing: number[];
  /** Why the shards may have run a test twice or not at all; empty when they agree. */
  problems: string[];
}

/**
 * Check each pipeline's shards (`latest`, the latest attempt of each) against each other: the split each reported,
 * by `shardSplitDivergence`, the tests two shards both kept, and the timings files they read. A shard with no record
 * is named, not a problem: its job failed already. Pure.
 */
export function checkShards(latest: readonly MergedRecord[]): ShardCheck[] {
  const runs = new Map<string, MergedRecord[]>();
  for (const record of latest) {
    const key = JSON.stringify([record.pipeline, record.shardTotal]);
    runs.set(key, [...(runs.get(key) ?? []), record]);
  }
  return [...runs.values()].map((shards) => {
    const { pipeline, shardTotal } = shards[0]!;
    const present = new Set(shards.map((shard) => shard.shardIndex));
    const missing = Array.from({ length: shardTotal }, (_, i) => i + 1).filter((index) => !present.has(index));
    const problems: string[] = [];
    const reported = shards.flatMap((shard) =>
      shard.split ? [{ shardIndex: shard.shardIndex, split: shard.split }] : [],
    );
    const divergence = shardSplitDivergence(reported, shardTotal);
    if (divergence) problems.push(divergence);
    const files = new Set(
      shards.flatMap((shard) =>
        shard.split?.kind === 'balanced' && shard.split.timingsHash ? [shard.split.timingsHash] : [],
      ),
    );
    if (files.size > 1) problems.push(`The shards read ${files.size} different timings files.`);
    if (!shards.some((shard) => shard.split?.kind === 'whole')) {
      const keptBy = new Map<string, { test: MergedRecordTest; shards: number[] }>();
      for (const shard of shards) {
        for (const test of shard.tests) {
          const key = JSON.stringify([testKey(test), test.repeatEachIndex]);
          const kept = keptBy.get(key) ?? { test, shards: [] };
          kept.shards.push(shard.shardIndex);
          keptBy.set(key, kept);
        }
      }
      const twice = [...keptBy.values()].filter((kept) => kept.shards.length > 1);
      if (twice.length > 0) {
        const { test, shards: indexes } = twice[0]!;
        const name = [test.file, ...test.suitePath, test.title].join(' › ');
        problems.push(
          `${twice.length} test${twice.length === 1 ? ' was' : 's were'} kept by more than one shard, such as ${name} (shards ${indexes.join(', ')}).`,
        );
      }
    }
    return { pipeline, shardTotal, missing, problems };
  });
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

function tookMs(record: MergedRecord): number {
  return Date.parse(record.endedAt) - Date.parse(record.startedAt);
}

/** How far apart the slowest and the quickest shard of a run (`shards`) ended, or null with fewer than two timed. */
function shardSpread(shards: readonly MergedRecord[]): string | null {
  const timed = shards.filter((shard) => !Number.isNaN(tookMs(shard)));
  if (timed.length < 2) return null;
  const sorted = [...timed].sort((a, b) => tookMs(a) - tookMs(b));
  const quickest = sorted[0]!;
  const slowest = sorted[sorted.length - 1]!;
  return (
    `Shard ${slowest.shardIndex}/${slowest.shardTotal} took ${seconds(tookMs(slowest))} and shard ` +
    `${quickest.shardIndex}/${quickest.shardTotal} ${seconds(tookMs(quickest))}: ` +
    `${seconds(tookMs(slowest) - tookMs(quickest))} apart.`
  );
}

/**
 * A Markdown table of each shard's split, its predicted and actual duration, then for each run how far apart its
 * slowest and quickest shard ended, and the check's findings. Pure.
 */
export function summaryTable(latest: readonly MergedRecord[], checks: readonly ShardCheck[]): string {
  const lines = ['| Shard | Attempt | Split | Tests | Predicted | Took | Status |', '|---|---|---|---|---|---|---|'];
  for (const record of latest) {
    const split = record.split;
    const kind = !split
      ? 'unknown'
      : split.kind === 'balanced'
        ? `balanced (${split.source})`
        : `${split.kind}: ${split.reason.replace(/\|/g, '\\|')}`;
    const predicted = split?.kind === 'balanced' && split.predictedMs != null ? seconds(split.predictedMs) : '';
    const took = tookMs(record);
    lines.push(
      `| ${record.shardIndex}/${record.shardTotal} | ${record.attempt} | ${kind} | ${record.tests.length} | ${predicted} | ${Number.isNaN(took) ? '' : seconds(took)} | ${record.status} |`,
    );
  }
  for (const check of checks) {
    const spread = shardSpread(
      latest.filter((record) => record.pipeline === check.pipeline && record.shardTotal === check.shardTotal),
    );
    if (spread) lines.push('', spread);
    if (check.missing.length > 0)
      lines.push('', `No record from shard ${check.missing.join(', ')} of ${check.shardTotal}.`);
    for (const problem of check.problems) lines.push('', `**${problem}**`);
  }
  return lines.join('\n');
}
