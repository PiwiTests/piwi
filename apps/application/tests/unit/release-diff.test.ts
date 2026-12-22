import { describe, expect, test } from 'vitest';
import { beyondRelease } from '../../../../scripts/check-release-diff.mjs';

/** A change of files, each with its `-U0` patch lines, or with a raw status of its own. */
function change(files: Record<string, string[] | { status: string; modes?: [string, string] }>, to = '1.2.4') {
  const raw = Object.entries(files)
    .map(([file, entry]) => {
      const { status, modes } = Array.isArray(entry) ? { status: 'M', modes: undefined } : entry;
      const [oldMode, newMode] = modes ?? ['100644', '100644'];
      return `:${oldMode} ${newMode} aaaaaaa bbbbbbb ${status}\0${file}\0`;
    })
    .join('');
  const patchOf = (file: string) => {
    const entry = files[file];
    const lines = Array.isArray(entry) ? entry : [];
    return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -1 +1 @@', ...lines, ''].join('\n');
  };
  return beyondRelease({ from: '1.2.3', to, raw, patchOf });
}

const release = {
  '.release-please-manifest.json': ['-  ".": "1.2.3"', '+  ".": "1.2.4"'],
  'package.json': ['-  "version": "1.2.3",', '+  "version": "1.2.4",'],
  'CHANGELOG.md': ['+## [1.2.4]', '+* anything at all'],
};

describe('beyondRelease', () => {
  test('finds nothing in a release: the changelog, and the version moved where it stands', () => {
    expect(change(release)).toEqual([]);
  });

  test('names a file that changes anything besides the version', () => {
    for (const lines of [
      ['-  "version": "1.2.3",', '+  "version": "1.2.4", "scripts": { "postinstall": "x" },'],
      ['-  "version": "1.2.3",', '+  "version": "1.2.4",', '+  "extra": true,'],
      ['-  "test": "vitest"', '+  "test": "true"'],
      ['-  "test": "vitest"'],
      ['+++ added'],
    ]) {
      expect(change({ ...release, 'package.json': lines })).toEqual([
        'package.json changes more than the release version',
      ]);
    }
  });

  test('names a file added, removed or given another mode, the changelog included', () => {
    for (const entry of [
      { status: 'A' },
      { status: 'D' },
      { status: 'T' },
      { status: 'M', modes: ['100644', '100755'] as [string, string] },
    ]) {
      expect(change({ ...release, 'CHANGELOG.md': entry })).toEqual([
        'CHANGELOG.md is added, removed or changes its mode',
      ]);
    }
  });

  test('takes no change for a release while the version stays', () => {
    expect(change(release, '1.2.3')).toHaveLength(1);
  });
});
