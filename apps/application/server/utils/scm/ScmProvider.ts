import {
  CODEOWNERS_PATHS,
  compileCodeowners,
  parseCodeowners,
  type CompiledCodeowners,
} from '@piwitests/core/codeowners';
import { fnv1a32 } from '@piwitests/core/hash';
import type { CiActionTarget } from '#shared/ci-actions';
import type { ScmWriteFeature } from '#shared/credentials';
import { PATCH_TRUNCATED_NOTE } from '#shared/patch';

/** What a CI re-run dispatch carries besides the Playwright arguments. */
export interface RerunDispatchRequest {
  /** The branch to run on; the target's configured ref when absent. */
  ref?: string | null;
  /** The dispatch's id, sent where the target names an input for it. */
  dispatchId?: string;
  /** An action's inputs, sent beside the arguments; never part of them. */
  inputs?: Record<string, string>;
  /** The CI action dispatched, which the credential's log names. */
  actionId?: string;
}

/** What a provider answers to a CI re-run dispatch. */
export interface RerunDispatchResult {
  url: string;
  /** The branch the pipeline runs on. */
  ref?: string;
  /** GitHub's id for the workflow run the dispatch created, when GitHub answered one. */
  runId?: string;
  /** GitLab's pipeline id. */
  pipelineId?: string;
  /** Bitbucket's build number. */
  buildNumber?: string;
}
import { commitUrl, compareUrl, fileUrl, type ScmProviderName } from '#shared/scm-urls';

export interface ChangedFile {
  filename: string;
  /** The file's path before a rename, where the host gives it. */
  previousFilename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  /**
   * The git blob id of the file at the head commit, where the host gives it
   * (GitHub and a local clone; never for a removed file). Suspect lines use it
   * to tell whether a test's coverage refers to this version of the file.
   */
  blob?: string;
}

export interface ScmCommit {
  sha: string;
  /** The subject: the message's first line. */
  message: string;
  /** The whole message, trailers included, where the host returns it ({@link ScmProvider.fetchChanges} does). */
  fullMessage?: string;
}

export interface ScmCommitDetail {
  sha: string;
  shortSha: string;
  message: string;
  author: string;
  date: string;
}

/** The name and email a commit records for its author. */
export interface ScmCommitAuthor {
  name: string;
  email: string;
}

export interface ScmChanges {
  commits: ScmCommit[];
  files: ChangedFile[];
  /** true when the host sent no patches: the raw diff exceeded the size cap or could not be read */
  patchesOmitted?: boolean;
  /** true when the host listed only the range's newest commits */
  commitsTruncated?: boolean;
  /** true when the changed-file list was capped at {@link MAX_SCM_FILES_TOTAL} */
  filesTruncated?: boolean;
  /** total changed files the provider reported, when it exposes a count past the cap */
  totalChangedFiles?: number;
}

/** Full content of a file at a specific ref (used to ground diagnosis patches). */
export interface ScmFileContent {
  path: string;
  content: string;
  /** true when the content was truncated to MAX_FILE_BYTES */
  truncated: boolean;
}

export const MAX_SCM_FILES = 30;
/**
 * Cap on the full changed-file list a diff returns, paged up to here so a large
 * pull request's later files are not silently dropped. When a diff has more, the
 * result is capped at this many and flagged `filesTruncated` with `totalChangedFiles`
 * where the provider exposes a count, so the comment can say "and N more".
 */
export const MAX_SCM_FILES_TOTAL = 300;
/** The most items GitHub, GitLab and Bitbucket list in one page. */
export const HOST_MAX_PAGE_SIZE = 100;
/** The most branches a provider lists. */
export const MAX_SCM_BRANCHES = 1000;
export const MAX_PATCH_PER_FILE = 100_000;
export const MAX_RAW_DIFF_BYTES = 200_000;
/** Cap on a single file's content fetched via fetchFileAtRef. */
export const MAX_FILE_BYTES = 200_000;
export const FETCH_TIMEOUT_MS = 10_000;

/**
 * A host's list read page by page, up to `limit` items. `fetchPage` asks for one page, numbered from 1. `complete` is
 * false when a later page failed: the items before it are the answer, which is then not one to cache. Null when the
 * host refuses the first page; throws when it cannot be reached for it.
 */
export async function readPages<T>(
  limit: number,
  fetchPage: (page: number, perPage: number) => Promise<Response>,
): Promise<{ items: T[]; complete: boolean } | null> {
  const perPage = Math.min(limit, HOST_MAX_PAGE_SIZE);
  const items: T[] = [];
  for (let page = 1; items.length < limit; page++) {
    const res = await fetchPage(page, perPage).catch((e) => {
      if (page === 1) throw e;
      return null;
    });
    if (!res?.ok) return page === 1 ? null : { items, complete: false };
    const listed = (await res.json()) as T[];
    items.push(...listed);
    if (listed.length < perPage) break;
  }
  return { items: items.slice(0, limit), complete: true };
}

/**
 * A blob response's text, or null when it is longer than {@link MAX_FILE_BYTES}
 * characters: a blob is served whole or not at all. A body whose declared size
 * is past four bytes a character is not read.
 */
export async function readBlobText(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_FILE_BYTES * 4) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const text = await res.text();
  return text.length > MAX_FILE_BYTES ? null : text;
}

export function truncatePatch(patch: string): string {
  if (patch.length <= MAX_PATCH_PER_FILE) return patch;
  return `${patch.slice(0, MAX_PATCH_PER_FILE)}\n${PATCH_TRUNCATED_NOTE}`;
}

/** An open pull request / merge request the run's branch belongs to. */
export interface ScmPullRequest {
  /** Number on GitHub / Bitbucket, `iid` on GitLab. */
  number: number;
  url: string;
  /** The branch it merges into, when the host said. */
  baseBranch?: string | null;
}

/** Normalized lifecycle state of an issue or pull/merge request. */
export type ScmEntityState = 'open' | 'closed' | 'merged' | 'draft' | null;

/**
 * An issue or pull/merge request reduced to what an unfurl card needs. Each
 * provider maps its own host's state vocabulary onto {@link ScmEntityState}.
 */
export interface ScmEntityRef {
  title: string | null;
  state: ScmEntityState;
  /** Display name or login of the author, or null when the host omits it. */
  author: string | null;
  /** Canonical web URL of the entity, or null when the host omits it. */
  url: string | null;
  /** ISO-8601 timestamp of the last update, or null. */
  updatedAt: string | null;
}

/** The comment Piwi posted on a pull request. */
export interface ScmPostedComment {
  /** The host's id of the comment, or null when it returned none. */
  id: string | null;
}

/** How a comment post finds the comment it edits. */
export interface ScmCommentTarget {
  /** A marker whose comment the post takes over when none carries its own: the new body then replaces it. */
  adopt?: string;
  /** The host's ids of the comments Piwi recorded as its own on the pull request. */
  recorded?: readonly string[];
}

/** A pull-request comment, as the search for Piwi's own reads it. */
export interface ScmListedComment {
  id: number;
  body: string;
  /** The account that wrote it, in the form {@link ScmProvider.fetchOwnAccount} names one; null when the host did not say. */
  author: string | null;
}

/** A pull request's comments, as far as the host gave them. */
export interface ScmCommentList {
  comments: ScmListedComment[];
  /** False when some were not read: a page failed, or the thread runs past the pages read. */
  complete: boolean;
}

/** A commit status (GitHub "status", GitLab "commit status", Bitbucket "build status"). */
export interface ScmCommitStatus {
  state: 'success' | 'failure' | 'error' | 'pending';
  description: string;
  targetUrl: string;
  context: string;
  /** The branch the run reported; Bitbucket shows a status on a pull request only with its source branch. */
  ref?: string | null;
}

/** One file to create/update in a commit. */
export interface ScmFileEdit {
  path: string;
  content: string;
}

/** Inputs for opening a pull/merge request. */
export interface CreatePullRequestInput {
  title: string;
  body: string;
  /** Source branch (already pushed). */
  head: string;
  /** Target branch. */
  base: string;
  /** Open as a draft where the host supports it (Bitbucket has no drafts). */
  draft: boolean;
}

/** One write to the host, as the credential's log records it: its feature and what it was about. */
export interface ScmWrite {
  feature: ScmWriteFeature;
  subject: { type: 'pull-request' | 'commit' | 'branch' | 'ci-action'; id: string } | undefined;
}

/**
 * Runs one write of a provider that carries a credential, with the
 * credential's check and log row around it (`openScmProvider`). `failure`
 * reads a failure from what the write returned.
 */
export type ScmWriteGate = <T>(
  write: ScmWrite,
  run: () => Promise<T>,
  failure: (value: T) => string | null,
) => Promise<T>;

export abstract class ScmProvider {
  /** The Git host, or null for a repository on a host Piwi has no client for (a local clone's only). */
  abstract readonly provider: ScmProviderName | null;
  /** Canonical web URL of the repository (no trailing slash), for building links. */
  abstract readonly webUrl: string;
  protected readonly token: string | null;
  /**
   * Namespaces module-level cache keys by the token in use so a token-less
   * (public, rate-limited) fetch can never serve its result to an authenticated
   * caller, or vice-versa.
   */
  protected readonly keyPrefix: string;

  private writeGate: ScmWriteGate | null = null;
  private accountGate: (<T>(read: () => Promise<T>) => Promise<T | null>) | null = null;

  constructor(token: string | null) {
    this.token = token;
    this.keyPrefix = token ? fnv1a32(token) : 'anon';
  }

  /** Whether the provider carries a token: a private repository reads, and writes are possible. */
  get hasToken(): boolean {
    return this.token !== null;
  }

  /** Route every write of this provider through `gate`: the check and log row of the credential its token comes from. */
  gateWrites(gate: ScmWriteGate): this {
    this.writeGate = gate;
    return this;
  }

  /**
   * Route the read of the token's own account ({@link accountUrl}) through `gate`: that URL is outside the repository's
   * API, so the credential's destination is checked for it too, and `gate` answers null when that refuses it.
   */
  gateAccount(gate: <T>(read: () => Promise<T>) => Promise<T | null>): this {
    this.accountGate = gate;
    return this;
  }

  /** Run one write, through the credential's gate when the provider has one. */
  protected write<T>(write: ScmWrite, run: () => Promise<T>, failure: (value: T) => string | null): Promise<T> {
    return this.writeGate ? this.writeGate(write, run, failure) : run();
  }

  protected makeHeaders(): Record<string, string> {
    const h: Record<string, string> = { 'User-Agent': 'piwi-dashboard' };
    if (this.token) h['Authorization'] = `Bearer ${this.token}`;
    return h;
  }

  // ── Web links ──────────────────────────────────────────────────────────────
  // Built from this provider's own `webUrl` through the shared `#shared/scm-urls`
  // module, so server code that holds a provider never hand-writes a URL.

  /** URL for viewing one commit. */
  commitUrl(sha: string): string | null {
    return commitUrl(this.webUrl, sha);
  }

  /** URL comparing two commits. */
  compareUrl(fromSha: string, toSha: string): string | null {
    return compareUrl(this.webUrl, fromSha, toSha);
  }

  /** URL for a file at a ref, optionally anchored to a line. */
  fileUrl(ref: string, path: string, line?: number | null): string | null {
    return fileUrl(this.webUrl, ref, path, line);
  }

  /** The repository's branches, at most `limit` ({@link MAX_SCM_BRANCHES} by default). */
  abstract listBranches(limit?: number): Promise<string[]>;
  abstract listCommits(limit?: number, branch?: string): Promise<ScmCommitDetail[]>;
  /**
   * The commits in `fromSha..toSha`, oldest first, each with its full message,
   * and the files changed between the two.
   */
  abstract fetchChanges(fromSha: string, toSha: string): Promise<ScmChanges | null>;
  /**
   * The files one commit changed against its first parent, at most
   * {@link MAX_SCM_FILES_TOTAL} (flagged `filesTruncated` past it), and the
   * commit itself as the only entry of `commits` when the host gives its
   * message. Null for an invalid ref or a commit the host cannot diff; a host
   * that answers with an error message may throw it instead.
   */
  abstract fetchCommitDiff(sha: string): Promise<ScmChanges | null>;
  /**
   * The author (name + email) a commit records, or null when the commit cannot
   * be read or the host does not expose an email. Best-effort like the other
   * read lookups — a token-less or failing fetch returns null — and content is
   * immutable per SHA, so implementations cache aggressively.
   */
  abstract getCommitAuthor(sha: string): Promise<ScmCommitAuthor | null>;
  abstract probeError(branch?: string): Promise<string | null>;
  /**
   * Full content of a single file at a ref (commit SHA / branch). Returns null
   * when the file does not exist at that ref or the fetch fails. Content is
   * immutable per SHA, so implementations may cache aggressively.
   */
  abstract fetchFileAtRef(path: string, ref: string): Promise<ScmFileContent | null>;

  /**
   * The content of a git blob, read by its id, when it is at most
   * {@link MAX_FILE_BYTES} characters. Null when the host cannot read a blob by
   * id (this default), the blob is larger, or the fetch fails. A blob never
   * changes, so a caller may keep the answer under its id.
   */
  async fetchBlob(_blob: string): Promise<string | null> {
    return null;
  }

  /**
   * Recursive list of repo-relative file paths at a ref. Used to normalize
   * reporter paths to repo-relative and to validate patch paths. Returns null
   * on failure; may be capped by the provider.
   */
  abstract fetchTree(ref: string): Promise<string[] | null>;

  /**
   * An issue reduced to {@link ScmEntityRef}, or null when the host has no such
   * issue, the repository disabled issues, or the fetch fails. Best-effort like
   * the other reads: a token-less fetch still works against a public repo.
   */
  abstract fetchIssue(number: number): Promise<ScmEntityRef | null>;

  /**
   * A pull/merge request reduced to {@link ScmEntityRef}, or null when it does
   * not exist or the fetch fails. Best-effort, like {@link fetchIssue}.
   */
  abstract fetchPullRequest(number: number): Promise<ScmEntityRef | null>;

  // ── Pull-request feedback (optional capability) ────────────────────────────
  //
  // A provider that cannot post feedback inherits these no-ops rather than
  // declaring the methods and throwing, so `postRunPrFeedback` treats "this
  // host doesn't support it" and "nothing to post" the same way. Every
  // implementation swallows its own errors and reports failure by return value:
  // feedback is best-effort decoration on a run that has already been stored,
  // and must never surface as an ingest error.

  /** The open pull request whose source branch is `branch`, if there is one. */
  async findPullRequestForBranch(_branch: string): Promise<ScmPullRequest | null> {
    return null;
  }

  /**
   * Create the run-summary comment on a pull request, or edit the existing one.
   * `marker` identifies Piwi's own comment; implementations must only ever edit
   * the comment {@link ownComment} picks. Returns true when something was posted.
   */
  async upsertPullRequestComment(_prNumber: number, _marker: string, _body: string): Promise<boolean> {
    return false;
  }

  /**
   * {@link upsertPullRequestComment} that also returns the host's id of the
   * comment, for the run's PR feedback record. Null when nothing was posted
   * (the credential refused it included); `id` is null when the host did not say.
   */
  async postPullRequestComment(
    prNumber: number,
    marker: string,
    body: string,
    target: ScmCommentTarget = {},
  ): Promise<ScmPostedComment | null> {
    try {
      return await this.write(
        { feature: 'scm-comment', subject: { type: 'pull-request', id: String(prNumber) } },
        () => this.doPostPullRequestComment(prNumber, marker, body, target),
        (posted) => (posted ? null : 'The host did not accept the comment.'),
      );
    } catch {
      return null;
    }
  }

  /** The host's side of {@link postPullRequestComment}. */
  protected async doPostPullRequestComment(
    prNumber: number,
    marker: string,
    body: string,
    _target: ScmCommentTarget,
  ): Promise<ScmPostedComment | null> {
    return (await this.upsertPullRequestComment(prNumber, marker, body)) ? { id: null } : null;
  }

  /** The URL that names the account a token belongs to, or null when the host is not asked. */
  get accountUrl(): string | null {
    return null;
  }

  /**
   * The account the token posts as, as a comment's `author` names it, or null when the host does not say. Throws when
   * the host does not answer ({@link accountAnswer}).
   */
  protected async fetchOwnAccount(): Promise<string | null> {
    return null;
  }

  /**
   * The body of the host's answer about the token's account, or null when it refuses to name one. Throws on an answer
   * that says nothing of the token (a rate limit, a server error).
   */
  protected async accountAnswer<T>(headers: Record<string, string>): Promise<T | null> {
    const res = await fetch(this.accountUrl!, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status === 429 || res.status >= 500) throw new Error(`the account read failed (${res.status})`);
    return res.ok ? ((await res.json()) as T) : null;
  }

  /**
   * The id of the comment a post edits: among those that carry `marker`, else among those that carry `adopt`, one
   * recorded as Piwi's, else the first the token's own account wrote; null when there is none. Anybody can write a
   * marker in a comment, so one by another account, or by an author the host does not name, is never edited. Throws
   * when posting another could duplicate Piwi's: the account could not be read, or none was found in a list that is
   * not complete, where a comment that carries `adopt` is not taken over either.
   */
  protected async ownComment(
    { comments, complete }: ScmCommentList,
    marker: string,
    { adopt, recorded = [] }: ScmCommentTarget,
  ): Promise<number | null> {
    let account: Promise<string | null> | null = null;
    const own = () => {
      const read = () => this.fetchOwnAccount();
      account ??= this.accountGate ? this.accountGate(read) : read();
      return account;
    };
    for (const wanted of adopt && complete ? [marker, adopt] : [marker]) {
      const carrying = comments.filter((c) => c.body.includes(wanted));
      const known = carrying.find((c) => recorded.includes(String(c.id)));
      if (known) return known.id;
      if (!carrying.some((c) => c.author !== null)) continue;
      const self = await own();
      const mine = self === null ? undefined : carrying.find((c) => c.author === self);
      if (mine) return mine.id;
    }
    if (!complete) throw new Error("the pull request's comments could not all be read");
    return null;
  }

  /** Attach a status to a commit. Returns true when it was accepted, false otherwise (the credential refused it included). */
  async postCommitStatus(sha: string, status: ScmCommitStatus): Promise<boolean> {
    try {
      return await this.write(
        { feature: 'scm-status', subject: { type: 'commit', id: sha } },
        () => this.doPostCommitStatus(sha, status),
        (ok) => (ok ? null : 'The host did not accept the status.'),
      );
    } catch {
      return false;
    }
  }

  /** The host's side of {@link postCommitStatus}. */
  protected async doPostCommitStatus(_sha: string, _status: ScmCommitStatus): Promise<boolean> {
    return false;
  }

  /**
   * The repository's default branch as the host reports it (`default_branch` on
   * GitHub/GitLab, `mainbranch.name` on Bitbucket), or `null` when it cannot be
   * read. Best-effort, like the other read capabilities: a token-less or failing
   * fetch returns null so the caller falls back to its next default-branch
   * source rather than surfacing an error.
   */
  async getDefaultBranch(): Promise<string | null> {
    return null;
  }

  // ── Write capability (auto-heal) ───────────────────────────────────────────
  //
  // Unlike the read/feedback methods above — which swallow errors and report
  // failure by return value — the write methods THROW on failure with the
  // provider's own message. Auto-heal records that message on a durable action
  // row and retries; a swallowed error would erase exactly what the operator
  // needs to see, and a half-completed branch/commit/PR sequence must never look
  // like a success. A provider with no write support inherits these throws.

  /** The head commit SHA of a branch, or null when the branch does not exist. */
  async getBranchHead(_branch: string): Promise<string | null> {
    throw new Error(`${this.provider ?? "This repository's host"} does not support reading a branch head`);
  }

  /** Create a branch at `fromSha`. Throws on failure. */
  async createBranch(name: string, fromSha: string): Promise<void> {
    return this.write(
      { feature: 'scm-pull-request', subject: { type: 'branch', id: name } },
      () => this.doCreateBranch(name, fromSha),
      () => null,
    );
  }

  /** The host's side of {@link createBranch}. */
  protected async doCreateBranch(_name: string, _fromSha: string): Promise<void> {
    throw new Error(`${this.provider ?? "This repository's host"} does not support creating branches`);
  }

  /** Commit `files` onto `branch` as one commit; returns the new commit SHA. Throws on failure. */
  async commitFiles(branch: string, message: string, files: ScmFileEdit[]): Promise<string> {
    return this.write(
      { feature: 'scm-pull-request', subject: { type: 'branch', id: branch } },
      () => this.doCommitFiles(branch, message, files),
      () => null,
    );
  }

  /** The host's side of {@link commitFiles}. */
  protected async doCommitFiles(_branch: string, _message: string, _files: ScmFileEdit[]): Promise<string> {
    throw new Error(`${this.provider ?? "This repository's host"} does not support committing files`);
  }

  /** Open a pull/merge request; returns its number + URL. Throws on failure. */
  async createPullRequest(input: CreatePullRequestInput): Promise<ScmPullRequest> {
    return this.write(
      { feature: 'scm-pull-request', subject: { type: 'branch', id: input.head } },
      () => this.doCreatePullRequest(input),
      () => null,
    );
  }

  /** The host's side of {@link createPullRequest}. */
  protected async doCreatePullRequest(_input: CreatePullRequestInput): Promise<ScmPullRequest> {
    throw new Error(`${this.provider ?? "This repository's host"} does not support opening pull requests`);
  }

  // ── CI re-run (workflow / pipeline dispatch) ───────────────────────────────
  //
  // Like the auto-heal write methods, this THROWS on failure with the provider's
  // own message so the route can surface exactly what went wrong; the caller
  // has already checked the feature is enabled and a target is configured.

  /**
   * Dispatch a CI re-run of the given Playwright arguments, using this
   * provider's `target`, on `request.ref` when given (else the target's own
   * ref), with the action's `request.inputs`. Returns the runs/pipeline URL to watch and the
   * provider's id for the pipeline it created, when it answers with one.
   * Throws when the provider is unsupported, has no configured target, the
   * credential refuses it, or the dispatch request fails.
   */
  async dispatchRerun(
    target: CiActionTarget,
    playwrightArgs: string,
    request: RerunDispatchRequest = {},
  ): Promise<RerunDispatchResult> {
    return this.write(
      {
        feature: 'ci-dispatch',
        subject: request.actionId ? { type: 'ci-action', id: request.actionId } : undefined,
      },
      () => this.doDispatchRerun(target, playwrightArgs, request),
      () => null,
    );
  }

  /** The host's side of {@link dispatchRerun}. */
  protected async doDispatchRerun(
    _target: CiActionTarget,
    _playwrightArgs: string,
    _request: RerunDispatchRequest,
  ): Promise<RerunDispatchResult> {
    throw new Error(`${this.provider ?? "This repository's host"} does not support CI re-run`);
  }

  /**
   * The repository's CODEOWNERS, compiled and ready to match, or `null` when
   * the repository has none.
   *
   * Implemented once here rather than per provider: every host serves the file
   * through `fetchFileAtRef`, which already caches, so this inherits caching
   * and needs no provider-specific request.
   */
  async fetchCodeowners(ref: string): Promise<CompiledCodeowners | null> {
    for (const path of CODEOWNERS_PATHS) {
      const file = await this.fetchFileAtRef(path, ref);
      if (file?.content?.trim()) return compileCodeowners(parseCodeowners(file.content));
    }
    return null;
  }
}
