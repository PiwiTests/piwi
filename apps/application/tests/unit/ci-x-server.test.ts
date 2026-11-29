import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Every X server a workflow starts, through `xvfb-run` or `Xvfb` itself, runs with `-noreset`. Without it the server
 * resets each time its last client leaves, and a browser that connects during the reset exits with "Missing X server
 * or $DISPLAY".
 */
const WORKFLOWS = fileURLToPath(new URL('../../../../.github/workflows/', import.meta.url));

const starts = readdirSync(WORKFLOWS)
  .filter((name) => /\.ya?ml$/.test(name))
  .flatMap((name) =>
    readFileSync(`${WORKFLOWS}${name}`, 'utf8')
      .split('\n')
      .map((line, i) => ({ at: `${name}:${i + 1}`, line: line.trim() }))
      .filter(({ line }) => !line.startsWith('#') && /\bxvfb-run\b|\bXvfb\s+:/.test(line)),
  );

describe('the X servers of the workflows', () => {
  test('are found', () => {
    expect(starts.length).toBeGreaterThan(0);
  });

  test('never reset as their last client leaves', () => {
    expect(starts.filter(({ line }) => !/(?:^|[\s"])-noreset(?=[\s"]|$)/.test(line)).map(({ at }) => at)).toEqual([]);
  });
});
