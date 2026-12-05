/**
 * A shard's record: the file every shard of a run sharded with `shardTimings` writes when it ends, with or without a
 * dashboard, `piwi-shards/shard-<i>-of-<n>.json` in the folder of the Playwright config. It holds how the shard was
 * split (the split report the dashboard gets), the CI pipeline and attempt, its start and end, and each test it kept
 * with its final status, duration and retries: what the next timings file is built from, and what the split check
 * reads offline.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TestCase } from '@playwright/test/reporter';
import type { WireShardSplit } from '../../types/wire.js';

/** The record format version this reporter writes. */
export const SHARD_RECORD_VERSION = 1;
/** The folder, beside the Playwright config, the records go in. */
export const SHARD_RECORD_DIR = 'piwi-shards';

/** One test a shard kept, with its final attempt. */
export interface ShardRecordTest {
  project: string | null;
  file: string;
  suitePath?: string[];
  title: string;
  repeatEachIndex?: number;
  /** Its final attempt's status (`passed`, `failed`, `timedOut`, `skipped`, `interrupted`), or `notRun`. */
  status: string;
  /** Its final attempt's duration in ms; 0 for a test that did not run. */
  durationMs: number;
  /** How many attempts it took past the first. */
  retries: number;
}

/** The CI pipeline and attempt a shard ran in. */
export interface ShardRecordCi {
  provider: string;
  pipeline: string;
  /** The pipeline's attempt, from 1, where the provider counts them. */
  attempt: number | null;
  job: string | null;
}

export interface ShardRecord {
  kind: 'shard-record';
  version: typeof SHARD_RECORD_VERSION;
  shardIndex: number;
  shardTotal: number;
  /** How the shard was split; null when it is not known (a shard that failed before any test ran, or one whose
   * preprocess failed once Playwright's sharding was taken). */
  split: WireShardSplit | null;
  ci: ShardRecordCi | null;
  startedAt: string;
  endedAt: string;
  /** The status Playwright gave the shard's run. */
  status: string;
  tests: ShardRecordTest[];
}

/** The record's path for shard `current` of `total`. */
export function shardRecordPath(configDir: string, current: number, total: number): string {
  return path.join(configDir, SHARD_RECORD_DIR, `shard-${current}-of-${total}.json`);
}

/** The CI pipeline and attempt of `env`; null outside the CI providers that name a pipeline. */
export function shardRecordCi(env: NodeJS.ProcessEnv): ShardRecordCi | null {
  if (env.GITHUB_ACTIONS && env.GITHUB_RUN_ID) {
    const attempt = Number(env.GITHUB_RUN_ATTEMPT);
    return {
      provider: 'github',
      pipeline: env.GITHUB_RUN_ID,
      attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : null,
      job: env.GITHUB_JOB || null,
    };
  }
  if (env.GITLAB_CI && env.CI_PIPELINE_ID) {
    return { provider: 'gitlab', pipeline: env.CI_PIPELINE_ID, attempt: null, job: env.CI_JOB_ID || null };
  }
  if (env.CIRCLECI && env.CIRCLE_WORKFLOW_ID) {
    return { provider: 'circleci', pipeline: env.CIRCLE_WORKFLOW_ID, attempt: null, job: env.CIRCLE_BUILD_NUM || null };
  }
  if (env.TF_BUILD && env.BUILD_BUILDID) {
    const attempt = Number(env.SYSTEM_JOBATTEMPT);
    return {
      provider: 'azure',
      pipeline: env.BUILD_BUILDID,
      attempt: Number.isInteger(attempt) && attempt > 0 ? attempt : null,
      job: env.SYSTEM_JOBID || null,
    };
  }
  return null;
}

/** A test's final attempt, as its record keeps it. */
export function recordedOutcome(test: TestCase): Pick<ShardRecordTest, 'status' | 'durationMs' | 'retries'> {
  const last = test.results[test.results.length - 1];
  if (!last) return { status: 'notRun', durationMs: 0, retries: 0 };
  return { status: last.status, durationMs: Math.max(0, Math.round(last.duration)), retries: test.results.length - 1 };
}

/** Write `record` for its shard, readable by every user, creating the folder; the file is replaced whole. */
export function writeShardRecord(configDir: string, record: ShardRecord): string {
  const file = shardRecordPath(configDir, record.shardIndex, record.shardTotal);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return file;
}
