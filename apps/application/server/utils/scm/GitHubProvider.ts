import {
  ScmProvider,
  type RerunDispatchRequest,
  type RerunDispatchResult,
  truncatePatch,
  MAX_SCM_FILES_TOTAL,
  HOST_MAX_PAGE_SIZE,
  MAX_FILE_BYTES,
  FETCH_TIMEOUT_MS,
  readBlobText,
} from './ScmProvider';
import { isGitObjectId } from '#shared/utils/hash';
import type {
  ChangedFile,
  ScmCommit,
  ScmCommitDetail,
  ScmCommitAuthor,
  ScmChanges,
  ScmFileContent,
  ScmEntityRef,
  ScmEntityState,
  ScmPullRequest,
  ScmCommitStatus,
  ScmFileEdit,
  CreatePullRequestInput,
  ScmCommentList,
  ScmCommentTarget,
  ScmListedComment,
  ScmPostedComment,
} from './ScmProvider';
import { TtlCache } from '../ttl-cache';
import { isValidGitRef, encodeGitRef, encodePathSegments } from './refs';
import type { CiActionTarget } from '#shared/ci-actions';
import { githubApiBase } from '#shared/scm-urls';
import { CHECK_ANNOTATIONS_PER_REQUEST, type CheckAnnotation, type CheckConclusion } from '#shared/pr-feedback';

/** Turn a non-2xx GitHub response into an Error carrying the API's own message. */
async function githubError(res: Response, action: string): Promise<Error> {
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  return new Error(`GitHub ${action} failed (${res.status}): ${body.message ?? res.statusText}`);
}

/**
 * The run a workflow dispatch created, from the `200` answer a request with
 * `return_run_details` gets: its id and its page, or null when the answer names
 * no run, or a page that is not a run of the repository (`runsUrl`).
 */
async function readDispatchedRun(res: Response, runsUrl: string): Promise<{ runId: string; url: string } | null> {
  const body = (await res.json().catch(() => null)) as { workflow_run_id?: unknown; html_url?: unknown } | null;
  const id = body?.workflow_run_id;
  const runId = typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
  const url = typeof body?.html_url === 'string' ? body.html_url : null;
  // GitHub may spell the repository in another case than the project pinned it.
  if (!runId || !url?.toLowerCase().startsWith(runsUrl.toLowerCase())) return null;
  return { runId, url };
}

/** A changed file as the compare and commit endpoints list it; `sha` is the file's blob id at the head. */
interface GitHubChangedFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  sha?: string | null;
  previous_filename?: string;
}

/** A changed file of GitHub's in the provider's shape, with its head blob unless it was removed. */
function changedFileOf(f: GitHubChangedFile): ChangedFile {
  return {
    filename: f.filename,
    ...(f.previous_filename ? { previousFilename: f.previous_filename } : {}),
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch ? truncatePatch(f.patch) : undefined,
    ...(f.status !== 'removed' && isGitObjectId(f.sha) ? { blob: f.sha.toLowerCase() } : {}),
  };
}

/** The most pages of a pull request's comments read to find Piwi's own. */
const MAX_COMMENT_PAGES = 10;

/** A check run as Piwi publishes it: in progress while its run runs, then completed with a conclusion. */
export interface ScmCheckRun {
  name: string;
  status: 'in_progress' | 'completed';
  /** Required once `completed`. */
  conclusion?: CheckConclusion;
  /** The Piwi run's id, which finds its check run again on the commit. */
  externalId: string;
  /** The run's page on Piwi. */
  detailsUrl: string;
  output: { title: string; summary: string };
  annotations?: CheckAnnotation[];
}

/** The most files the compare endpoint lists for a range; a range listing this many may have more. */
const GITHUB_MAX_COMPARE_FILES = 300;

/** A commit as `fetchChanges` and `fetchCommitDiff` list it. */
function commitOf(sha: string, message: string): ScmCommit {
  return { sha: sha.slice(0, 7), message: (message.split('\n')[0] ?? '').trim(), fullMessage: message };
}

const listBranchesCache = new TtlCache<string[]>(3 * 60 * 1000);
const listCommitsCache = new TtlCache<ScmCommitDetail[]>(3 * 60 * 1000);
const fetchChangesCache = new TtlCache<ScmChanges>(10 * 60 * 1000);
const fetchCommitDiffCache = new TtlCache<ScmChanges>(10 * 60 * 1000);
// Content is immutable per SHA, so cache it (incl. negative lookups) for longer.
const fetchFileCache = new TtlCache<ScmFileContent | null>(30 * 60 * 1000);
const fetchTreeCache = new TtlCache<string[]>(10 * 60 * 1000);
const defaultBranchCache = new TtlCache<string | null>(30 * 60 * 1000);
// Author is immutable per SHA, so cache it (incl. negative lookups) for longer.
const commitAuthorCache = new TtlCache<ScmCommitAuthor | null>(30 * 60 * 1000);

export class GitHubProvider extends ScmProvider {
  readonly provider = 'github' as const;
  get webUrl(): string {
    return `https://${this.host}/${this.repoPath}`;
  }

  /** The host's REST API, without a trailing slash (`githubApiBase`). */
  private readonly api: string;
  private app = false;

  constructor(
    /** The repository's `owner/name`. */
    readonly repoPath: string,
    token: string | null,
    /** github.com, or a GitHub Enterprise host of `PIWI_SCM_GITHUB_HOSTS`. */
    readonly host: string = 'github.com',
  ) {
    super(token);
    this.host = host.toLowerCase();
    this.api = githubApiBase(this.host);
  }

  /** The repository in module-level cache keys: with its host, unless on github.com. */
  private get cacheRepo(): string {
    return this.host === 'github.com' ? this.repoPath : `${this.host}/${this.repoPath}`;
  }

  /** The repository's API URL on its host's API, which the credential's destination must hold. */
  get apiUrl(): string {
    const [owner = '', name = ''] = this.repoPath
      .replace(/\.git$/, '')
      .toLowerCase()
      .split('/');
    return `${this.api}/repos/${owner}/${name}`;
  }

  /** When the GitHub App's token this provider carries is due for renewal (`github-app.ts`), in epoch milliseconds. */
  appRenewAt = Number.POSITIVE_INFINITY;

  /** The App's URL-friendly name, which its bot account is named after; null when the host did not say. */
  private appSlug: string | null = null;

  /**
   * Mark the provider as carrying a GitHub App's installation token (`github-app.ts`), due for renewal at `renewAt`:
   * it can publish check runs, and its comments are by the bot account of the App named `slug`.
   */
  asApp(renewAt = Number.POSITIVE_INFINITY, slug: string | null = null): this {
    this.app = true;
    this.appRenewAt = renewAt;
    this.appSlug = slug;
    return this;
  }

  /** Whether the provider carries a GitHub App's installation token, which alone can publish check runs. */
  get postsAsApp(): boolean {
    return this.app && this.hasToken;
  }

  protected override makeHeaders() {
    return {
      ...super.makeHeaders(),
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  }

  async listBranches(limit = 100): Promise<string[]> {
    const key = `${this.keyPrefix}:branches:${this.cacheRepo}:${limit}`;
    const hit = listBranchesCache.get(key);
    if (hit !== undefined) return hit;

    const res = await fetch(`${this.api}/repos/${this.repoPath}/branches?per_page=${limit}`, {
      headers: this.makeHeaders(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{ name: string }>;
    const result = data.map((b) => b.name);
    listBranchesCache.set(key, result);
    return result;
  }

  async listCommits(limit = 50, branch?: string): Promise<ScmCommitDetail[]> {
    const key = `${this.keyPrefix}:${this.cacheRepo}:${limit}:${branch ?? ''}`;
    const hit = listCommitsCache.get(key);
    if (hit !== undefined) return hit;

    // A page holds at most 100 commits: page until `limit`.
    const perPage = Math.min(limit, HOST_MAX_PAGE_SIZE);
    const result: ScmCommitDetail[] = [];
    let complete = true;
    for (let page = 1; result.length < limit; page++) {
      const url = new URL(`${this.api}/repos/${this.repoPath}/commits`);
      url.searchParams.set('per_page', String(perPage));
      url.searchParams.set('page', String(page));
      if (branch) url.searchParams.set('sha', branch);
      const res = await fetch(url.toString(), {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        if (page === 1) return [];
        complete = false;
        break;
      }
      const data = (await res.json()) as Array<{
        sha: string;
        commit: { message: string; author: { name: string; date: string } | null };
      }>;
      for (const c of data) {
        result.push({
          sha: c.sha,
          shortSha: c.sha.slice(0, 7),
          message: (c.commit.message.split('\n')[0] ?? '').trim(),
          author: c.commit.author?.name ?? '',
          date: c.commit.author?.date ?? '',
        });
      }
      if (data.length < perPage) break;
    }
    result.splice(limit);
    if (!complete) return result;
    listCommitsCache.set(key, result);
    return result;
  }

  async fetchChanges(fromSha: string, toSha: string): Promise<ScmChanges | null> {
    if (!isValidGitRef(fromSha) || !isValidGitRef(toSha)) return null;
    const key = `${this.keyPrefix}:${this.cacheRepo}:${fromSha}:${toSha}`;
    const hit = fetchChangesCache.get(key);
    if (hit !== undefined) return hit;

    // One request without a paging parameter: the compare endpoint then lists
    // the range's newest 250 commits, oldest first, and up to 300 changed files.
    const res = await fetch(
      `${this.api}/repos/${this.repoPath}/compare/${encodeGitRef(fromSha)}...${encodeGitRef(toSha)}`,
      { headers: this.makeHeaders(), signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      total_commits?: number;
      commits?: Array<{ sha: string; commit: { message: string } }>;
      files?: GitHubChangedFile[];
    };
    const listed = data.files ?? [];
    const commits = (data.commits ?? []).map((c) => commitOf(c.sha, c.commit.message));
    const result: ScmChanges = {
      commits,
      commitsTruncated: (data.total_commits ?? 0) > commits.length,
      files: listed.slice(0, MAX_SCM_FILES_TOTAL).map(changedFileOf),
      filesTruncated: listed.length >= GITHUB_MAX_COMPARE_FILES,
    };
    fetchChangesCache.set(key, result);
    return result;
  }

  async fetchCommitDiff(sha: string): Promise<ScmChanges | null> {
    if (!isValidGitRef(sha)) return null;
    const key = `${this.keyPrefix}:${this.cacheRepo}:${sha}`;
    const hit = fetchCommitDiffCache.get(key);
    if (hit !== undefined) return hit;

    // One page holds up to 300 files; a link to a next page says the commit has more.
    const res = await fetch(`${this.api}/repos/${this.repoPath}/commits/${encodeGitRef(sha)}`, {
      headers: this.makeHeaders(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw await githubError(res, `reading commit ${sha}`);
    const data = (await res.json()) as {
      sha?: string;
      commit?: { message?: string };
      files?: GitHubChangedFile[];
    };
    const listed = data.files ?? [];
    const result: ScmChanges = {
      commits: data.sha ? [commitOf(data.sha, data.commit?.message ?? '')] : [],
      files: listed.slice(0, MAX_SCM_FILES_TOTAL).map(changedFileOf),
      filesTruncated: listed.length > MAX_SCM_FILES_TOTAL || /rel="next"/.test(res.headers.get('link') ?? ''),
    };
    fetchCommitDiffCache.set(key, result);
    return result;
  }

  async getCommitAuthor(sha: string): Promise<ScmCommitAuthor | null> {
    if (!isValidGitRef(sha)) return null;
    const key = `${this.keyPrefix}:author:${this.cacheRepo}:${sha}`;
    const hit = commitAuthorCache.get(key);
    if (hit !== undefined) return hit;

    try {
      const res = await fetch(`${this.api}/repos/${this.repoPath}/commits/${encodeGitRef(sha)}`, {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        // GitHub answers 422 for a commit the repository does not have.
        if (res.status === 404 || res.status === 422) commitAuthorCache.set(key, null);
        return null;
      }
      const data = (await res.json()) as { commit?: { author?: { name?: string; email?: string } } };
      const name = data.commit?.author?.name?.trim() ?? '';
      const email = data.commit?.author?.email?.trim() ?? '';
      const result = email ? { name: name || email, email } : null;
      commitAuthorCache.set(key, result);
      return result;
    } catch {
      return null;
    }
  }

  async fetchIssue(number: number): Promise<ScmEntityRef | null> {
    return this.fetchEntity('issues', number);
  }

  async fetchPullRequest(number: number): Promise<ScmEntityRef | null> {
    return this.fetchEntity('pulls', number);
  }

  private async fetchEntity(endpoint: 'issues' | 'pulls', number: number): Promise<ScmEntityRef | null> {
    if (!Number.isInteger(number) || number <= 0) return null;
    try {
      const res = await fetch(`${this.api}/repos/${this.repoPath}/${endpoint}/${number}`, {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        title?: string;
        state?: string;
        merged?: boolean;
        draft?: boolean;
        user?: { login?: string };
        html_url?: string;
        updated_at?: string;
      };
      const state: ScmEntityState =
        endpoint === 'pulls'
          ? data.merged
            ? 'merged'
            : data.state === 'closed'
              ? 'closed'
              : data.draft
                ? 'draft'
                : 'open'
          : data.state === 'closed'
            ? 'closed'
            : data.state === 'open'
              ? 'open'
              : null;
      return {
        title: data.title ?? null,
        state,
        author: data.user?.login ?? null,
        url: data.html_url ?? null,
        updatedAt: data.updated_at ?? null,
      };
    } catch {
      return null;
    }
  }

  async fetchFileAtRef(path: string, ref: string): Promise<ScmFileContent | null> {
    if (!isValidGitRef(ref)) return null;
    const cleanPath = path.replace(/^\//, '');
    const key = `${this.keyPrefix}:file:${this.cacheRepo}:${ref}:${cleanPath}`;
    const hit = fetchFileCache.get(key);
    if (hit !== undefined) return hit;

    const url = new URL(`${this.api}/repos/${this.repoPath}/contents/${encodePathSegments(cleanPath)}`);
    url.searchParams.set('ref', ref);
    const res = await fetch(url.toString(), {
      headers: { ...this.makeHeaders(), Accept: 'application/vnd.github.raw' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      // Only a missing file is an answer to keep; a refused or failed request is tried again.
      if (res.status === 404) fetchFileCache.set(key, null);
      return null;
    }
    const raw = await res.text();
    const result: ScmFileContent = {
      path: cleanPath,
      content: raw.length > MAX_FILE_BYTES ? raw.slice(0, MAX_FILE_BYTES) : raw,
      truncated: raw.length > MAX_FILE_BYTES,
    };
    fetchFileCache.set(key, result);
    return result;
  }

  override async fetchBlob(blob: string): Promise<string | null> {
    if (!isGitObjectId(blob)) return null;
    const res = await fetch(`${this.api}/repos/${this.repoPath}/git/blobs/${blob.toLowerCase()}`, {
      headers: { ...this.makeHeaders(), Accept: 'application/vnd.github.raw+json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return res.ok ? readBlobText(res) : null;
  }

  async fetchTree(ref: string): Promise<string[] | null> {
    if (!isValidGitRef(ref)) return null;
    const key = `${this.keyPrefix}:tree:${this.cacheRepo}:${ref}`;
    const hit = fetchTreeCache.get(key);
    if (hit !== undefined) return hit;

    const treePaths = async (treeish: string): Promise<string[] | null> => {
      const res = await fetch(`${this.api}/repos/${this.repoPath}/git/trees/${encodeGitRef(treeish)}?recursive=1`, {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { tree?: Array<{ path: string; type: string }> };
      return (data.tree ?? []).filter((e) => e.type === 'blob').map((e) => e.path);
    };

    // The trees endpoint takes a tree SHA or ref. A commit SHA usually resolves
    // too, but when it doesn't, resolve the commit to its tree SHA and retry.
    let result = await treePaths(ref);
    if (result === null) {
      const commitRes = await fetch(`${this.api}/repos/${this.repoPath}/commits/${encodeGitRef(ref)}`, {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!commitRes.ok) return null;
      const commit = (await commitRes.json()) as { commit?: { tree?: { sha?: string } } };
      const treeSha = commit.commit?.tree?.sha;
      if (!treeSha) return null;
      result = await treePaths(treeSha);
    }
    if (result === null) return null;
    fetchTreeCache.set(key, result);
    return result;
  }

  async probeError(branch?: string): Promise<string | null> {
    try {
      const res = await fetch(`${this.api}/repos/${this.repoPath}`, { headers: this.makeHeaders() });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        const msg = body?.message ?? `GitHub API returned ${res.status}`;
        if (res.status === 403 && msg.toLowerCase().includes('rate limit')) {
          return 'GitHub API rate limit exceeded. Pick an SCM credential in Settings → Source control to increase the limit.';
        }
        if (res.status === 404)
          return 'Repository not found on GitHub. Check the remote URL in your test run metadata.';
        if (res.status === 401)
          return 'GitHub API authentication failed. Check the SCM credential in Settings → Credentials.';
        return `GitHub API error: ${msg}`;
      }
      return `No commits found on ${branch ? `branch '${branch}'` : 'the default branch'}.`;
    } catch {
      return 'Could not reach the GitHub API. Check your network connection.';
    }
  }

  override async getDefaultBranch(): Promise<string | null> {
    const key = `${this.keyPrefix}:default-branch:${this.cacheRepo}`;
    const cached = defaultBranchCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const res = await fetch(`${this.api}/repos/${this.repoPath}`, { headers: this.makeHeaders() });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => ({}))) as { default_branch?: string };
      const branch = body.default_branch?.trim() || null;
      defaultBranchCache.set(key, branch);
      return branch;
    } catch {
      return null;
    }
  }

  // ── Pull-request feedback ──────────────────────────────────────────────────

  override async findPullRequestForBranch(branch: string): Promise<ScmPullRequest | null> {
    if (!branch) return null;
    try {
      // `head` needs the owner prefix; the owner is the first repoPath segment.
      const owner = this.repoPath.split('/')[0] ?? '';
      const url = new URL(`${this.api}/repos/${this.repoPath}/pulls`);
      url.searchParams.set('state', 'open');
      url.searchParams.set('head', `${owner}:${branch}`);
      url.searchParams.set('per_page', '1');

      const res = await fetch(url.toString(), {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as Array<{ number?: number; html_url?: string; base?: { ref?: string } }>;
      const pr = data[0];
      if (!pr?.number) return null;
      return {
        number: pr.number,
        url: pr.html_url ?? `${this.webUrl}/pull/${pr.number}`,
        baseBranch: pr.base?.ref ?? null,
      };
    } catch {
      return null;
    }
  }

  override async upsertPullRequestComment(prNumber: number, marker: string, body: string): Promise<boolean> {
    return (await this.postPullRequestComment(prNumber, marker, body)) !== null;
  }

  protected override async doPostPullRequestComment(
    prNumber: number,
    marker: string,
    body: string,
    target: ScmCommentTarget,
  ): Promise<ScmPostedComment | null> {
    if (!this.token) return null;
    try {
      // A PR comment is an issue comment.
      const existingId = await this.ownComment(await this.listComments(prNumber), marker, target);

      const url = existingId
        ? `${this.api}/repos/${this.repoPath}/issues/comments/${existingId}`
        : `${this.api}/repos/${this.repoPath}/issues/${prNumber}/comments`;

      const res = await fetch(url, {
        method: existingId ? 'PATCH' : 'POST',
        headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ body }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const posted = (await res.json().catch(() => null)) as { id?: number } | null;
      const id = posted?.id ?? existingId;
      return { id: id != null ? String(id) : null };
    } catch {
      return null;
    }
  }

  /** The pull request's comments, oldest first, from at most {@link MAX_COMMENT_PAGES} pages. */
  private async listComments(prNumber: number): Promise<ScmCommentList> {
    const listed: ScmListedComment[] = [];
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const listUrl = new URL(`${this.api}/repos/${this.repoPath}/issues/${prNumber}/comments`);
      listUrl.searchParams.set('per_page', String(HOST_MAX_PAGE_SIZE));
      listUrl.searchParams.set('page', String(page));
      const listRes = await fetch(listUrl.toString(), {
        headers: this.makeHeaders(),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!listRes.ok) return { comments: listed, complete: false };
      const comments = (await listRes.json()) as Array<{
        id?: number;
        body?: string;
        user?: { login?: string } | null;
      }>;
      for (const c of comments) {
        if (typeof c.id !== 'number' || typeof c.body !== 'string') continue;
        listed.push({ id: c.id, body: c.body, author: c.user?.login?.toLowerCase() ?? null });
      }
      if (comments.length < HOST_MAX_PAGE_SIZE) return { comments: listed, complete: true };
    }
    return { comments: listed, complete: false };
  }

  override get accountUrl(): string {
    return `${this.api}/user`;
  }

  /** The login the token posts as: `<app>[bot]` for a GitHub App's, whose token cannot read `/user`. */
  protected override async fetchOwnAccount(): Promise<string | null> {
    if (this.app) return this.appSlug ? `${this.appSlug.toLowerCase()}[bot]` : null;
    return (await this.accountAnswer<{ login?: string }>(this.makeHeaders()))?.login?.toLowerCase() ?? null;
  }

  protected override async doPostCommitStatus(sha: string, status: ScmCommitStatus): Promise<boolean> {
    if (!this.token || !isValidGitRef(sha)) return false;
    try {
      const res = await fetch(`${this.api}/repos/${this.repoPath}/statuses/${encodeGitRef(sha)}`, {
        method: 'POST',
        headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          state: status.state,
          description: status.description,
          target_url: status.targetUrl,
          context: status.context,
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  // ── Check runs (GitHub App only) ───────────────────────────────────────────

  /**
   * Create or update the check run of a Piwi run on `sha`, and return its id:
   * the one given, else the one on the commit whose `external_id` is the
   * run's, else a new one. The annotations go 50 a request, the first batch
   * with the check run itself. Null when the host did not accept it, or the
   * provider carries no GitHub App token ({@link postsAsApp}).
   */
  async publishCheckRun(sha: string, check: ScmCheckRun, id: string | null): Promise<string | null> {
    if (!this.postsAsApp || !isValidGitRef(sha)) return null;
    try {
      return await this.write(
        { feature: 'scm-status', subject: { type: 'commit', id: sha } },
        () => this.doPublishCheckRun(sha, check, id),
        (posted) => (posted ? null : 'The host did not accept the check run.'),
      );
    } catch {
      return null;
    }
  }

  private async doPublishCheckRun(sha: string, check: ScmCheckRun, knownId: string | null): Promise<string | null> {
    const id = knownId ?? (await this.findCheckRun(sha, check.name, check.externalId));
    const annotations = check.annotations ?? [];
    const batches: CheckAnnotation[][] = [];
    for (let i = 0; i < annotations.length; i += CHECK_ANNOTATIONS_PER_REQUEST) {
      batches.push(annotations.slice(i, i + CHECK_ANNOTATIONS_PER_REQUEST));
    }
    const output = (batch: CheckAnnotation[] | undefined) => ({
      title: check.output.title,
      summary: check.output.summary,
      ...(batch?.length ? { annotations: batch } : {}),
    });
    const now = new Date().toISOString();
    const body = {
      name: check.name,
      external_id: check.externalId,
      details_url: check.detailsUrl,
      status: check.status,
      ...(check.status === 'completed' ? { conclusion: check.conclusion ?? 'neutral', completed_at: now } : {}),
      output: output(batches[0]),
    };
    const res = await fetch(
      id
        ? `${this.api}/repos/${this.repoPath}/check-runs/${encodeURIComponent(id)}`
        : `${this.api}/repos/${this.repoPath}/check-runs`,
      {
        method: id ? 'PATCH' : 'POST',
        headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(id ? body : { ...body, head_sha: sha, started_at: now }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    const posted = (await res.json().catch(() => null)) as { id?: number } | null;
    const checkId = posted?.id != null ? String(posted.id) : id;
    if (!checkId) return null;
    for (const batch of batches.slice(1)) {
      const more = await fetch(`${this.api}/repos/${this.repoPath}/check-runs/${encodeURIComponent(checkId)}`, {
        method: 'PATCH',
        headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ output: output(batch) }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!more.ok) break;
    }
    return checkId;
  }

  /** The id of the check run named `name` on `sha` whose `external_id` is `externalId`, or null. */
  private async findCheckRun(sha: string, name: string, externalId: string): Promise<string | null> {
    const url = new URL(`${this.api}/repos/${this.repoPath}/commits/${encodeGitRef(sha)}/check-runs`);
    url.searchParams.set('check_name', name);
    url.searchParams.set('filter', 'all');
    url.searchParams.set('per_page', String(HOST_MAX_PAGE_SIZE));
    const res = await fetch(url.toString(), {
      headers: this.makeHeaders(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }).catch(() => null);
    if (!res?.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      check_runs?: Array<{ id?: number; external_id?: string }>;
    } | null;
    const found = data?.check_runs?.find((run) => run.external_id === externalId && typeof run.id === 'number');
    return found ? String(found.id) : null;
  }

  // ── Write capability (auto-heal) ───────────────────────────────────────────

  override async getBranchHead(branch: string): Promise<string | null> {
    if (!isValidGitRef(branch)) return null;
    const res = await fetch(`${this.api}/repos/${this.repoPath}/git/ref/heads/${encodeGitRef(branch)}`, {
      headers: this.makeHeaders(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw await githubError(res, 'read branch');
    const data = (await res.json()) as { object?: { sha?: string } };
    return data.object?.sha ?? null;
  }

  protected override async doCreateBranch(name: string, fromSha: string): Promise<void> {
    const res = await fetch(`${this.api}/repos/${this.repoPath}/git/refs`, {
      method: 'POST',
      headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: `refs/heads/${name}`, sha: fromSha }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw await githubError(res, 'create branch');
  }

  protected override async doCommitFiles(branch: string, message: string, files: ScmFileEdit[]): Promise<string> {
    const headSha = await this.getBranchHead(branch);
    if (!headSha) throw new Error(`GitHub commit failed: branch ${branch} not found`);

    const commitRes = await fetch(`${this.api}/repos/${this.repoPath}/git/commits/${headSha}`, {
      headers: this.makeHeaders(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!commitRes.ok) throw await githubError(commitRes, 'read base commit');
    const baseTree = ((await commitRes.json()) as { tree?: { sha?: string } }).tree?.sha;
    if (!baseTree) throw new Error('GitHub commit failed: could not resolve the base tree');

    // A tree entry with `content` lets GitHub create the blob inline — one call.
    const treeRes = await fetch(`${this.api}/repos/${this.repoPath}/git/trees`, {
      method: 'POST',
      headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        base_tree: baseTree,
        tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!treeRes.ok) throw await githubError(treeRes, 'create tree');
    const treeSha = ((await treeRes.json()) as { sha?: string }).sha;
    if (!treeSha) throw new Error('GitHub commit failed: tree response had no sha');

    const newCommitRes = await fetch(`${this.api}/repos/${this.repoPath}/git/commits`, {
      method: 'POST',
      headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, tree: treeSha, parents: [headSha] }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!newCommitRes.ok) throw await githubError(newCommitRes, 'create commit');
    const newSha = ((await newCommitRes.json()) as { sha?: string }).sha;
    if (!newSha) throw new Error('GitHub commit failed: commit response had no sha');

    const refRes = await fetch(`${this.api}/repos/${this.repoPath}/git/refs/heads/${encodeGitRef(branch)}`, {
      method: 'PATCH',
      headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ sha: newSha, force: false }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!refRes.ok) throw await githubError(refRes, 'update branch');
    return newSha;
  }

  protected override async doCreatePullRequest(input: CreatePullRequestInput): Promise<ScmPullRequest> {
    const res = await fetch(`${this.api}/repos/${this.repoPath}/pulls`, {
      method: 'POST',
      headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: input.title,
        body: input.body,
        head: input.head,
        base: input.base,
        draft: input.draft,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw await githubError(res, 'open pull request');
    const pr = (await res.json()) as { number?: number; html_url?: string };
    if (!pr.number) throw new Error('GitHub pull request response had no number');
    return { number: pr.number, url: pr.html_url ?? `${this.webUrl}/pull/${pr.number}` };
  }

  // ── CI re-run ──────────────────────────────────────────────────────────────

  protected override async doDispatchRerun(
    target: CiActionTarget,
    playwrightArgs: string,
    request: RerunDispatchRequest = {},
  ): Promise<RerunDispatchResult> {
    if (target.type !== 'github') throw new Error('No GitHub workflow configured for CI re-run');
    const ref = request.ref || target.ref;
    const inputs: Record<string, string> = { ...request.inputs, [target.argsInput]: playwrightArgs };
    if (target.dispatchIdInput && request.dispatchId) inputs[target.dispatchIdInput] = request.dispatchId;

    const send = (body: Record<string, unknown>) =>
      fetch(`${this.api}/repos/${this.repoPath}/actions/workflows/${encodeURIComponent(target.workflow)}/dispatches`, {
        method: 'POST',
        headers: { ...this.makeHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    let res = await send({ ref, inputs, return_run_details: true });
    // A GitHub that does not know the parameter refuses the whole request, and dispatched nothing.
    if (res.status === 422) {
      const refusal = await githubError(res, 'dispatch workflow');
      if (!refusal.message.includes('return_run_details')) throw refusal;
      res = await send({ ref, inputs });
    }
    if (!res.ok) throw await githubError(res, 'dispatch workflow');

    const created = res.status === 200 ? await readDispatchedRun(res, `${this.webUrl}/actions/runs/`) : null;
    if (created) return { url: created.url, ref, runId: created.runId };
    // A 204 names no run: link to the workflow's runs on the branch.
    const runs = new URL(`${this.webUrl}/actions/workflows/${target.workflow}`);
    runs.searchParams.set('query', `branch:${ref}`);
    return { url: runs.toString(), ref };
  }
}
