/**
 * `piwi shards merge`: build the next timings file of a run sharded with `shardTimings` from its shards' records, and
 * check the records against each other, with no dashboard. The split itself stays in `@piwitests/shards`: merging
 * needs none.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  checkShards,
  latestAttempts,
  mergeTimings,
  readPreviousTimings,
  readShardRecords,
  summaryTable,
  type TimingsEntry,
} from '../internal/support/shard-merge.js';

const EXIT_OK = 0;
const EXIT_DIVERGED = 1;
const EXIT_ERROR = 2;

const USAGE = `
piwi shards merge — build the next timings file from a sharded run's records

Usage:
  npx @piwitests/reporter shards merge <records folder> --out <file> [options]

Reads every shard record (piwi-shards/shard-<i>-of-<n>.json) under the folder,
each shard by its latest attempt, adds each test's final outcome and duration
to the previous timings file and writes the result. Prints each shard's split and its
predicted and actual duration, also to $GITHUB_STEP_SUMMARY when it is set.

Options:
  --out <file>        The timings file to write (required)
  --previous <file>   The timings file the run read; missing, the new file starts empty
  --check             Exit 1 when the check finds a problem: shards that split the run
                      differently, read different timings files, kept a test twice or
                      kept fewer tests than they listed
  --include-local     Also read records written outside CI
  -h, --help          Show this help

Exit codes: 0 written, 1 written but the check failed, 2 the records folder or
the output could not be read or written.
`.trim();

export interface ShardsMergeArgs {
  folder: string;
  out: string;
  previous: string | null;
  check: boolean;
  includeLocal: boolean;
}

const VALUE_FLAGS = new Set(['--out', '--previous']);
const BOOLEAN_FLAGS = new Set(['--check', '--include-local']);

/** Parse `merge`'s arguments; throws on a missing or unknown one. */
export function parseShardsMergeArgs(argv: string[]): ShardsMergeArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (VALUE_FLAGS.has(token)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error(`${token} needs a value`);
      values.set(token, value);
    } else if (BOOLEAN_FLAGS.has(token)) {
      flags.add(token);
    } else if (token.startsWith('-')) {
      throw new Error(`unknown option ${token}`);
    } else {
      positional.push(token);
    }
  }
  if (positional.length !== 1) throw new Error('name one records folder');
  const out = values.get('--out');
  if (!out) throw new Error('--out is required');
  return {
    folder: positional[0]!,
    out,
    previous: values.get('--previous') ?? null,
    check: flags.has('--check'),
    includeLocal: flags.has('--include-local'),
  };
}

function readPrevious(file: string | null, log: (line: string) => void): TimingsEntry[] {
  if (file === null) return [];
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      log(`No previous timings file at ${file}: the new one starts empty.`);
      return [];
    }
    throw error;
  }
  let tests: TimingsEntry[] | null = null;
  try {
    tests = readPreviousTimings(JSON.parse(text));
  } catch {
    tests = null;
  }
  if (tests === null) log(`${file} is not a timings file of this version: the new one starts empty.`);
  return tests ?? [];
}

/** Merge the records of `args.folder` into `args.out`; the exit code. */
export function runShardsMerge(
  args: ShardsMergeArgs,
  env: NodeJS.ProcessEnv = process.env,
  today: Date = new Date(),
  out: { log: (line: string) => void; error: (line: string) => void } = console,
): number {
  if (!fs.existsSync(args.folder) || !fs.statSync(args.folder).isDirectory()) {
    out.error(`piwi shards merge: ${args.folder} is not a folder.`);
    return EXIT_ERROR;
  }
  const { records, skipped } = readShardRecords(args.folder);
  for (const name of skipped) out.log(`Skipped ${name}: not a shard record this version reads.`);
  const counted = args.includeLocal ? records : records.filter((record) => record.pipeline !== null);
  if (counted.length < records.length) {
    out.log(`Skipped ${records.length - counted.length} record(s) written outside CI (--include-local reads them).`);
  }
  const latest = latestAttempts(counted);
  if (latest.length === 0) out.log('No shard record to merge: the timings file keeps the previous tests.');
  const timings = mergeTimings(readPrevious(args.previous, out.log), latest, today);
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, `${JSON.stringify(timings, null, 2)}\n`);
  out.log(`Wrote ${args.out}: ${timings.tests.length} tests, from ${latest.length} shard record(s).`);

  const checks = checkShards(latest);
  const table = summaryTable(latest, checks);
  out.log(table);
  if (env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Piwi shards\n\n${table}\n\n`);
    } catch (error) {
      out.error(`piwi shards merge: could not write the job summary: ${(error as Error).message}`);
    }
  }
  const diverged = checks.some((check) => check.problems.length > 0);
  for (const check of checks) for (const problem of check.problems) out.error(problem);
  return args.check && diverged ? EXIT_DIVERGED : EXIT_OK;
}

export async function runShards(argv: string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === '-h' || sub === '--help' || rest.includes('-h') || rest.includes('--help')) {
    console.log(USAGE);
    return sub === undefined ? EXIT_ERROR : EXIT_OK;
  }
  if (sub !== 'merge') {
    console.error(`piwi shards: unknown command "${sub}"\n\n${USAGE}`);
    return EXIT_ERROR;
  }
  let args: ShardsMergeArgs;
  try {
    args = parseShardsMergeArgs(rest);
  } catch (error) {
    console.error(`piwi shards merge: ${(error as Error).message}\n\n${USAGE}`);
    return EXIT_ERROR;
  }
  try {
    return runShardsMerge(args);
  } catch (error) {
    console.error(`piwi shards merge: ${(error as Error).message}`);
    return EXIT_ERROR;
  }
}
