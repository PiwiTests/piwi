import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitExists, ensureBase, ensureCommit, readBaseRef } from '../src/internal/support/base-ref.js';
import { keep, readKept } from '../src/internal/support/piwi-folder.js';

let root: string;
let remote: string;
let main: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' })
    .toString()
    .trim();

/** A clone of the feature branch alone, one commit deep, as a CI checkout is. */
function shallowClone(name: string): string {
  const dir = path.join(root, name);
  git(root, 'clone', '-q', '--depth=1', '--single-branch', '--branch', 'feature', `file://${remote}`, dir);
  return dir;
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-base-')));
  remote = path.join(root, 'remote');
  fs.mkdirSync(remote);
  git(remote, 'init', '-q', '-b', 'main');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  fs.writeFileSync(path.join(remote, 'a.txt'), 'one\n');
  git(remote, 'add', '.');
  git(remote, 'commit', '-q', '-m', 'one');
  main = git(remote, 'rev-parse', 'HEAD');
  git(remote, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(remote, 'a.txt'), 'two\n');
  git(remote, 'commit', '-q', '-a', '-m', 'two');
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('ensureBase in a checkout of one commit', () => {
  it('is the base itself when the clone holds it', () => {
    const clone = shallowClone('held');
    expect(ensureBase('HEAD', clone)).toBe('HEAD');
    expect(ensureBase('origin/feature', clone)).toBe('origin/feature');
  });

  it('keeps the history of a clone that holds the branch’s commit without its ref', () => {
    const clone = shallowClone('deep');
    git(clone, 'fetch', '-q', '--deepen=1');
    expect(git(clone, 'rev-parse', 'HEAD~1')).toBe(main);
    git(remote, 'checkout', '-q', '-b', 'later');
    git(remote, 'commit', '-q', '--allow-empty', '-m', 'three');
    git(clone, 'fetch', '-q', '--depth=2', 'origin', 'later');
    git(clone, 'checkout', '-q', 'FETCH_HEAD');
    const feature = git(clone, 'rev-parse', 'HEAD~1');
    git(clone, 'update-ref', '-d', 'refs/remotes/origin/feature');
    expect(ensureBase('origin/feature', clone)).toBe(feature);
    expect(ensureBase('feature', clone)).toBe('feature');
    expect(git(clone, 'rev-list', '--count', 'HEAD')).toBe('2');
  });

  it('fetches a remote-tracking branch, a branch by its name and a commit', () => {
    const tracking = shallowClone('tracking');
    expect(commitExists('origin/main', tracking)).toBe(false);
    expect(ensureBase('origin/main', tracking)).toBe('origin/main');
    expect(git(tracking, 'rev-parse', 'origin/main')).toBe(main);
    expect(git(tracking, 'diff', '--name-only', 'origin/main')).toBe('a.txt');

    expect(ensureBase('main', shallowClone('plain'))).toBe(main);
    expect(ensureBase(main, shallowClone('commit'))).toBe(main);
    expect(ensureCommit(main, shallowClone('ensure'))).toBe(true);
  });

  it('says that it cannot have a base that is nowhere, and that the clone is shallow', () => {
    const clone = shallowClone('nowhere');
    expect(() => ensureBase('origin/none', clone)).toThrow(/"origin\/none" is not in this clone.*the clone is shallow/);
    expect(() => ensureBase('0'.repeat(40), clone)).toThrow(/is not in this clone/);
    expect(() => ensureBase('none', remote)).toThrow(/git could not fetch it$/);
  });

  it('refuses a base git would read as an option', () => {
    expect(() => readBaseRef('--output=x')).toThrow(/starts with a dash/);
    expect(readBaseRef('main')).toBe('main');
  });
});

describe('the .piwi folder', () => {
  it('keeps what it is given by name and key, out of git', () => {
    const dir = path.join(root, 'kept');
    fs.mkdirSync(dir);
    git(dir, 'init', '-q');
    expect(readKept(dir, 'cache.json', 'a')).toBeNull();
    keep(dir, 'cache.json', 'a', { n: 1 });
    keep(dir, 'cache.json', 'b', [2]);
    expect(readKept(dir, 'cache.json', 'a')).toEqual({ n: 1 });
    expect(readKept(dir, 'cache.json', 'b')).toEqual([2]);
    expect(git(dir, 'status', '--porcelain')).toBe('');
    fs.writeFileSync(path.join(dir, '.piwi', 'cache.json'), '{');
    expect(readKept(dir, 'cache.json', 'a')).toBeNull();
  });

  it('never fails a command for a folder it cannot write', () => {
    const file = path.join(root, 'file');
    fs.writeFileSync(file, '');
    expect(() => keep(file, 'cache.json', 'a', 1)).not.toThrow();
  });
});
