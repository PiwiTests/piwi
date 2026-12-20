import { describe, test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const script = join(repoRoot, 'scripts', 'release-notes.mjs');

const link = (hash: string) => `[${hash}](https://github.com/PiwiTests/piwi/commit/${hash})`;
const dedupe = (body: string) =>
  execFileSync('node', [script, 'dedupe'], { input: body, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });

describe('release-notes dedupe', () => {
  test('merges an entry written once per commit into one, with every link', () => {
    const body = [
      `* **ide:** reproduce and bisect team CI failures (${link('0588512')})`,
      `* **ide:** reproduce and bisect team CI failures (${link('1111111')})`,
    ].join('\n');
    expect(dedupe(body)).toBe(
      `* **ide:** reproduce and bisect team CI failures (${link('0588512')}, ${link('1111111')})\n`,
    );
  });

  test('keeps the same subject under different scopes as separate entries', () => {
    const body = [
      `* **desktop:** reproduce and bisect team CI failures (${link('c7140f5')})`,
      `* **ide:** reproduce and bisect team CI failures (${link('0588512')})`,
    ].join('\n');
    expect(dedupe(body)).toBe(body + '\n');
  });
});

describe('release-notes apply', () => {
  const changelog = [
    '# Changelog',
    '',
    '## [0.2.0](https://github.com/PiwiTests/piwi/compare/v0.1.0...v0.2.0) (2026-07-02)',
    '',
    '### Features',
    '',
    `* **app:** add b (${link('2222222')})`,
    '',
    '## [0.1.0](https://github.com/PiwiTests/piwi/compare/v0.0.1...v0.1.0) (2026-07-01)',
    '',
    `* **app:** add a (${link('1111111')})`,
    '',
  ].join('\n');
  const notes = [
    'Adds b.',
    '',
    '## Features',
    '',
    `- **app:** add b (${link('2222222')})`,
    '',
    '<!-- notes:polished -->',
  ];

  const inTempDir = (run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'release-notes-'));
    try {
      writeFileSync(join(dir, 'CHANGELOG.md'), changelog);
      writeFileSync(join(dir, 'notes.md'), notes.join('\n'));
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // `os.tmpdir()` reads TMPDIR on POSIX and TEMP or TMP on Windows: the preview lands in `dir` on both.
  const apply = (dir: string, ...flags: string[]) =>
    execFileSync('node', [script, 'apply', 'v0.2.0', '--notes', 'notes.md', '--changelog-only', ...flags], {
      cwd: dir,
      env: { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  const applied = [
    '# Changelog',
    '',
    '## [0.2.0](https://github.com/PiwiTests/piwi/compare/v0.1.0...v0.2.0) (2026-07-02)',
    '',
    'Adds b.',
    '',
    '### Features',
    '',
    `- **app:** add b (${link('2222222')})`,
    '',
    '<!-- notes:polished -->',
    '',
    '## [0.1.0](https://github.com/PiwiTests/piwi/compare/v0.0.1...v0.1.0) (2026-07-01)',
    '',
    `* **app:** add a (${link('1111111')})`,
    '',
  ].join('\n');

  test('replaces the version section, demoting the headings under its header', () => {
    inTempDir((dir) => {
      apply(dir);
      expect(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')).toBe(applied);
    });
  });

  test('writes a dry run to the preview only, never to CHANGELOG.md', () => {
    inTempDir((dir) => {
      const file = join(dir, 'CHANGELOG.md');
      const past = new Date('2020-01-01T00:00:00Z');
      utimesSync(file, past, past);
      apply(dir, '--dry-run');
      expect(statSync(file).mtimeMs).toBe(past.getTime());
      expect(readFileSync(file, 'utf8')).toBe(changelog);
      expect(readFileSync(join(dir, 'CHANGELOG.0.2.0.preview.md'), 'utf8')).toBe(applied);
    });
  });

  test('stops before writing when the version has no section', () => {
    inTempDir((dir) => {
      expect(() =>
        execFileSync('node', [script, 'apply', 'v9.9.9', '--notes', 'notes.md', '--changelog-only'], {
          cwd: dir,
          stdio: ['ignore', 'ignore', 'pipe'],
        }),
      ).toThrow(/No CHANGELOG.md section found for 9.9.9/);
      expect(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')).toBe(changelog);
    });
  });
});
