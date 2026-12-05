import { describe, expect, test } from 'vitest';
import { sanitizeShardSplit, shardSplitDivergence, type ReportedShardSplit } from '../src/shard-split-report';

const balanced = (
  shardIndex: number,
  kept: number,
  listingHash = 'abc',
  listed = 10,
  splitHash = 'answer',
): ReportedShardSplit => ({
  shardIndex,
  split: { kind: 'balanced', source: 'dashboard', listingHash, splitHash, listed, kept },
});
const whole = (shardIndex: number): ReportedShardSplit => ({ shardIndex, split: { kind: 'whole', reason: 'r' } });
const playwright = (shardIndex: number, reason = 'balanceShards is off'): ReportedShardSplit => ({
  shardIndex,
  split: { kind: 'playwright', reason },
});

const SPLIT = { kind: 'balanced', source: 'dashboard', listingHash: 'h', splitHash: 's', listed: 4, kept: 2 };

describe('sanitizeShardSplit', () => {
  test('keeps a balanced split, Playwright’s split and a whole suite', () => {
    expect(sanitizeShardSplit({ ...SPLIT, predictedMs: 90 })).toEqual({ ...SPLIT, predictedMs: 90 });
    expect(sanitizeShardSplit({ ...SPLIT, source: 'timings', timingsHash: 't' })).toEqual({
      ...SPLIT,
      source: 'timings',
      timingsHash: 't',
    });
    // A timings hash belongs to a timings split alone.
    expect(sanitizeShardSplit({ ...SPLIT, timingsHash: 't' })).toEqual(SPLIT);
    expect(sanitizeShardSplit({ kind: 'playwright', reason: 'off' })).toEqual({ kind: 'playwright', reason: 'off' });
    expect(sanitizeShardSplit({ kind: 'whole', reason: 'plan unread' })).toEqual({
      kind: 'whole',
      reason: 'plan unread',
    });
  });

  test('refuses anything else', () => {
    expect(sanitizeShardSplit(null)).toBeNull();
    expect(sanitizeShardSplit({ ...SPLIT, source: 'elsewhere' })).toBeNull();
    expect(sanitizeShardSplit({ ...SPLIT, kept: 5 })).toBeNull();
    expect(sanitizeShardSplit({ ...SPLIT, listingHash: '' })).toBeNull();
    expect(sanitizeShardSplit({ ...SPLIT, splitHash: undefined })).toBeNull();
    expect(sanitizeShardSplit({ kind: 'playwright' })).toBeNull();
  });

  test('cuts a long reason, drops control characters and a predicted duration that is not a count', () => {
    expect(sanitizeShardSplit({ kind: 'playwright', reason: 'x'.repeat(500) })).toEqual({
      kind: 'playwright',
      reason: 'x'.repeat(200),
    });
    expect(sanitizeShardSplit({ kind: 'playwright', reason: 'a\u0000b\nc' })).toEqual({
      kind: 'playwright',
      reason: 'abc',
    });
    expect(sanitizeShardSplit({ kind: 'playwright', reason: '\u0000' })).toBeNull();
    expect(sanitizeShardSplit({ ...SPLIT, predictedMs: -1 })).toEqual(SPLIT);
  });
});

describe('shardSplitDivergence', () => {
  test('finds nothing when the shards agree', () => {
    expect(shardSplitDivergence([], 2)).toBeNull();
    expect(shardSplitDivergence([playwright(1), playwright(2, 'no dashboard to ask')], 2)).toBeNull();
    expect(shardSplitDivergence([balanced(1, 6), balanced(2, 4)], 2)).toBeNull();
    expect(shardSplitDivergence([whole(1), whole(2)], 2)).toBeNull();
    // A shard that ran the whole suite left no test out.
    expect(shardSplitDivergence([whole(1), balanced(2, 4), playwright(3)], 3)).toBeNull();
    // One split of one listing, from the dashboard in a shard and from a timings file in the other.
    const fromTimings: ReportedShardSplit = {
      shardIndex: 2,
      split: { kind: 'balanced', source: 'timings', listingHash: 'abc', splitHash: 'answer', listed: 10, kept: 4 },
    };
    expect(shardSplitDivergence([balanced(1, 6), fromTimings], 2)).toBeNull();
    expect(shardSplitDivergence([balanced(1, 6), fromTimings, playwright(3)], 3)).toContain(
      'shards 1, 2 used the balanced split answer of listing abc, from the dashboard and a timings file;',
    );
  });

  test('names the shards that split the run differently', () => {
    expect(shardSplitDivergence([balanced(1, 6), playwright(2, 'the dashboard did not split it: timeout')], 2)).toBe(
      'The shards of this run were split differently, so some tests may have run in two shards and others in none: ' +
        "shard 1 used the balanced split answer of listing abc, from the dashboard; shard 2 used Playwright's split (the dashboard did not split it: timeout).",
    );
    expect(shardSplitDivergence([balanced(1, 5, 'one'), balanced(2, 5, 'two'), balanced(3, 0, 'one')], 3)).toContain(
      'shards 1, 3 used the balanced split answer of listing one, from the dashboard; shard 2 used the balanced split answer of listing two',
    );
    // The same listing split two ways, each shard keeping half of it.
    expect(shardSplitDivergence([balanced(1, 5, 'abc', 10, 'a'), balanced(2, 5, 'abc', 10, 'b')], 2)).toContain(
      'shard 1 used the balanced split a of listing abc, from the dashboard; shard 2 used the balanced split b of listing abc',
    );
  });

  test('counts the tests a balanced split left out or kept twice, once every shard reported', () => {
    expect(shardSplitDivergence([balanced(1, 6), balanced(2, 3)], 2)).toBe(
      'The shards of this run kept 9 of the 10 tests of their balanced split, so 1 ran in no shard.',
    );
    expect(shardSplitDivergence([balanced(1, 6), balanced(2, 6)], 2)).toContain('2 ran in more than one');
    expect(shardSplitDivergence([balanced(1, 6)], 2)).toBeNull();
  });
});
