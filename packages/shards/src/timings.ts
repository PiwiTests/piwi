/**
 * A timings file: for each test and Playwright project, the durations of its recent executions and how many of them
 * needed a retry, built from a pipeline's shard records and kept by the CI. A shard's reporter reads it to split a run
 * without asking a dashboard (`splitListing`).
 *
 * A test is matched by its project, file, describe path and title; its repetitions share its timings. It weighs the
 * median of its last `RECENT_EXECUTIONS` durations plus its expected retry cost, that median times the share of its
 * recorded executions that needed a retry. A test the file lacks in its project weighs the average of its weights in
 * the others, and one the file lacks entirely the median of the listing's (`splitWeightedListing`).
 */
import { splitWeightedListing, type ListingSplit, type ListingTest } from './listing';

/** The timings file version this package reads. */
export const TIMINGS_VERSION = 1;
/** How many of a test's latest durations its weight reads. */
export const RECENT_EXECUTIONS = 20;

/** One test of a timings file. */
export interface TimingsTest {
  project: string | null;
  file: string;
  suitePath: string[];
  title: string;
  /** Its recent durations in ms, the newest last. */
  durationsMs: number[];
  /** How many of those executions needed a retry. */
  retried: number;
  /** The day it last ran, `YYYY-MM-DD`. */
  lastSeen: string;
}

export interface TimingsFile {
  kind: 'timings';
  version: typeof TIMINGS_VERSION;
  tests: TimingsTest[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readTest(value: unknown): TimingsTest | null {
  if (!isRecord(value)) return null;
  const { project, file, suitePath, title, durationsMs, retried, lastSeen } = value;
  if (typeof file !== 'string' || !file || typeof title !== 'string') return null;
  if (project !== null && typeof project !== 'string') return null;
  const path = Array.isArray(suitePath) ? suitePath : [];
  if (!path.every((part): part is string => typeof part === 'string')) return null;
  const durations = Array.isArray(durationsMs)
    ? durationsMs.filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0)
    : [];
  return {
    project,
    file,
    suitePath: path,
    title,
    durationsMs: durations,
    retried: typeof retried === 'number' && Number.isInteger(retried) && retried >= 0 ? retried : 0,
    lastSeen: typeof lastSeen === 'string' ? lastSeen : '',
  };
}

/**
 * A timings file read from untrusted JSON: null unless it is one of `TIMINGS_VERSION`. A test whose identity cannot
 * be read is dropped; a field it cannot read takes its empty value. Pure.
 */
export function readTimingsFile(value: unknown): TimingsFile | null {
  if (!isRecord(value) || value.kind !== 'timings' || value.version !== TIMINGS_VERSION) return null;
  if (!Array.isArray(value.tests)) return null;
  const tests = value.tests.map(readTest).filter((test): test is TimingsTest => test !== null);
  return { kind: 'timings', version: TIMINGS_VERSION, tests };
}

/** A test's weight in ms from its timings; null with no duration. Pure. */
export function timingsWeight(test: Pick<TimingsTest, 'durationsMs' | 'retried'>): number | null {
  const recent = test.durationsMs.slice(-RECENT_EXECUTIONS).sort((a, b) => a - b);
  if (recent.length === 0) return null;
  const middle = Math.floor(recent.length / 2);
  const median = recent.length % 2 === 1 ? recent[middle]! : (recent[middle - 1]! + recent[middle]!) / 2;
  const retryRate = Math.min(1, test.retried / test.durationsMs.length);
  return Math.round(median * (1 + retryRate));
}

function testKey(test: { file: string; suitePath?: readonly string[]; title: string }): string {
  return JSON.stringify([test.file, test.suitePath ?? [], test.title]);
}

/** The weight of each listed test from `timings`, in the listing's order; null for a test it lacks. Pure. */
export function timingsWeights(listing: readonly ListingTest[], timings: TimingsFile): Array<number | null> {
  const own = new Map<string, number>();
  const others = new Map<string, number[]>();
  for (const test of timings.tests) {
    const weight = timingsWeight(test);
    if (weight === null) continue;
    const key = testKey(test);
    own.set(JSON.stringify([test.project, key]), weight);
    others.set(key, [...(others.get(key) ?? []), weight]);
  }
  return listing.map((test) => {
    const key = testKey(test);
    const weight = own.get(JSON.stringify([test.project, key]));
    if (weight !== undefined) return weight;
    const elsewhere = others.get(key);
    return elsewhere ? Math.round(elsewhere.reduce((sum, w) => sum + w, 0) / elsewhere.length) : null;
  });
}

/** Split `listing` between `shardTotal` shards by the weights of `timings`. Pure. */
export function splitListing(listing: readonly ListingTest[], timings: TimingsFile, shardTotal: number): ListingSplit {
  return splitWeightedListing(listing, timingsWeights(listing, timings), shardTotal);
}
