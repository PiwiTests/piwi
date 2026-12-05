import { describe, expect, test } from 'vitest';
import {
  readTimingsFile,
  splitListing,
  splitWeightedListing,
  timingsWeight,
  timingsWeights,
  type ListingTest,
  type TimingsTest,
} from '../src/index';

function timed(title: string, durationsMs: number[], extra: Partial<TimingsTest> = {}): TimingsTest {
  return {
    project: 'chromium',
    file: 'tests/a.spec.ts',
    suitePath: [],
    title,
    durationsMs,
    retried: 0,
    lastSeen: '',
    ...extra,
  };
}

function listed(title: string, extra: Partial<ListingTest> = {}): ListingTest {
  return { project: 'chromium', file: 'tests/a.spec.ts', title, group: null, ...extra };
}

describe('readTimingsFile', () => {
  test('reads a file of its version, dropping a test it cannot name and emptying a field it cannot read', () => {
    expect(
      readTimingsFile({
        kind: 'timings',
        version: 1,
        tests: [
          {
            project: 'chromium',
            file: 'tests/a.spec.ts',
            suitePath: ['Cart'],
            title: 'adds',
            durationsMs: [5, 'x', -1, 7],
            retried: 1,
            lastSeen: '2026-12-04',
          },
          { project: null, file: 'tests/b.spec.ts', title: 'b', durationsMs: 'nope', retried: -2 },
          { project: 'chromium', title: 'no file' },
          'not a test',
        ],
      }),
    ).toEqual({
      kind: 'timings',
      version: 1,
      tests: [
        {
          project: 'chromium',
          file: 'tests/a.spec.ts',
          suitePath: ['Cart'],
          title: 'adds',
          durationsMs: [5, 7],
          retried: 1,
          lastSeen: '2026-12-04',
        },
        {
          project: null,
          file: 'tests/b.spec.ts',
          suitePath: [],
          title: 'b',
          durationsMs: [],
          retried: 0,
          lastSeen: '',
        },
      ],
    });
  });

  test('reads no other kind or version', () => {
    expect(readTimingsFile({ kind: 'timings', version: 2, tests: [] })).toBeNull();
    expect(readTimingsFile({ kind: 'plan', version: 1, tests: [] })).toBeNull();
    expect(readTimingsFile({ kind: 'timings', version: 1 })).toBeNull();
    expect(readTimingsFile(null)).toBeNull();
  });
});

describe('timingsWeight', () => {
  test('weighs the median of the latest durations plus the retry cost', () => {
    expect(timingsWeight({ durationsMs: [10, 30, 20], retried: 0 })).toBe(20);
    expect(timingsWeight({ durationsMs: [10, 20, 30, 40], retried: 2 })).toBe(38);
    // Only the 20 latest count: the 5 old outliers fall away.
    expect(timingsWeight({ durationsMs: [...Array(5).fill(9000), ...Array(20).fill(100)], retried: 0 })).toBe(100);
    expect(timingsWeight({ durationsMs: [], retried: 0 })).toBeNull();
  });
});

describe('timingsWeights', () => {
  test('matches a test by project, file, describe path and title, else by its weights in other projects', () => {
    const timings = readTimingsFile({
      kind: 'timings',
      version: 1,
      tests: [
        timed('adds', [100]),
        timed('adds', [300], { project: 'firefox' }),
        timed('pays', [40], { suitePath: ['Cart'] }),
      ],
    })!;
    expect(
      timingsWeights(
        [
          listed('adds'),
          listed('adds', { project: 'webkit' }),
          listed('pays'),
          listed('pays', { suitePath: ['Cart'], repeatEachIndex: 1 }),
        ],
        timings,
      ),
    ).toEqual([100, 200, null, 40]);
  });
});

describe('splitListing', () => {
  test('gives every listed test one shard, keeps a group together, and agrees with the weights it is given', () => {
    const listing = [
      listed('a', { group: 0 }),
      listed('b', { group: 0 }),
      listed('c'),
      listed('d'),
      listed('skipped', { skipped: true }),
    ];
    const timings = readTimingsFile({
      kind: 'timings',
      version: 1,
      tests: [timed('a', [40]), timed('b', [40]), timed('c', [50]), timed('d', [30]), timed('skipped', [999])],
    })!;
    const split = splitListing(listing, timings, 2);
    expect(split.shards.every((shard) => shard === 1 || shard === 2)).toBe(true);
    expect(split.shards[0]).toBe(split.shards[1]);
    expect([...split.durationsMs].sort((x, y) => x - y)).toEqual([80, 80]);
    expect(split).toEqual(splitWeightedListing(listing, timingsWeights(listing, timings), 2));
  });

  test('splits the same listing and file the same way, in any order of the file', () => {
    const listing = ['a', 'b', 'c', 'd', 'e', 'f'].map((title) => listed(title));
    const tests = ['a', 'b', 'c', 'd', 'e', 'f'].map((title, i) => timed(title, [10 * (i % 3) + 5]));
    const forward = splitListing(listing, readTimingsFile({ kind: 'timings', version: 1, tests })!, 3);
    const backward = splitListing(
      listing,
      readTimingsFile({ kind: 'timings', version: 1, tests: [...tests].reverse() })!,
      3,
    );
    expect(forward).toEqual(backward);
  });
});
