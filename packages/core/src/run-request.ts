/**
 * A run request: a page of a team instance asks for a Playwright run of tests the instance resolved, on one of the
 * person's own machines. The instance stores it, one of the person's targets (the desktop app, Piwi Runner) claims it
 * once, shows it, and runs it only after the person clicks **Run** there. A test request (kind `test`) goes the same
 * way to one target and runs nothing: the person answers it in the app, and the dashboard sees the answer.
 *
 * A request names tests by spec path relative to the Playwright config, title, line and Playwright project, and
 * options from a closed list. It never carries an absolute path, a command line, an environment variable, a URL or
 * code: the target checks that each test's spec is an existing regular file of its own folder and builds the command
 * itself, with {@link specFileArgument}. The instance, the targets and the dashboard read it through the one parser
 * here, which refuses an unknown field and a value out of bounds.
 */

/**
 * What a request asks a target to do: `run`, run its tests; `test`, show the person that the instance reaches the app
 * and hear their answer, running nothing. A target refuses a kind it does not know, with a message to update.
 */
export const RUN_REQUEST_KINDS = ['run', 'test'] as const;
export type RunRequestKind = (typeof RUN_REQUEST_KINDS)[number];

/**
 * What a target does beyond running a request, as it says with each claim, and on its stream and list calls (the
 * `features` query, comma-separated): `run-variables`, it applies the project's run variables
 * (`@piwitests/core/run-variables`), checked again, to the run and shows them in its confirmation; `environments`, it
 * applies the environment a request names (`@piwitests/core/environments`): its run variables over the project's,
 * `PIWI_ENVIRONMENT`, a protected environment's required tags and confirmation; `test-requests`, it shows a test
 * request and answers it without running anything, and only a target that says so is offered one. A claim without
 * the feature a request needs answers 409, and the request waits for an app that has it, with words that say to update.
 */
export const RUN_TARGET_FEATURES = ['run-variables', 'environments', 'test-requests'] as const;
export type RunTargetFeature = (typeof RUN_TARGET_FEATURES)[number];

/** The bounds of a request, fixed here rather than in a setting. */
export const RUN_REQUEST_LIMITS = {
  tests: { min: 1, max: 200 },
  repeatEach: { min: 1, max: 10 },
  workers: { min: 1, max: 4 },
  /** How long a request waits for a target to claim it, in milliseconds. */
  lifetimeMs: 2 * 60 * 1000,
  /**
   * How often a target that holds a request calls the instance at least, in milliseconds: it hears its stops from the
   * list of requests. Past this silence the instance ends the request as an error.
   */
  silentTargetMs: 5 * 60 * 1000,
  /** How long a stop waits for the target to end a run, in milliseconds, before a second stop ends the request. */
  stopGraceMs: 60 * 1000,
} as const;

/**
 * The states of a request and its run, one model for every surface:
 *
 * - `waiting`: stored, not claimed by a target yet;
 * - `claimed`: shown in the target, not answered yet;
 * - `declined`: the person answered **Not now**;
 * - `expired`: no target claimed it in time;
 * - `refused`: a check failed in the target, before the confirmation;
 * - `starting`, `running`, `stopping`: the run, once the person clicked **Run**;
 * - `ended`: the run is over, with a {@link RunRequestOutcome}.
 */
export const RUN_REQUEST_STATES = [
  'waiting',
  'claimed',
  'declined',
  'expired',
  'refused',
  'starting',
  'running',
  'stopping',
  'ended',
] as const;
export type RunRequestState = (typeof RUN_REQUEST_STATES)[number];

/** The states a request never leaves. */
export const FINAL_RUN_REQUEST_STATES: ReadonlySet<RunRequestState> = new Set([
  'declined',
  'expired',
  'refused',
  'ended',
]);

/** How an `ended` run ended. */
export const RUN_REQUEST_OUTCOMES = ['passed', 'failed', 'stopped', 'error'] as const;
export type RunRequestOutcome = (typeof RUN_REQUEST_OUTCOMES)[number];

/** A request id: 32 lowercase hex digits. It is also the run's ref, so it stays within `parseRunOriginRef`'s rule. */
export const RUN_REQUEST_ID = /^[0-9a-f]{32}$/;

/**
 * The prefix of a request token: the credential **Run** gives the target for the one run it starts, presented to
 * `/api/test-runs/setup` or `/api/test-runs/start` as a bearer token, never as an API key.
 */
export const REQUEST_TOKEN_PREFIX = 'pdq_';

/** A request token: the prefix and 64 lowercase hex digits. */
export const REQUEST_TOKEN = /^pdq_[0-9a-f]{64}$/;

/**
 * What a target sets on the Playwright process of a requested run, so the reporter uploads it to the instance that
 * asked, with the request token, over any server its config, environment, `.env` or the desktop app names:
 *  - `tokenFile` is the path of a file this user alone can read, holding the request token;
 *  - `instance` is the origin of the instance that asked.
 */
export const REQUEST_RUN_ENV = {
  tokenFile: 'PIWI_REQUEST_TOKEN_FILE',
  instance: 'PIWI_REQUEST_INSTANCE',
} as const;

/** One test, as the instance resolved it. */
export interface RunRequestTest {
  /** Spec path relative to the Playwright config, POSIX separators; a `\` reads as a separator too. */
  filePath: string;
  title: string;
  line: number | null;
  projectName: string | null;
}

/** The options of a request, from a closed list. */
export interface RunRequestOptions {
  headed: boolean;
  trace?: 'on' | 'retain-on-failure';
  repeatEach?: number;
  workers?: number;
  /** One Playwright project for every test, among those the instance recorded for them. */
  project?: string;
}

/** What the request came from: for the target's branch check, and for an issue filed from the run. */
export interface RunRequestSource {
  runId?: number;
  executionId?: number;
  branch?: string;
  commit?: string;
}

/** A request to run tests, as a target receives it. */
export interface RunTestsRequest {
  id: string;
  kind: 'run';
  projectId: number;
  tests: RunRequestTest[];
  options: RunRequestOptions;
  source: RunRequestSource;
}

/**
 * A test request, as a target receives it: about the connection, not a project, so it names none (`projectId` is
 * null), and it carries no test, only the default options and an empty source. `sentBy` names the person who sent it,
 * as the instance shows them.
 */
export interface ConnectionTestRequest {
  id: string;
  kind: 'test';
  projectId: null;
  tests: [];
  options: RunRequestOptions;
  source: RunRequestSource;
  sentBy: string;
}

/** A request as a target receives it. */
export type RunRequest = RunTestsRequest | ConnectionTestRequest;

/**
 * A request as an instance offers it to a target, on its stream and in its list: with the time it stops waiting for
 * a claim (ISO 8601), after which the target stops asking about it. Set by the instance, never parsed from a dispatch.
 */
export type RunRequestOffer = RunRequest & { expiresAt: string };

export type RunRequestParse<T> = { ok: true; value: T } | { ok: false; problems: string[] };

const MAX_PATH_CHARS = 500;
const MAX_TITLE_CHARS = 500;
const MAX_SENT_BY_CHARS = 200;
const MAX_BRANCH_CHARS = 255;
/**
 * A Playwright project name: letters, digits, spaces and `_ . : @ / + ( ) -`, with no leading `-`, space or
 * parenthesis, so it never reads as an option, and no `*`, which `--project` reads as a wildcard.
 */
const PLAYWRIGHT_PROJECT = /^[\p{L}\p{N}_.:@/+][\p{L}\p{N}\p{M}_ .:@/+()-]{0,99}$/u;
/**
 * The characters refused in every text a request carries: C0 and C1 controls, NUL, format characters (bidi overrides
 * and isolates, zero-width characters), U+2028 and U+2029, and every default-ignorable code point (variation
 * selectors, the Hangul fillers, the combining grapheme joiner).
 */
export const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/**
 * The characters refused in a test request's `sentBy`: controls, U+2028 and U+2029, and the bidi marks, overrides
 * and isolates, which could reorder the words around the name. Joiners and variation selectors stay: names and emoji
 * use them.
 */
const SENDER_REFUSED = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** A character that shows: neither a mark, a space, a format character, a default-ignorable one nor a blank braille cell. */
const SHOWN_CHARACTER = /[^\p{M}\p{Z}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** `Intl.Segmenter`, where the runtime has it: core's library target predates its types. */
const Segmenter = (
  Intl as unknown as {
    Segmenter?: new (
      locale: undefined,
      options: { granularity: 'grapheme' },
    ) => { segment(text: string): Iterable<{ segment: string }> };
  }
).Segmenter;

/** The characters a person sees as one (a flag, an emoji with its joiners, a letter with its marks), in order. */
function shownCharacters(text: string): Iterable<string> {
  if (!Segmenter) return text;
  return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment);
}

/**
 * A person's name as a test request's `sentBy` carries it, or '' when no character of it shows: the characters
 * `SENDER_REFUSED` names taken out, trimmed, and cut to `MAX_SENT_BY_CHARS` without splitting a character a person
 * sees as one.
 */
export function readableSentBy(name: string): string {
  let kept = '';
  for (const character of shownCharacters(name.replace(SENDER_REFUSED, '').trim())) {
    if (kept.length + character.length > MAX_SENT_BY_CHARS) break;
    kept += character;
  }
  kept = kept.trim();
  return SHOWN_CHARACTER.test(kept) ? kept : '';
}

/** What a shell or a glob expands, and `:`, which Playwright reads as the start of a line number. */
const SPEC_PATH_SPECIAL = /[*?|&%^"<>$`:!]/;
/** What git refuses in a ref name, besides control characters: `..`, `~ ^ : ? * [ \`, a space and `@{`. */
const BRANCH_SPECIAL = /\.\.|[~^:?*[\\ ]|@\{/;
/** A commit SHA: SHA-1 or SHA-256, abbreviated to 7 digits at least. */
const COMMIT = /^[0-9a-f]{7,64}$/i;
const MAX_ID = 2_147_483_647;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a spec path names a file inside the folder of the Playwright config, `/` and `\` both read as separators:
 * no leading `-`, `/` or `\`, no drive
 * letter, no empty, `.` or `..` segment, no segment with a space at either end, and none of the characters a shell,
 * a glob or Playwright's `file:line` reads (`* ? | & % ^ " < > $ : !` and a backtick) or a hidden character.
 */
export function isRelativeSpecPath(path: string): boolean {
  if (path.length === 0 || /^[-/\\]/.test(path) || SPEC_PATH_SPECIAL.test(path) || HIDDEN_CHARACTER.test(path)) {
    return false;
  }
  return path
    .split(/[\\/]/)
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..' && segment.trim() === segment);
}

/**
 * Whether a value is a branch name a request may carry: git's rules for a ref name (no `..`, `~ ^ : ? * [ \`, space,
 * `@{` or hidden character; no segment that starts with `.` or ends with `.lock`; no leading `-` or `/`, no
 * trailing `/` or `.`, no `//`), and at most 255 characters. Like git, it keeps `$ ( ) ; & ' "` and a backtick: a
 * branch is shown and compared, and never reaches a command line or a shell, as {@link specFileArgument}'s argv.
 */
export function isRunRequestBranch(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_BRANCH_CHARS || value === '@') return false;
  if (value.startsWith('-') || value.endsWith('.') || BRANCH_SPECIAL.test(value) || HIDDEN_CHARACTER.test(value)) {
    return false;
  }
  return value.split('/').every((segment) => segment !== '' && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

/** Whether a value is a commit SHA a request may carry: 7 to 64 hex digits. */
export function isRunRequestCommit(value: unknown): value is string {
  return typeof value === 'string' && COMMIT.test(value);
}

/** Whether a value is a test title a request may carry: at most 500 characters, with no hidden character. */
function isRunRequestTitle(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TITLE_CHARS && !HIDDEN_CHARACTER.test(value);
}

/**
 * The Playwright CLI argument that selects one test: its spec file, escaped and anchored as `/^…$/`, then `:line`.
 * Playwright reads a file argument as a regular expression tested against each spec's absolute path, so an escaped,
 * anchored path matches that file alone, never another whose path contains it.
 *
 * `absolutePath` is the spec's path as Playwright loads it: the config's folder, as Playwright resolves it (links
 * resolved the same way, or nothing matches), joined with the test's `filePath`, which the target checked names an
 * existing regular file, with `\` read as a separator as the parser reads it. Every `\` is written as `/`, which
 * Playwright tests on Windows from 1.63. Up to 1.62 it tests the native path and the file's `file:` URL instead, so on
 * Windows the target passes `fileUrl`, the spec's URL as Node's `pathToFileURL` writes it, which the pattern takes as
 * an alternative. A target passes this, the project as one `--project=<name>` element, and every other argument as
 * elements of the argv it spawns, never through a shell.
 *
 * A line selects every test that starts on it, and the tests of a `describe` that starts on it (tests made in a loop
 * share one line), so the target shows what `playwright test --list` finds with these arguments before **Run**.
 */
export function specFileArgument(absolutePath: string, line: number, fileUrl?: string): string {
  if (!Number.isInteger(line) || line < 1) throw new RangeError(`A line number is a whole number from 1: ${line}`);
  return `${specFilePattern(absolutePath, fileUrl)}:${line}`;
}

/**
 * The Playwright CLI argument that selects every test of one spec file: {@link specFileArgument} without a line, for
 * a target that selects the tests by title (a `--grep` beside it) because its folder is not on the request's commit.
 */
export function specFilePattern(absolutePath: string, fileUrl?: string): string {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const escaped = escape(absolutePath.replaceAll('\\', '/'));
  return fileUrl ? `/^(?:${escaped}|${escape(fileUrl)})$/` : `/^${escaped}$/`;
}

/** Whether a value is a Playwright project name a request may carry. */
export function isRunRequestProjectName(value: unknown): value is string {
  return typeof value === 'string' && PLAYWRIGHT_PROJECT.test(value) && !HIDDEN_CHARACTER.test(value);
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_ID;
}

function inRange(value: unknown, range: { min: number; max: number }): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max;
}

function unknownFields(value: Record<string, unknown>, known: readonly string[], at: string, problems: string[]) {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) problems.push(`${at}${key} is not a field of a run request.`);
  }
}

const OPTION_FIELDS = ['headed', 'trace', 'repeatEach', 'workers', 'project'] as const;

function readOptions(value: unknown, at: string, problems: string[]): RunRequestOptions {
  const options: RunRequestOptions = { headed: true };
  if (value === undefined) return options;
  if (!isRecord(value)) {
    problems.push(`${at} must be an object.`);
    return options;
  }
  unknownFields(value, OPTION_FIELDS, `${at}.`, problems);
  const { headed, trace, repeatEach, workers, project } = value;
  if (headed !== undefined) {
    if (typeof headed === 'boolean') options.headed = headed;
    else problems.push(`${at}.headed must be true or false.`);
  }
  if (trace !== undefined) {
    if (trace === 'on' || trace === 'retain-on-failure') options.trace = trace;
    else problems.push(`${at}.trace must be 'on' or 'retain-on-failure'.`);
  }
  if (repeatEach !== undefined) {
    const { min, max } = RUN_REQUEST_LIMITS.repeatEach;
    if (inRange(repeatEach, RUN_REQUEST_LIMITS.repeatEach)) options.repeatEach = repeatEach;
    else problems.push(`${at}.repeatEach must be a whole number from ${min} to ${max}.`);
  }
  if (workers !== undefined) {
    const { min, max } = RUN_REQUEST_LIMITS.workers;
    if (inRange(workers, RUN_REQUEST_LIMITS.workers)) options.workers = workers;
    else problems.push(`${at}.workers must be a whole number from ${min} to ${max}.`);
  }
  if (project !== undefined) {
    if (isRunRequestProjectName(project)) options.project = project;
    else problems.push(`${at}.project is not a Playwright project name.`);
  }
  return options;
}

/**
 * The options of a request, read from untrusted input: an unknown field or a value out of bounds is a problem, and
 * `headed` defaults to true.
 */
export function parseRunRequestOptions(value: unknown): RunRequestParse<RunRequestOptions> {
  const problems: string[] = [];
  const options = readOptions(value, 'options', problems);
  return problems.length ? { ok: false, problems } : { ok: true, value: options };
}

const TEST_FIELDS = ['filePath', 'title', 'line', 'projectName'] as const;

function readTest(value: unknown, at: string, problems: string[]): RunRequestTest | null {
  if (!isRecord(value)) {
    problems.push(`${at} must be an object.`);
    return null;
  }
  const before = problems.length;
  unknownFields(value, TEST_FIELDS, `${at}.`, problems);
  const { filePath, title, line, projectName } = value;
  if (typeof filePath !== 'string' || filePath.length > MAX_PATH_CHARS || !isRelativeSpecPath(filePath)) {
    problems.push(`${at}.filePath must be a spec path relative to the Playwright config.`);
  }
  if (!isRunRequestTitle(title)) {
    problems.push(`${at}.title must be at most ${MAX_TITLE_CHARS} characters, with no control or invisible character.`);
  }
  if (line !== null && line !== undefined && !isId(line)) problems.push(`${at}.line must be a line number or null.`);
  if (projectName !== null && projectName !== undefined && !isRunRequestProjectName(projectName)) {
    problems.push(`${at}.projectName is not a Playwright project name.`);
  }
  if (problems.length > before) return null;
  return {
    filePath: filePath as string,
    title: title as string,
    line: (line as number | null | undefined) ?? null,
    projectName: (projectName as string | null | undefined) ?? null,
  };
}

/** One test of a request, read from untrusted input: the instance leaves out a stored test that does not pass. */
export function parseRunRequestTest(value: unknown): RunRequestParse<RunRequestTest> {
  const problems: string[] = [];
  const test = readTest(value, 'test', problems);
  return test ? { ok: true, value: test } : { ok: false, problems };
}

const SOURCE_FIELDS = ['runId', 'executionId', 'branch', 'commit'] as const;

function readSource(value: unknown, at: string, problems: string[]): RunRequestSource {
  const source: RunRequestSource = {};
  if (value === undefined) return source;
  if (!isRecord(value)) {
    problems.push(`${at} must be an object.`);
    return source;
  }
  unknownFields(value, SOURCE_FIELDS, `${at}.`, problems);
  const { runId, executionId, branch, commit } = value;
  if (runId !== undefined) {
    if (isId(runId)) source.runId = runId;
    else problems.push(`${at}.runId must be a run id.`);
  }
  if (executionId !== undefined) {
    if (isId(executionId)) source.executionId = executionId;
    else problems.push(`${at}.executionId must be an execution id.`);
  }
  if (branch !== undefined) {
    if (isRunRequestBranch(branch)) source.branch = branch;
    else problems.push(`${at}.branch must be a branch name.`);
  }
  if (commit !== undefined) {
    if (isRunRequestCommit(commit)) source.commit = commit;
    else problems.push(`${at}.commit must be a commit SHA.`);
  }
  return source;
}

const REQUEST_FIELDS = ['id', 'kind', 'projectId', 'tests', 'options', 'source'] as const;
const TEST_REQUEST_FIELDS = [...REQUEST_FIELDS, 'sentBy'] as const;

/**
 * The parts of a test request, read from untrusted input: no project (`projectId` null), no test, no option but the
 * defaults, no source, and the name of the person who sent it.
 */
function readTestRequest(value: Record<string, unknown>, problems: string[]): RunRequestOptions {
  const { projectId, tests, options, source, sentBy } = value;
  if (projectId !== null) problems.push('projectId must be null for a test request.');
  if (tests !== undefined && !(Array.isArray(tests) && tests.length === 0)) {
    problems.push('tests must be empty for a test request.');
  }
  const parsedOptions = readOptions(options, 'options', problems);
  if (Object.keys(parsedOptions).some((key) => key !== 'headed') || !parsedOptions.headed) {
    problems.push('options must keep their defaults for a test request.');
  }
  if (source !== undefined && !(isRecord(source) && Object.keys(source).length === 0)) {
    problems.push('source must be empty for a test request.');
  }
  if (typeof sentBy !== 'string' || sentBy === '' || readableSentBy(sentBy) !== sentBy) {
    problems.push(
      `sentBy must name a person in at most ${MAX_SENT_BY_CHARS} characters, trimmed, with no control or bidi character.`,
    );
  }
  return parsedOptions;
}

/**
 * A request read from untrusted input, rebuilt field by field. It refuses an unknown field, a kind this version does
 * not know, a spec path that leaves the config's folder, a value out of bounds, and fewer than 1 or more than 200
 * tests, naming each problem. A test request (kind `test`) is refused with a project, a test, an option other than
 * the defaults, a source, or without `sentBy`, which no other kind carries.
 */
export function parseRunRequest(value: unknown): RunRequestParse<RunRequest> {
  if (!isRecord(value)) return { ok: false, problems: ['A run request must be an object.'] };
  const problems: string[] = [];
  const { id, kind, projectId, tests, options, source } = value;
  unknownFields(value, kind === 'test' ? TEST_REQUEST_FIELDS : REQUEST_FIELDS, '', problems);
  if (typeof id !== 'string' || !RUN_REQUEST_ID.test(id)) problems.push('id must be 32 lowercase hex digits.');
  if (!(RUN_REQUEST_KINDS as readonly unknown[]).includes(kind)) {
    problems.push(`kind ${JSON.stringify(kind)} is not a kind this version knows: update to run it.`);
  }
  if (kind === 'test') {
    const testOptions = readTestRequest(value, problems);
    if (problems.length) return { ok: false, problems };
    return {
      ok: true,
      value: {
        id: id as string,
        kind: 'test',
        projectId: null,
        tests: [],
        options: testOptions,
        source: {},
        sentBy: value.sentBy as string,
      },
    };
  }
  if (!isId(projectId)) problems.push('projectId must be a project id.');

  const parsedTests: RunRequestTest[] = [];
  const { min, max } = RUN_REQUEST_LIMITS.tests;
  if (!Array.isArray(tests) || tests.length < min || tests.length > max) {
    problems.push(`tests must list ${min} to ${max} tests.`);
  } else {
    for (let i = 0; i < tests.length; i++) {
      const parsed = readTest(tests[i], `tests[${i}]`, problems);
      if (parsed) parsedTests.push(parsed);
    }
  }
  const parsedOptions = readOptions(options, 'options', problems);
  const parsedSource = readSource(source, 'source', problems);

  if (problems.length) return { ok: false, problems };
  return {
    ok: true,
    value: {
      id: id as string,
      kind: 'run',
      projectId: projectId as number,
      tests: parsedTests,
      options: parsedOptions,
      source: parsedSource,
    },
  };
}

/**
 * What a target is told to find a request's folder with on its machine (`GET /api/run-targets/requests/:id/folder-hints`):
 * the project's repository, and the folders the requester's own runs of the project were reported from, newest first.
 * Never part of a request, so an app that does not ask for them reads every request as before.
 */
export interface RunRequestFolderHints {
  /** The project's repository, `https://host/owner/repo`; null when the instance knows none. */
  repositoryUrl: string | null;
  /** Absolute paths on the machines that ran them. */
  folders: string[];
}

/** How many folders the hints name at most. */
export const MAX_RUN_REQUEST_HINT_FOLDERS = 5;

/**
 * An absolute path on a disk of the machine: `/` on macOS and Linux, a drive letter on Windows. Never a network path
 * (`\\server\share`, `//server/share`), which a check would make the machine connect to.
 */
const ABSOLUTE_PATH = /^(?:\/(?!\/)|[A-Za-z]:[\\/])/;
/** An http(s) URL with a host and a path, and no space. */
const REPOSITORY_URL = /^https?:\/\/[^\s/]+\/\S+$/;

/**
 * Folder hints read from untrusted input. What does not pass is left out, never refused: a URL that is not http(s), a
 * path that is not absolute on a disk of the machine, a hidden character, a value over 500 characters; folders once
 * each, at most `MAX_RUN_REQUEST_HINT_FOLDERS`.
 */
export function readRunRequestFolderHints(value: unknown): RunRequestFolderHints {
  const record = isRecord(value) ? value : {};
  const readable = (text: unknown): text is string =>
    typeof text === 'string' && text.length > 0 && text.length <= MAX_PATH_CHARS && !HIDDEN_CHARACTER.test(text);
  const url = record.repositoryUrl;
  const folders: string[] = [];
  for (const folder of Array.isArray(record.folders) ? record.folders : []) {
    if (folders.length === MAX_RUN_REQUEST_HINT_FOLDERS) break;
    if (readable(folder) && ABSOLUTE_PATH.test(folder) && !folders.includes(folder)) folders.push(folder);
  }
  return { repositoryUrl: readable(url) && REPOSITORY_URL.test(url) ? url : null, folders };
}
