import module from 'node:module';
import { resolve } from 'node:path';

/** Whether a run may turn a compile cache on: not while coverage is collected, nor with one already set or disabled. */
export function takesCompileCache(): boolean {
  return !process.env.NODE_COMPILE_CACHE && !process.env.NODE_DISABLE_COMPILE_CACHE && !process.env.NODE_V8_COVERAGE;
}

/**
 * Turns on Node's compile cache in `directory` for this process from here on, and for the Node processes it starts,
 * through `NODE_COMPILE_CACHE`.
 */
export function enableCompileCache(directory: string): void {
  const path = resolve(directory);
  module.enableCompileCache?.(path);
  process.env.NODE_COMPILE_CACHE = path;
}
