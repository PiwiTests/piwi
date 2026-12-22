import * as fs from 'node:fs';
import * as path from 'node:path';

/** The names of a Playwright config, in the order one is taken when a folder holds several. */
const CONFIG_NAMES = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((extension) => `playwright.config.${extension}`);

/** The Playwright config a folder holds, as its path; null when it holds none. */
export function findPlaywrightConfig(dir: string): string | null {
  return CONFIG_NAMES.map((name) => path.join(dir, name)).find((file) => fs.existsSync(file)) ?? null;
}
