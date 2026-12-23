import type { ShardInfo } from '../../public/options.js';
import { PIWI_SHARD_ENV } from '../config/env.js';

/** Parse an `i/n` shard spec; null when it is malformed or does not split the suite. */
export function parseShardSpec(raw: string | null | undefined): ShardInfo | null {
  const match = raw?.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  return current >= 1 && current <= total && total > 1 ? { current, total } : null;
}

/** The most shards a run splits into, as the dashboard takes them. */
export const MAX_SHARDS = 1000;

/**
 * A command's `--shard` value as `i/n`, shard `i` of `n`; null when none is given. Throws on anything else, a
 * shard outside the run included.
 */
export function readShardOption(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const match = raw.trim().match(/^(\d+)\s*\/\s*(\d+)$/);
  const [index, total] = [Number(match?.[1]), Number(match?.[2])];
  if (!match || index < 1 || index > total || total > MAX_SHARDS) {
    throw new Error(`--shard expects shard i of n as "i/n", such as 2/4, up to ${MAX_SHARDS} shards; got "${raw}"`);
  }
  return `${index}/${total}`;
}

/**
 * The shard this Playwright process runs: Playwright's own `--shard`, else the
 * `i/n` `piwi run --shard` leaves in `PIWI_SHARD`. Null for a run that is not
 * one of several shards.
 */
export function resolveShardInfo(
  config: { shard?: ShardInfo | null },
  env: NodeJS.ProcessEnv = process.env,
): ShardInfo | null {
  const pwShard = config.shard;
  if (pwShard && pwShard.total > 1) return { current: pwShard.current, total: pwShard.total };
  return parseShardSpec(env[PIWI_SHARD_ENV]);
}
