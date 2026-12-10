import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * `.husky/_/` is husky's own folder: every install (`prepare`) writes it again. The repository's hooks are the files of
 * `.husky/`, the Git LFS upload included (`.husky/pre-push`).
 */
test('no file of the folder husky writes is tracked', () => {
  const tracked = execFileSync('git', ['ls-files', '--', '.husky/_'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  expect(tracked, 'husky rewrites these on every npm install: remove them with git rm --cached').toBe('');
});
