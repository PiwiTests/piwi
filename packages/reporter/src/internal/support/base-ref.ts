import { execFileSync } from 'node:child_process';

/** How long fetching one commit or branch may take. */
const FETCH_TIMEOUT_MS = 120_000;

/** A full or abbreviated commit id. */
const COMMIT_ID = /^[0-9a-f]{7,64}$/i;

/**
 * A `--base` value as git is given it: a ref, never an option, which git would read a value starting with `-` as.
 * Throws on one.
 */
export function readBaseRef(value: string): string {
  if (value.startsWith('-')) throw new Error(`--base must name a git ref, and "${value}" starts with a dash`);
  return value;
}

/** Git's output, trimmed; null when the command fails. */
function gitOutput(cwd: string, args: string[], timeout?: number): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout }).trim();
  } catch {
    return null;
  }
}

/** Whether `ref` names a commit this clone holds. */
export function commitExists(ref: string, cwd: string = process.cwd()): boolean {
  return gitOutput(cwd, ['cat-file', '-e', `${ref}^{commit}`]) !== null;
}

/** Fetch what `refspec` names from `remote`, at the depth of one commit into a shallow clone. */
function fetchFrom(cwd: string, remote: string, refspec: string): boolean {
  const shallow = gitOutput(cwd, ['rev-parse', '--is-shallow-repository']) === 'true';
  const args = ['fetch', '--quiet', '--no-tags', ...(shallow ? ['--depth=1'] : []), remote, refspec];
  return gitOutput(cwd, args, FETCH_TIMEOUT_MS) !== null;
}

/** Whether `commit` is in this clone, once fetched from `origin` when a shallow clone lacks it. */
export function ensureCommit(commit: string, cwd: string = process.cwd()): boolean {
  if (commitExists(commit, cwd)) return true;
  return fetchFrom(cwd, 'origin', commit) && commitExists(commit, cwd);
}

/**
 * The base a diff reads, once this clone holds it: a CI checkout of one commit has neither the target branch nor its
 * remote-tracking ref. `origin/main` is fetched into that ref, and a commit id or a branch's plain name from `origin`,
 * the name standing for its commit. Throws on a base that cannot be had.
 */
export function ensureBase(base: string, cwd: string = process.cwd()): string {
  if (commitExists(base, cwd)) return base;
  if (COMMIT_ID.test(base) && ensureCommit(base, cwd)) return base;
  const remotes = (gitOutput(cwd, ['remote']) ?? '').split('\n').filter(Boolean);
  const remote = remotes.find((name) => base.startsWith(`${name}/`));
  if (remote) {
    const branch = base.slice(remote.length + 1);
    fetchFrom(cwd, remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`);
    if (commitExists(base, cwd)) return base;
  } else if (remotes.includes('origin') && fetchFrom(cwd, 'origin', base)) {
    const fetched = gitOutput(cwd, ['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}']);
    if (fetched) return fetched;
  }
  const shallow = gitOutput(cwd, ['rev-parse', '--is-shallow-repository']) === 'true';
  throw new Error(
    `the base "${base}" is not in this clone, and git could not fetch it${shallow ? ': the clone is shallow, so check out more history (fetch-depth: 0 on GitHub Actions)' : ''}`,
  );
}
