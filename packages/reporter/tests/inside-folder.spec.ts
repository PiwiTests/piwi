import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isInsideFolder } from '../src/internal/support/inside-folder.js';

describe('isInsideFolder', () => {
  let root: string;
  let folder: string;
  let outside: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-inside-')));
    folder = path.join(root, 'repo');
    outside = path.join(root, 'outside');
    fs.mkdirSync(folder);
    fs.mkdirSync(outside);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('is true for a file below the folder, written yet or not', () => {
    expect(isInsideFolder(folder, path.join(folder, 'tests', 'bugs', 'a.spec.ts'))).toBe(true);
    expect(isInsideFolder(folder, path.join(folder, 'tests', '..', 'a.spec.ts'))).toBe(true);
  });

  it('is false for the folder itself, a file beside it and a path that climbs out', () => {
    expect(isInsideFolder(folder, folder)).toBe(false);
    expect(isInsideFolder(folder, path.join(outside, 'a.spec.ts'))).toBe(false);
    expect(isInsideFolder(folder, path.join(folder, '..', 'outside', 'a.spec.ts'))).toBe(false);
    expect(isInsideFolder(folder, path.join(root, 'repo-sibling', 'a.spec.ts'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('is false for a file reached through a link that leads out', () => {
    fs.symlinkSync(outside, path.join(folder, 'linked'));
    expect(isInsideFolder(folder, path.join(folder, 'linked', 'a.spec.ts'))).toBe(false);
  });
});
