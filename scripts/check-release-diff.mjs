#!/usr/bin/env node
// Checks that a change is what release-please writes and nothing else: the changelog, and the release version moved
// from one number to the next on lines that hold it. ci.yml's `changes` job runs the base branch's copy on the release
// pull request, and skips the other checks only when it passes.
//
// Usage:
//   node check-release-diff.mjs <base> <head>
//
// Run it in the repository. Exits 1 and names what else the change touches.

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MANIFEST = '.release-please-manifest.json';
const CHANGELOG = 'CHANGELOG.md';

function git(...args) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
}

/**
 * What a change holds besides a release, one line each; empty when it is a release alone.
 *
 * @param {{ from: string, to: string, raw: string, patchOf: (file: string) => string }} change The release version on
 *   each side, `git diff --raw -z --no-renames` of the change, and the `-U0` patch of one of its files.
 */
export function beyondRelease({ from, to, raw, patchOf }) {
  if (from === to) return [`${MANIFEST} still says ${from}`];
  const found = [];
  const fields = raw.split('\0').filter(Boolean);
  for (let i = 0; i < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i].slice(1).split(' ');
    const file = fields[i + 1];
    if (status !== 'M' || oldMode !== newMode) {
      found.push(`${file} is added, removed or changes its mode`);
      continue;
    }
    if (file === CHANGELOG) continue;
    const lines = patchOf(file).split('\n');
    const changed = lines.slice(lines.findIndex((line) => line.startsWith('@@')));
    const removed = changed.filter((line) => line.startsWith('-')).map((line) => line.slice(1));
    const added = changed.filter((line) => line.startsWith('+')).map((line) => line.slice(1));
    const versionsOnly =
      removed.length > 0 &&
      removed.length === added.length &&
      removed.every((line, n) => line.includes(from) && line.replaceAll(from, to) === added[n]);
    if (!versionsOnly) found.push(`${file} changes more than the release version`);
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2).map((ref) => git('rev-parse', '--verify', '--end-of-options', ref).trim());
  const versionAt = (commit) => JSON.parse(git('show', `${commit}:${MANIFEST}`))['.'];
  const found = beyondRelease({
    from: versionAt(base),
    to: versionAt(head),
    raw: git('diff', '--raw', '-z', '--no-renames', base, head),
    patchOf: (file) =>
      git('diff', '-U0', '--no-renames', '--no-ext-diff', '--no-textconv', base, head, '--', `:(literal)${file}`),
  });
  for (const line of found) console.log(line);
  console.log(found.length ? 'Not a release alone: every check runs.' : 'A release alone: the other checks are skipped.');
  process.exit(found.length ? 1 : 0);
}
