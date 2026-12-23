/**
 * The `.piwi` folder beside the Playwright config, where the commands keep their last answers from the dashboard to do
 * without it. It holds a `.gitignore` of its own that leaves the whole folder out of git.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const FOLDER = '.piwi';

function readStore(root: string, name: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, FOLDER, name), 'utf-8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** What `name` keeps under `key`; null when it keeps nothing. */
export function readKept<T>(root: string, name: string, key: string): T | null {
  return (readStore(root, name)[key] as T | undefined) ?? null;
}

/** Keep `value` under `key` in `name`. Never throws: a command does not fail for a copy it could not keep. */
export function keep(root: string, name: string, key: string, value: unknown): void {
  const dir = path.join(root, FOLDER);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...readStore(root, name), [key]: value }));
  } catch {
    // The next run asks the dashboard again.
  }
}
