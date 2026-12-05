import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseShardsMergeArgs, runShardsMerge } from '../src/cli/shards.js';
import {
  checkShards,
  latestAttempts,
  MERGE_WINDOW,
  mergeTimings,
  readShardRecord,
  summaryTable,
  type MergedRecord,
  type TimingsEntry,
} from '../src/internal/support/shard-merge.js';

const TODAY = new Date('2026-12-05T12:00:00Z');

interface TestSpec {
  title: string;
  status?: string;
  durationMs?: number;
  retries?: number;
}

/** A shard record as the reporter writes it. */
function recordJson(
  shardIndex: number,
  tests: TestSpec[],
  extra: { attempt?: number; endedAt?: string; split?: unknown; pipeline?: string | null; shardTotal?: number } = {},
) {
  return {
    kind: 'shard-record',
    version: 1,
    shardIndex,
    shardTotal: extra.shardTotal ?? 2,
    split: extra.split ?? { kind: 'playwright', reason: 'no timings file yet' },
    ci:
      extra.pipeline === null
        ? null
        : { provider: 'github', pipeline: extra.pipeline ?? '42', attempt: extra.attempt ?? 1, job: 'e2e' },
    startedAt: '2026-12-05T10:00:00.000Z',
    endedAt: extra.endedAt ?? '2026-12-05T10:01:00.000Z',
    status: 'passed',
    tests: tests.map((test) => ({
      project: 'chromium',
      file: 'tests/a.spec.ts',
      title: test.title,
      status: test.status ?? 'passed',
      durationMs: test.durationMs ?? 100,
      retries: test.retries ?? 0,
    })),
  };
}

function record(...args: Parameters<typeof recordJson>): MergedRecord {
  return readShardRecord(recordJson(...args), 'record.json')!;
}

function entry(title: string, durationsMs: number[], extra: Partial<TimingsEntry> = {}): TimingsEntry {
  return {
    project: 'chromium',
    file: 'tests/a.spec.ts',
    suitePath: [],
    title,
    durationsMs,
    retried: 0,
    outcomes: 'p'.repeat(durationsMs.length),
    lastSeen: '2026-12-01',
    ...extra,
  };
}

const balanced = (kept: number, splitHash = 's', timingsHash = 't') => ({
  kind: 'balanced',
  source: 'timings',
  listingHash: 'l',
  splitHash,
  listed: 4,
  kept,
  predictedMs: 60_000,
  timingsHash,
});

describe('mergeTimings', () => {
  it('adds each execution, newest last, keeping the last 20, and counts the retries and failures among them', () => {
    const durations = Array.from({ length: MERGE_WINDOW }, (_, i) => i);
    const previous = [entry('a', durations, { retried: 4, outcomes: 'rrrr' + 'p'.repeat(MERGE_WINDOW - 4) })];
    const merged = mergeTimings(
      previous,
      [
        record(1, [
          { title: 'a', durationMs: 500 },
          { title: 'b', durationMs: 70, retries: 1 },
          { title: 'c', status: 'failed' },
          { title: 'd', status: 'skipped' },
        ]),
      ],
      TODAY,
    );
    expect(merged.kind).toBe('timings');
    const [a, b, c, d] = merged.tests;
    expect(a!.durationsMs).toEqual([...Array.from({ length: MERGE_WINDOW - 1 }, (_, i) => i + 1), 500]);
    // The oldest retry left the window with its execution.
    expect(a).toMatchObject({ retried: 3, outcomes: 'rrr' + 'p'.repeat(MERGE_WINDOW - 3), lastSeen: '2026-12-05' });
    expect(b).toMatchObject({ title: 'b', durationsMs: [70], retried: 1, outcomes: 'r' });
    expect(c).toMatchObject({ title: 'c', durationsMs: [], retried: 1, outcomes: 'f' });
    expect(d).toMatchObject({ title: 'd', durationsMs: [100], retried: 0, outcomes: 'p' });
  });

  it('forgets a retry once 20 later executions pushed it out, and counts it over the durations it keeps', () => {
    let timings = mergeTimings([], [record(1, [{ title: 'a', retries: 1 }])], TODAY).tests;
    for (let run = 0; run < MERGE_WINDOW - 1; run++)
      timings = mergeTimings(timings, [record(1, [{ title: 'a' }])], TODAY).tests;
    expect(timings[0]).toMatchObject({ retried: 1, outcomes: 'r' + 'p'.repeat(MERGE_WINDOW - 1) });
    timings = mergeTimings(timings, [record(1, [{ title: 'a' }])], TODAY).tests;
    expect(timings[0]).toMatchObject({ retried: 0, outcomes: 'p'.repeat(MERGE_WINDOW) });
    // Half of 4 executions failed, and 2 durations are kept: 1 of 2 retried, as @piwitests/shards reads it.
    const mixed = mergeTimings([], [record(1, [{ title: 'b', status: 'failed' }])], TODAY).tests;
    const more = mergeTimings(mixed, [record(1, [{ title: 'b' }])], TODAY).tests;
    const most = mergeTimings(more, [record(1, [{ title: 'b', status: 'failed' }])], TODAY).tests;
    expect(mergeTimings(most, [record(1, [{ title: 'b' }])], TODAY).tests[0]).toMatchObject({
      durationsMs: [100, 100],
      retried: 1,
      outcomes: 'fpfp',
    });
  });

  it('drops a test no record named for 30 days, and starts from nothing without a previous file', () => {
    const merged = mergeTimings(
      [entry('old', [10], { lastSeen: '2026-11-04' }), entry('recent', [10], { lastSeen: '2026-11-06' })],
      [],
      TODAY,
    );
    expect(merged.tests.map((test) => test.title)).toEqual(['recent']);
    expect(mergeTimings([], [record(1, [{ title: 'new' }])], TODAY).tests).toEqual([
      entry('new', [100], { lastSeen: '2026-12-05' }),
    ]);
  });
});

describe('latestAttempts', () => {
  it('keeps each shard’s latest attempt, of each pipeline', () => {
    const latest = latestAttempts([
      record(1, [{ title: 'a', durationMs: 1 }], { attempt: 1 }),
      record(1, [{ title: 'a', durationMs: 2 }], { attempt: 2 }),
      record(2, [{ title: 'b' }], { attempt: 1 }),
      record(1, [{ title: 'a', durationMs: 3 }], { pipeline: '43' }),
    ]);
    expect(latest.map((r) => [r.pipeline, r.shardIndex, r.attempt, r.tests[0]!.durationMs])).toEqual([
      ['github:42', 1, 2, 2],
      ['github:42', 2, 1, 100],
      ['github:43', 1, 1, 3],
    ]);
  });
});

describe('checkShards', () => {
  it('finds nothing when the shards kept the listing between them, and names a shard with no record', () => {
    const checks = checkShards([
      record(1, [{ title: 'a' }], { shardTotal: 3, split: balanced(2) }),
      record(2, [{ title: 'b' }], { shardTotal: 3, split: balanced(2) }),
    ]);
    expect(checks).toEqual([{ pipeline: 'github:42', shardTotal: 3, missing: [3], problems: [] }]);
  });

  it('names a test two shards kept, a split the shards disagree on, and two timings files', () => {
    const [check] = checkShards([
      record(1, [{ title: 'a' }, { title: 'b' }], { split: balanced(2, 's1', 't1') }),
      record(2, [{ title: 'b' }, { title: 'c' }], { split: balanced(2, 's2', 't2') }),
    ]);
    expect(check!.problems).toEqual([
      expect.stringContaining('The shards of this run were split differently'),
      'The shards read 2 different timings files.',
      '1 test was kept by more than one shard, such as tests/a.spec.ts › b (shards 1, 2).',
    ]);
  });

  it('counts the tests a balanced split left out', () => {
    const [check] = checkShards([
      record(1, [{ title: 'a' }], { split: balanced(1) }),
      record(2, [{ title: 'b' }, { title: 'c' }], { split: balanced(2) }),
    ]);
    expect(check!.problems).toEqual([
      'The shards of this run kept 3 of the 4 tests of their balanced split, so 1 ran in no shard.',
    ]);
  });

  it('lets a shard that ran the whole suite keep every test', () => {
    const [check] = checkShards([
      record(1, [{ title: 'a' }, { title: 'b' }], { split: { kind: 'whole', reason: 'plan unread' } }),
      record(2, [{ title: 'b' }], { split: balanced(1) }),
    ]);
    expect(check!.problems).toEqual([]);
  });
});

describe('summaryTable', () => {
  it('shows each shard’s split, predicted and actual duration, then what the check found', () => {
    const latest = [record(1, [{ title: 'a' }], { split: balanced(1) })];
    expect(summaryTable(latest, checkShards(latest))).toBe(
      [
        '| Shard | Attempt | Split | Tests | Predicted | Took | Status |',
        '|---|---|---|---|---|---|---|',
        '| 1/2 | 1 | balanced (timings) | 1 | 60 s | 60 s | passed |',
        '',
        'No record from shard 2 of 2.',
      ].join('\n'),
    );
  });

  it('says how far apart the slowest and the quickest shard of each run ended', () => {
    const latest = [
      record(1, [{ title: 'a' }], { endedAt: '2026-12-05T10:05:11.000Z', shardTotal: 3 }),
      record(2, [{ title: 'b' }], { endedAt: '2026-12-05T10:03:06.000Z', shardTotal: 3 }),
      record(3, [{ title: 'c' }], { endedAt: '2026-12-05T10:04:00.000Z', shardTotal: 3 }),
    ];
    expect(summaryTable(latest, checkShards(latest)).split('\n').slice(5)).toEqual([
      '',
      'Shard 1/3 took 311 s and shard 2/3 186 s: 125 s apart.',
    ]);
  });
});

describe('piwi shards merge', () => {
  const folders: string[] = [];
  afterEach(() => {
    for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setUp(records: Record<string, unknown>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-shards-merge-'));
    folders.push(dir);
    for (const [name, json] of Object.entries(records)) {
      fs.mkdirSync(path.dirname(path.join(dir, 'records', name)), { recursive: true });
      fs.writeFileSync(path.join(dir, 'records', name), JSON.stringify(json));
    }
    return dir;
  }

  function quiet() {
    const lines: string[] = [];
    return { lines, out: { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) } };
  }

  it('reads the records of every artifact folder, writes the file and the job summary, and fails --check', () => {
    const dir = setUp({
      'piwi-shard-1-attempt-1/shard-1-of-2.json': recordJson(1, [{ title: 'a' }, { title: 'b' }]),
      'piwi-shard-2-attempt-1/shard-2-of-2.json': recordJson(2, [{ title: 'b' }]),
      'local/shard-1-of-2.json': recordJson(1, [{ title: 'local' }], { pipeline: null }),
      'notes.json': { kind: 'other' },
    });
    const summary = path.join(dir, 'summary.md');
    const out = path.join(dir, 'next', 'timings.json');
    const { lines, out: sink } = quiet();
    const args = parseShardsMergeArgs([
      path.join(dir, 'records'),
      '--out',
      out,
      '--previous',
      path.join(dir, 'none.json'),
      '--check',
    ]);
    expect(runShardsMerge(args, { GITHUB_STEP_SUMMARY: summary }, TODAY, sink)).toBe(1);
    const written = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(written.tests.map((test: TimingsEntry) => test.title)).toEqual(['a', 'b']);
    expect(fs.readFileSync(summary, 'utf8')).toContain('### Piwi shards');
    expect(lines).toContain('Skipped notes.json: not a shard record this version reads.');
    expect(lines.some((line) => line.includes('written outside CI'))).toBe(true);
    expect(lines.some((line) => line.includes('kept by more than one shard'))).toBe(true);
    // Without --check, the same records write the file and pass.
    expect(runShardsMerge({ ...args, check: false }, {}, TODAY, quiet().out)).toBe(0);
    // --include-local reads the record written outside CI.
    expect(runShardsMerge({ ...args, check: false, includeLocal: true }, {}, TODAY, quiet().out)).toBe(0);
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).tests.map((test: TimingsEntry) => test.title)).toContain('local');
  });

  it('refuses a missing folder or option', () => {
    expect(() => parseShardsMergeArgs(['records'])).toThrow('--out is required');
    expect(() => parseShardsMergeArgs(['--out', 'x.json'])).toThrow('name one records folder');
    expect(() => parseShardsMergeArgs(['records', '--out', 'x.json', '--shard'])).toThrow('unknown option --shard');
    const { out } = quiet();
    expect(runShardsMerge(parseShardsMergeArgs(['/nowhere', '--out', 'x.json']), {}, TODAY, out)).toBe(2);
  });
});
