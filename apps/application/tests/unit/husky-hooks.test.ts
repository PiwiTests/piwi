import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * `.husky/_/` is husky's own folder: every install (`prepare`) writes it again, with a `.gitignore` of its own. The
 * repository's hooks are the files of `.husky/`, the Git LFS upload included (`.husky/pre-push`).
 */
describe('the folder husky writes', () => {
  test('holds no tracked file', () => {
    const tracked = execFileSync('git', ['ls-files', '--', '.husky/_'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    expect(tracked, 'husky rewrites these on every npm install: remove them with git rm -r --cached .husky/_').toBe('');
  });

  test('is ignored by the root .gitignore, before husky writes its own', () => {
    const rules = readFileSync(join(repoRoot, '.gitignore'), 'utf8').split(/\r?\n/);
    expect(rules, 'git-lfs writes its hooks there in a checkout husky has not set up yet').toContain('.husky/_/');
  });
});
