/**
 * Balanced shards from a timings file (`shardTimings`), with no dashboard to ask. The split is
 * `@piwitests/shards`'s, which is FSL-licensed: the reporter never bundles nor imports it, and loads it at run time
 * from the project, from the folder of the Playwright config, as the project installed it. Every shard reads the same
 * file and lists the same tests, so every shard computes the same split.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { ListedShardTest } from './shard-split.js';

/** The version of `@piwitests/shards`'s API this reporter calls. */
export const SHARDS_API = 1;

/** The package's name, as the project installs it. */
export const SHARDS_PACKAGE = '@piwitests/shards';

/** The part of `@piwitests/shards` a shard calls, at `SHARDS_API`. */
export interface ShardsPackage {
  readTimingsFile(value: unknown): object | null;
  splitListing(
    listing: readonly ListedShardTest[],
    timings: object,
    shardTotal: number,
  ): { shards: number[]; durationsMs: number[] };
}

/** What reading a timings file gave. */
export type TimingsRead =
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'read'; json: unknown; hash: string };

/** Read the timings file at `file`: `missing` when there is none yet, `unreadable` when it is not JSON. */
export function readTimingsJson(file: string): TimingsRead {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', reason: (error as Error).message };
  }
  try {
    return {
      kind: 'read',
      json: JSON.parse(bytes.toString('utf8')),
      hash: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch (error) {
    return { kind: 'unreadable', reason: `it is not JSON (${(error as Error).message})` };
  }
}

/**
 * `@piwitests/shards` as the project at `configDir` installs it; throws, saying how to install it, when it is
 * missing or speaks another version of the API.
 */
export function loadShardsPackage(configDir: string): ShardsPackage {
  let loaded: Record<string, unknown>;
  try {
    loaded = createRequire(path.join(configDir, 'package.json'))(SHARDS_PACKAGE) as Record<string, unknown>;
  } catch (error) {
    // Only the package itself missing: a file the installed package fails to load is its own error.
    if (
      (error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' &&
      (error as Error).message.includes(`'${SHARDS_PACKAGE}'`)
    ) {
      throw new Error(`${SHARDS_PACKAGE} is not installed: npm install --save-dev ${SHARDS_PACKAGE}`);
    }
    throw error;
  }
  if (loaded.SHARDS_API !== SHARDS_API) {
    throw new Error(
      `the installed ${SHARDS_PACKAGE} speaks API ${String(loaded.SHARDS_API)}, not ${SHARDS_API}: install the version of ${SHARDS_PACKAGE} that matches @piwitests/reporter`,
    );
  }
  if (typeof loaded.readTimingsFile !== 'function' || typeof loaded.splitListing !== 'function') {
    throw new Error(`the installed ${SHARDS_PACKAGE} lacks readTimingsFile or splitListing: install it again`);
  }
  return loaded as unknown as ShardsPackage;
}
