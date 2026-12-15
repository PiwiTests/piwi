/**
 * A run target of one team instance (**Run on my machine**), as the desktop app's bundled server serves it on its
 * `/api/desktop/run-target` routes. It runs the request host (`./request-host`) with the key the shell keeps in the OS
 * keychain, claims each request offered, checks it against the folder linked to its project on this machine and asks
 * the person in the window. After **Run**, the shell takes the request token and the command from here (`launchOf`),
 * starts the run and reports it started and ended; a stop from the dashboard goes to the shell on its notification
 * stream. A test request is held apart: it is shown as a test, never checked against a folder, planned or run, and
 * the person's **It works** or **Not now** is all the instance hears of it.
 *
 * Nothing is stored: the key and the folders come from the shell after each start (`useKeptKey`), the requests live
 * in memory while they are asked about or run. The window never reads the key nor a request token.
 */
import * as os from 'node:os';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  ConnectionTestRequest,
  RunRequestFolderHints,
  RunRequestOffer,
  RunRequestOutcome,
  RunTestsRequest,
} from '@piwitests/core/run-request';
import { notRunning, READ_ONLY_CODE } from '@piwitests/core/refusal';
import { RUN_REQUEST_ID } from '@piwitests/core/run-request';
import type { EnvironmentForRun } from '@piwitests/core/environments';
import type { RunVariable } from '@piwitests/core/run-variables';
import {
  postDeviceFlow,
  REQUEST_TOKEN_LIFETIME_MS,
  RequestHost,
  RequestHostError,
  type RequestHostStatus,
} from './request-host';
import { setWireTool } from './http';
import { browsersNeeded } from './request-browsers';
import { planRequestedRun, requiredTagsFilterArg, type RequestPlan, type RequestRunVariables } from './request-run';
import {
  runTargetErrorSentence,
  type RunRequestPromptView,
  type RunTargetConnectionView,
  type RunTargetErrorCode,
  type RunTargetMessage,
  type TestRequestPromptView,
} from './run-target-view';

/** How long `useKeptKey` waits for the ends the shell hands it to be reported. */
const ENDED_REPORT_WITHIN_MS = 10_000;

/** How long a claimed request waits for the person's answer, as the instance counts it. */
const ANSWER_WITHIN_MS = 10 * 60 * 1000;

/** A request the app claimed: asked about, then run. */
interface HeldRequest {
  request: RunTestsRequest;
  plan: RequestPlan;
  answerBy: number;
  /** After **Run**: the request token, until the shell takes it, and whether the run started. */
  token: string | null;
  /**
   * The run variables and the environment as the instance gave them, read at the claim and again at **Run**, and by
   * the next check after a read the instance did not answer (`unreadable`).
   */
  variables: RequestRunVariables;
  /**
   * What **Run** approved: the arguments the window showed, the folder they were checked in, and the run variables
   * and the environment its command started with.
   */
  approved: { args: string[]; folder: string; variables: RunVariable[]; environment: EnvironmentForRun | null } | null;
  launched: boolean;
  /**
   * The command the person clicked **Run** on, once its checks passed and its environment was confirmed: while the
   * request's command stays this one, its checks read the folder's config for the browsers the run needs, which runs
   * the project's code.
   */
  browsersFor: string | null;
  /** Whether the requester asked to stop it. */
  stopRequested: boolean;
  /** Whether **Run** is being answered to the instance now. */
  answering: boolean;
  /** Drops the request once nobody answered it, or once its token was never taken. */
  expiry: ReturnType<typeof setTimeout> | null;
}

/** A test request the app claimed: shown until the person answers it, never run. */
interface HeldTest {
  request: ConnectionTestRequest;
  answerBy: number;
  /** Whether the answer is being sent to the instance now. */
  answering: boolean;
  /** Drops the test once nobody answered it. */
  expiry: ReturnType<typeof setTimeout> | null;
}

/** How a requested run the shell holds ended, before this server took it. */
export interface EndedRun {
  id: string;
  code: number | null;
  stopped: boolean;
}

/** What the shell hears on its notification stream: stop the run a request started, or forget a revoked key. */
export type ShellRunTargetCommand =
  | { type: 'requested-run-stop'; requestId: string }
  | { type: 'key-revoked'; instance: string };

interface DeviceFlow {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresAt: number;
}

/** Counts the connections: each start of the host with a key, and each end, makes a new one. */
let generation = 0;

const state: {
  instance: string | null;
  key: string | null;
  keyToKeep: boolean;
  status: RequestHostStatus | 'none' | 'signing-in';
  error: ConnectionError | null;
  flow: DeviceFlow | null;
  flowTimer: ReturnType<typeof setTimeout> | null;
  host: RequestHost | null;
  links: Map<number, string>;
  /** The instance the shell linked `links` for: it keeps each instance's folders apart. */
  linksFor: string | null;
  held: Map<string, HeldRequest>;
  /** The test requests the window asks about. */
  tests: Map<string, HeldTest>;
  /** The requests being claimed and checked, and the stops heard for them meanwhile. */
  claiming: Set<string>;
  stoppedWhileClaiming: Set<string>;
  /** The requests whose run the shell started for a server before this one, and still holds. */
  adopted: Set<string>;
  /** The folders the shell's local runs are going in, requested runs among them. */
  localRuns: string[];
  /** The names the instance gave for its projects, by id. */
  projectNames: Map<number, string>;
  /** Whether the key may compare a test with the instance's CI, as the instance said; null until it says. */
  compares: boolean | null;
} = {
  instance: null,
  key: null,
  keyToKeep: false,
  status: 'none',
  error: null,
  flow: null,
  flowTimer: null,
  host: null,
  links: new Map(),
  linksFor: null,
  held: new Map(),
  tests: new Map(),
  claiming: new Set(),
  stoppedWhileClaiming: new Set(),
  adopted: new Set(),
  localRuns: [],
  projectNames: new Map(),
  compares: null,
};

/** Why the last connect failed: its English sentence, and its code when the app worded it. */
interface ConnectionError {
  text: string;
  code: RunTargetErrorCode | null;
  args: Readonly<Record<string, string | number>>;
}

function errorOf(code: RunTargetErrorCode, args: Readonly<Record<string, string | number>> = {}): ConnectionError {
  return { text: runTargetErrorSentence(code, args), code, args };
}

const windowListeners = new Set<(message: RunTargetMessage) => void>();
const shellListeners = new Set<(command: ShellRunTargetCommand) => void>();

/** Hear what the window shows; the listener is told the connection at once. */
export function subscribeRunTargetWindow(listener: (message: RunTargetMessage) => void): () => void {
  windowListeners.add(listener);
  return () => windowListeners.delete(listener);
}

/** Hear what the shell must do. */
export function subscribeRunTargetShell(listener: (command: ShellRunTargetCommand) => void): () => void {
  shellListeners.add(listener);
  return () => shellListeners.delete(listener);
}

function tellWindow(message: RunTargetMessage): void {
  for (const listener of windowListeners) listener(message);
}

function tellShell(command: ShellRunTargetCommand): void {
  for (const listener of shellListeners) listener(command);
}

/** The connection, as the window shows it. */
export function runTargetConnection(): RunTargetConnectionView {
  return {
    state: state.status === 'signing-in' ? 'signing-in' : state.status,
    instance: state.instance,
    userCode: state.status === 'signing-in' ? (state.flow?.userCode ?? null) : null,
    verificationUrl: state.status === 'signing-in' ? (state.flow?.verificationUrl ?? null) : null,
    error: state.error?.text ?? null,
    errorCode: state.error?.code ?? null,
    errorArgs: state.error?.args ?? {},
    keyToKeep: state.keyToKeep,
    linkedProjectIds: [...linksHere().keys()].sort((a, b) => a - b),
    projectNames: Object.fromEntries(state.projectNames),
    compares: state.compares,
  };
}

function tellConnection(): void {
  tellWindow({ type: 'run-target', connection: runTargetConnection() });
}

const NO_LINKS: ReadonlyMap<number, string> = new Map();

/**
 * The folders the shell linked for the instance connected now: none while it linked them for another, until the shell
 * keeps the new instance's key and hands its folders. What the instance hears of them and where its requests run come
 * from here; the runs' hub keeps every folder the shell linked (`linkedFolders`).
 */
function linksHere(): ReadonlyMap<number, string> {
  return state.instance !== null && state.linksFor === state.instance ? state.links : NO_LINKS;
}

/** The requests the window still asks about, for a window that opens later. */
export function waitingRunRequests(): RunRequestPromptView[] {
  return [...state.held.values()].filter((held) => !held.token && !held.launched).map(promptOf);
}

/** The test requests the window still asks about, for a window that opens later. */
export function waitingTestRequests(): TestRequestPromptView[] {
  return [...state.tests.values()].map(testPromptOf);
}

function testPromptOf(held: HeldTest): TestRequestPromptView {
  return {
    id: held.request.id,
    instance: state.instance ?? '',
    sentBy: held.request.sentBy,
    answerBy: new Date(held.answerBy).toISOString(),
  };
}

function promptOf(held: HeldRequest): RunRequestPromptView {
  const { request, plan } = held;
  return {
    id: request.id,
    instance: state.instance ?? '',
    projectId: request.projectId,
    projectName: state.projectNames.get(request.projectId) ?? null,
    tests: request.tests,
    options: request.options,
    source: request.source,
    checks: plan.checks,
    runnable: plan.runnable,
    command: plan.display,
    environment: plan.environment && {
      key: plan.environment.key,
      name: plan.environment.name,
      protected: plan.environment.protected,
      requiredTags: plan.environment.requiredTags,
    },
    hasFolder: linksHere().has(request.projectId),
    answerBy: new Date(held.answerBy).toISOString(),
  };
}

/** How long the shell waits for the instance's folder hints. */
const HINTS_WAIT_MS = 3000;
const NO_HINTS: RunRequestFolderHints = { repositoryUrl: null, folders: [] };

/** What the shell looks for a request's folder with (`folderSearchOf`). */
export interface RequestFolderSearch {
  projectId: number;
  /** The request's spec paths, once each. */
  specs: string[];
  /** The instance's hints (`RunRequestFolderHints`), when asked for. */
  repositoryUrl: string | null;
  runFolders: string[];
}

/**
 * What the shell looks for the folder of a request the window still asks about with: its project and its spec paths,
 * and with `hints`, what the instance says helps find it, asked for at most `HINTS_WAIT_MS`. Null for a request the
 * window no longer asks about. The shell reads it from this server by the request's id, never from the window.
 */
export async function folderSearchOf(id: string, hints: boolean): Promise<RequestFolderSearch | null> {
  const held = state.held.get(id);
  const host = state.host;
  if (!unanswered(id, held) || !host) return null;
  const { request } = held;
  let found = NO_HINTS;
  if (hints) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<RunRequestFolderHints>((resolve) => {
      timer = setTimeout(() => resolve(NO_HINTS), HINTS_WAIT_MS);
    });
    try {
      found = await Promise.race([host.folderHints(id), late]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    projectId: request.projectId,
    specs: [...new Set(request.tests.map((test) => test.filePath))],
    repositoryUrl: found.repositoryUrl,
    runFolders: found.folders,
  };
}

/** An instance URL the app may connect to: http(s), with no credentials, query or fragment, without a trailing `/`. */
export function instanceUrlOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 500) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** The folders the shell links, keyed by the instance's project ids. */
export function linksOf(value: unknown): Map<number, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const links = new Map<number, string>();
  for (const [id, folder] of Object.entries(value as Record<string, unknown>)) {
    const projectId = Number(id);
    if (!Number.isInteger(projectId) || projectId < 1 || typeof folder !== 'string' || !folder || folder.length > 4096)
      return null;
    links.set(projectId, folder);
  }
  return links.size <= 200 ? links : null;
}

/** The folders the shell's local runs are going in: at most 200 paths. */
export function localRunsOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 200) return null;
  return value.every((folder) => typeof folder === 'string' && folder && folder.length <= 4096)
    ? (value as string[])
    : null;
}

let appVersion = '0.0.0';

/** The version the target describes itself with to the instance, set once by the app that serves it. */
export function setRunTargetVersion(version: string): void {
  appVersion = version || '0.0.0';
}

let appKind: 'runner' | 'desktop' = 'desktop';

/**
 * Which app serves the target, named to the instance in the device flow (`desktop` unless set by Piwi Runner), and in
 * the warning of a gap between wire versions.
 */
export function setRunTargetKind(kind: 'runner' | 'desktop'): void {
  appKind = kind;
  setWireTool(kind === 'runner' ? 'Piwi Runner' : 'Piwi desktop app');
}

function platformName(): string {
  return { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform as string] ?? process.platform;
}

/** Stop the host and forget every request it held. */
function stopHost(): void {
  state.host?.close();
  state.host = null;
  for (const [id, held] of [...state.held, ...state.tests]) {
    if (held.expiry) clearTimeout(held.expiry);
    tellWindow({ type: 'run-request-gone', id, reason: 'stopped' });
  }
  state.held.clear();
  state.tests.clear();
  state.claiming.clear();
  state.stoppedWhileClaiming.clear();
}

/** Forget a held request: its timer goes, and the window stops asking about it. */
function drop(id: string, reason: 'answered' | 'expired' | 'stopped'): void {
  const held = state.held.get(id);
  if (!held) return;
  if (held.expiry) clearTimeout(held.expiry);
  state.held.delete(id);
  tellWindow({ type: 'run-request-gone', id, reason });
  if (held.approved) void planWaiting();
}

/** Forget a held test request: its timer goes, and the window stops asking about it. */
function dropTest(id: string, reason: 'answered' | 'expired' | 'stopped'): void {
  const held = state.tests.get(id);
  if (!held) return;
  if (held.expiry) clearTimeout(held.expiry);
  state.tests.delete(id);
  tellWindow({ type: 'run-request-gone', id, reason });
}

/** Drop a held request `afterMs` from now unless its run started by then. */
function expireLater(id: string, held: HeldRequest, afterMs: number): void {
  if (held.expiry) clearTimeout(held.expiry);
  held.expiry = setTimeout(() => {
    if (state.held.get(id) === held && !held.launched && !held.answering) drop(id, 'expired');
  }, afterMs);
  held.expiry.unref?.();
}

function startHost(instance: string, key: string): void {
  stopHost();
  generation++;
  if (state.instance !== instance) state.projectNames.clear();
  state.instance = instance;
  state.key = key;
  state.compares = null;
  state.error = null;
  state.status = 'connecting';
  const host = new RequestHost({
    instance,
    key,
    describe: () => ({ platform: platformName(), version: appVersion, projectIds: [...linksHere().keys()] }),
    onOffer: (offer) => void takeOffer(host, offer),
    onWithdrawn: () => {},
    onStop: (id) => void takeStop(host, id),
    holds: (id) => state.held.has(id) || state.tests.has(id) || state.claiming.has(id) || state.adopted.has(id),
    onProjectNames: (projects) => {
      if (state.host !== host) return;
      const changed = projects.some(({ id, name }) => state.projectNames.get(id) !== name);
      for (const { id, name } of projects) state.projectNames.set(id, name);
      if (changed) tellConnection();
    },
    onCompares: (compares) => {
      if (state.host !== host || state.compares === compares) return;
      state.compares = compares;
      tellConnection();
    },
    onKeyRevoked: () => tellShell({ type: 'key-revoked', instance }),
    onStatus: (status, detail) => {
      state.status = status;
      if (status === 'revoked') {
        state.error = detail ? { text: detail, code: null, args: {} } : errorOf('disconnected');
        state.key = null;
        stopHost();
      }
      tellConnection();
    },
  });
  state.host = host;
  host.start();
  tellConnection();
}

async function takeOffer(host: RequestHost, offer: RunRequestOffer): Promise<void> {
  if (state.host !== host || state.held.has(offer.id) || state.tests.has(offer.id) || state.claiming.has(offer.id)) {
    return;
  }
  state.claiming.add(offer.id);
  try {
    let claimed: RunTestsRequest | ConnectionTestRequest;
    try {
      claimed = await host.claim(offer.id);
    } catch {
      // Another of the person's apps claimed it, or it no longer waits.
      return;
    }
    if (state.host !== host) return;
    if (claimed.kind === 'test') {
      if (!state.stoppedWhileClaiming.has(claimed.id)) holdTest(claimed);
      return;
    }
    const request = claimed;
    const variables = await host.runVariables(request.id);
    if (state.host !== host) return;
    let plan: RequestPlan;
    try {
      plan = await planRequestedRun(request, linksHere().get(request.projectId) ?? null, foldersRunning(), variables);
    } catch (error) {
      await host
        .answer(request.id, {
          decision: 'refused',
          detail: `This app could not check the request: ${errorText(error)}`,
        })
        .catch(() => {});
      return;
    }
    // Stopped from the dashboard while it was claimed and checked: the instance ended it already.
    if (state.host !== host || state.stoppedWhileClaiming.has(request.id)) return;
    const held: HeldRequest = {
      request,
      plan,
      variables,
      answerBy: Date.now() + ANSWER_WITHIN_MS,
      token: null,
      approved: null,
      launched: false,
      browsersFor: null,
      stopRequested: false,
      answering: false,
      expiry: null,
    };
    state.held.set(request.id, held);
    expireLater(request.id, held, ANSWER_WITHIN_MS);
    tellWindow({ type: 'run-request', request: promptOf(held) });
  } finally {
    state.claiming.delete(offer.id);
    state.stoppedWhileClaiming.delete(offer.id);
  }
}

/** Show a claimed test request in the window, with no check and no plan: nothing of it runs. */
function holdTest(request: ConnectionTestRequest): void {
  const held: HeldTest = { request, answerBy: Date.now() + ANSWER_WITHIN_MS, answering: false, expiry: null };
  state.tests.set(request.id, held);
  held.expiry = setTimeout(() => {
    if (state.tests.get(request.id) === held && !held.answering) dropTest(request.id, 'expired');
  }, ANSWER_WITHIN_MS);
  held.expiry.unref?.();
  tellWindow({ type: 'test-request', request: testPromptOf(held) });
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

async function takeStop(host: RequestHost, id: string): Promise<void> {
  if (state.host !== host) return;
  if (state.claiming.has(id)) {
    state.stoppedWhileClaiming.add(id);
    return;
  }
  if (state.tests.has(id)) {
    dropTest(id, 'stopped');
    return;
  }
  const held = state.held.get(id);
  if (!held) {
    if (!state.adopted.has(id)) return;
    tellShell({ type: 'requested-run-stop', requestId: id });
    await host.report(id, { state: 'stopping', detail: 'Stopped from the dashboard' }).catch(() => {});
    return;
  }
  held.stopRequested = true;
  if (held.launched) {
    tellShell({ type: 'requested-run-stop', requestId: id });
    await host.report(id, { state: 'stopping', detail: 'Stopped from the dashboard' }).catch(() => {});
    return;
  }
  // **Run** is being answered: the answer ends it once it returns.
  if (held.answering) return;
  // Answered but not started: nothing runs, so it ends here as stopped.
  if (held.token) await host.report(id, { state: 'ended', outcome: 'stopped' }).catch(() => {});
  // Not answered: the instance ended it as stopped, so the window stops asking.
  drop(id, 'stopped');
}

/**
 * Use the key the shell kept, with the folders it links, the requests whose run it still holds (`running`), the runs
 * that ended before a server took their end (`ended`) and the folders its local runs are going in (`localRuns`):
 * after each start, and when they change. Answers the ids of `ended` reported with their outcome within
 * `ENDED_REPORT_WITHIN_MS`, which the shell forgets; it hands the others again.
 */
export async function useKeptKey(
  instance: string,
  key: string,
  links: Map<number, string>,
  running: readonly string[] = [],
  shell: { localRuns?: readonly string[]; ended?: readonly EndedRun[] } = {},
): Promise<string[]> {
  const ended = shell.ended ?? [];
  state.keyToKeep = false;
  state.adopted = new Set([...running, ...ended.map((run) => run.id)].filter((id) => !state.held.has(id)));
  if (shell.localRuns) useLocalRuns(shell.localRuns);
  if (state.instance === instance && state.key === key && state.host) {
    useLinksFor(instance, links);
    void state.host.describe().catch(() => {});
    tellConnection();
  } else {
    state.links = links;
    state.linksFor = instance;
    startHost(instance, key);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ENDED_REPORT_WITHIN_MS)));
  const told = await Promise.all(
    ended.map((run) => Promise.race([requestedRunEnded(run.id, run.code, run.stopped), late])),
  );
  clearTimeout(timer);
  return ended.filter((_, i) => told[i]).map((run) => run.id);
}

/** The folders the shell's local runs are going in changed: a request waiting for one of them is checked again. */
export function useLocalRuns(folders: readonly string[]): void {
  const changed = folders.length !== state.localRuns.length || folders.some((f, i) => f !== state.localRuns[i]);
  state.localRuns = [...folders];
  if (changed) void planWaiting();
}

/**
 * The connection now, as a number that changes on each start with a key and each disconnect or revoke: what the
 * host keeps of an answer of the instance serves that connection alone.
 */
export function runTargetGeneration(): number {
  return generation;
}

/** Why the desktop app cannot compare a test with the team instance's CI now. */
export type TeamComparisonProblem =
  /** No team instance connected, or its key was revoked. */
  | 'not-connected'
  /** The folder is linked to no project of the connected instance. */
  | 'no-team-project'
  /** The key was made before it could compare: connect the app again. */
  | 'reconnect'
  /**
   * The instance refuses the comparison: it or the project declines Compare with team instance, its owner cannot read
   * the project, or it refuses the question.
   */
  | 'refused'
  /** The instance predates the comparison. */
  | 'not-supported'
  /** The instance did not answer. */
  | 'unreachable';

/** What the team instance answered for a test of the folder, or why there is no answer. */
export type TeamComparisonAnswer =
  | { ok: true; instance: string; projectId: number; answer: unknown }
  | { ok: false; problem: TeamComparisonProblem; message: string };

async function realFolder(folder: string): Promise<string> {
  return realpath(folder).catch(() => resolve(folder));
}

/**
 * The project of the connected instance the shell links `folder` to, compared by real path; the lowest id when
 * several are. Null without a connected instance or such a link.
 */
export async function teamProjectOfFolder(folder: string): Promise<number | null> {
  const ids = await teamProjectsOfFolder(folder);
  return ids.length ? ids[0]! : null;
}

/** Every project of the connected instance the shell links `folder` to, compared by real path, lowest id first. */
export async function teamProjectsOfFolder(folder: string): Promise<number[]> {
  if (state.instance === null) return [];
  const own = await realFolder(folder);
  const ids: number[] = [];
  for (const [id, linked] of linksHere()) if ((await realFolder(linked)) === own) ids.push(id);
  return ids.sort((a, b) => a - b);
}

/**
 * Ask the connected instance how a test of `folder` does in the CI of the project that folder is linked to
 * (Compare with team instance), with the key the shell kept: `query` names the test and what to compare it with. The
 * answer is the instance's, for the reader to check.
 */
export async function compareWithTeam(
  folder: string,
  query: Readonly<Record<string, string>>,
): Promise<TeamComparisonAnswer> {
  return askTeamProject(folder, (host, projectId) => host.compare(projectId, query));
}

/**
 * Ask the connected instance which tests of the project `folder` is linked to failed last or are flaky, with the key
 * the shell kept, refused as Compare with team instance is. The answer is the instance's, for the reader to check.
 */
export async function teamTestHistory(folder: string): Promise<TeamComparisonAnswer> {
  return askTeamProject(folder, (host, projectId) => host.testHistory(projectId));
}

/** Ask the connected instance about the project `folder` is linked to, or say why it cannot be asked. */
async function askTeamProject(
  folder: string,
  ask: (host: RequestHost, projectId: number) => Promise<unknown>,
): Promise<TeamComparisonAnswer> {
  const host = state.host;
  const instance = state.instance;
  if (!host || instance === null || state.status === 'revoked') {
    return { ok: false, problem: 'not-connected', message: 'The app is connected to no team instance.' };
  }
  const projectId = await teamProjectOfFolder(folder);
  if (projectId === null) {
    return {
      ok: false,
      problem: 'no-team-project',
      message: 'This folder is linked to no project of the team instance.',
    };
  }
  try {
    return { ok: true, instance, projectId, answer: await ask(host, projectId) };
  } catch (error) {
    return { ok: false, ...comparisonRefusal(error) };
  }
}

/** Why the instance did not answer a question of Compare with team instance, from what its call threw. */
function comparisonRefusal(error: unknown): { problem: TeamComparisonProblem; message: string } {
  if (!(error instanceof RequestHostError))
    return { problem: 'unreachable', message: 'The team instance did not answer.' };
  if (error.code === 'RUN_TARGET_KEY_CANNOT_COMPARE') return { problem: 'reconnect', message: error.message };
  if (error.status === 401) return { problem: 'not-connected', message: error.message };
  if (error.status === 403 || error.status === 400) return { problem: 'refused', message: error.message };
  if (error.status === 404 || error.status === 405) {
    return { problem: 'not-supported', message: 'The team instance cannot answer this yet: update it.' };
  }
  return { problem: 'unreachable', message: error.message };
}

/** A project of the connected instance, as it names it. */
export interface TeamProject {
  id: number;
  name: string;
}

/** How many projects of the instance the app reads at most, and the longest name it keeps. */
const TEAM_PROJECTS_MAX = 1000;
const TEAM_PROJECT_NAME_MAX = 200;

/**
 * The projects of the connected instance its owner can read, to link a folder of this machine to: the instance's
 * answer, kept to the projects it names with a positive id and a name. Why it cannot list them otherwise.
 */
export async function teamProjects(): Promise<
  | { ok: true; instance: string; projects: TeamProject[] }
  | { ok: false; problem: TeamComparisonProblem; message: string }
> {
  const host = state.host;
  const instance = state.instance;
  if (!host || instance === null || state.status === 'revoked') {
    return { ok: false, problem: 'not-connected', message: 'The app is connected to no team instance.' };
  }
  try {
    const answer = (await host.projects()) as { projects?: unknown } | null;
    const listed = Array.isArray(answer?.projects) ? answer.projects.slice(0, TEAM_PROJECTS_MAX) : [];
    const seen = new Set<number>();
    const projects = listed.flatMap((entry: unknown) => {
      const { id, name } = (entry ?? {}) as { id?: unknown; name?: unknown };
      if (!Number.isSafeInteger(id) || (id as number) < 1 || typeof name !== 'string' || name.trim() === '') return [];
      if (seen.has(id as number)) return [];
      seen.add(id as number);
      return [{ id: id as number, name: name.slice(0, TEAM_PROJECT_NAME_MAX) }];
    });
    return { ok: true, instance, projects };
  } catch (error) {
    return { ok: false, ...comparisonRefusal(error) };
  }
}

/** The folders the shell links now, each with the id of the instance's project it is linked to. */
export function linkedFolders(): { id: number; path: string }[] {
  return [...state.links].map(([id, folder]) => ({ id, path: folder }));
}

/** The name the instance gave its project `id`; null while it gave none. */
export function projectNameOf(id: number): string | null {
  return state.projectNames.get(id) ?? null;
}

/**
 * The folders the shell links for `instance` changed (the instance connected now when it names none). Folders for an
 * instance other than the one connected now are left aside: the shell hands them again with its key.
 */
export function useLinks(links: Map<number, string>, instance: string | null = state.instance): void {
  if (state.instance !== null && instance !== state.instance) return;
  useLinksFor(instance, links);
  void state.host?.describe().catch(() => {});
  tellConnection();
}

/**
 * Keep `links` as the folders of `instance`'s projects; when the folders of the instance connected now changed, the
 * requests still asked about are checked again with them.
 */
function useLinksFor(instance: string | null, links: Map<number, string>): void {
  const before = linksHere();
  state.links = links;
  state.linksFor = instance;
  const after = linksHere();
  if (before.size !== after.size || [...after].some(([id, folder]) => before.get(id) !== folder)) void planWaiting();
}

/** The key the device flow gave, for the shell to keep in the keychain; null once kept or with none. */
export function keyToKeep(): { instance: string; key: string } | null {
  return state.keyToKeep && state.instance && state.key ? { instance: state.instance, key: state.key } : null;
}

/** Ends the connection, or the sign-in on its way, and forgets its key and its instance. */
function endConnection(): void {
  generation++;
  if (state.flowTimer) clearTimeout(state.flowTimer);
  state.flowTimer = null;
  state.flow = null;
  stopHost();
  state.adopted.clear();
  state.localRuns = [];
  state.projectNames.clear();
  state.instance = null;
  state.key = null;
  state.keyToKeep = false;
  state.error = null;
  state.status = 'none';
  state.compares = null;
}

/**
 * Disconnect from the instance: the shell forgets the key. Its key stays listed in Connected apps until revoked. A
 * connection the instance revoked keeps saying so, with its reason, until the next connect: the shell forgets a revoked
 * key through here too.
 */
export function disconnectRunTarget(): void {
  const revoked = state.status === 'revoked' ? state.error : null;
  endConnection();
  if (revoked) {
    state.status = 'revoked';
    state.error = revoked;
  }
  tellConnection();
}

/**
 * Connect to `instance`: start the device flow there, for the person to allow the app on its page. Connecting to
 * another instance disconnects the first. Answers the code and the page to open.
 */
export async function connectRunTarget(instance: string): Promise<RunTargetConnectionView> {
  endConnection();
  state.instance = instance;
  let started: Awaited<ReturnType<typeof postDeviceFlow>>;
  try {
    started = await postDeviceFlow(instance, '/api/extension/connect', {
      target: appKind,
      device: os.hostname().slice(0, 100) || 'this computer',
      os: platformName(),
    });
  } catch {
    state.error = errorOf('no-answer');
    tellConnection();
    return runTargetConnection();
  }
  const answer: Record<string, unknown> = started.answer ?? {};
  if (started.status !== 200 || typeof answer.deviceCode !== 'string' || typeof answer.userCode !== 'string') {
    state.error = refusedAsReadOnly({ status: started.status, answer })
      ? errorOf('read-only')
      : notRunning(started.status, (answer.data as { errorCode?: string } | null | undefined)?.errorCode)
        ? errorOf('not-running')
        : typeof answer.message === 'string'
          ? { text: answer.message, code: null, args: {} }
          : errorOf('answered-status', { status: started.status });
    tellConnection();
    return runTargetConnection();
  }
  const interval = Math.min(Math.max(Number(answer.interval) || 5, 1), 60);
  state.flow = {
    deviceCode: answer.deviceCode,
    userCode: answer.userCode,
    // The page the person allows the app on is the instance's own, at the address they connected to, whatever
    // page its answer names.
    verificationUrl: `${instance}/extension/connect?code=${encodeURIComponent(answer.userCode)}`,
    interval,
    expiresAt: Date.now() + Math.min(Number(answer.expiresIn) || 600, 900) * 1000,
  };
  state.status = 'signing-in';
  pollFlow(instance, state.flow);
  tellConnection();
  return runTargetConnection();
}

/** Whether the instance refused a call of the device flow because it is read-only for now. */
function refusedAsReadOnly(call: { status: number; answer: Record<string, unknown> | null }): boolean {
  const data = call.answer?.data as { errorCode?: unknown } | null | undefined;
  return call.status === 409 && data?.errorCode === READ_ONLY_CODE;
}

function pollFlow(instance: string, flow: DeviceFlow): void {
  state.flowTimer = setTimeout(async () => {
    if (state.flow !== flow) return;
    if (Date.now() > flow.expiresAt) {
      state.flow = null;
      state.status = 'none';
      state.error = errorOf('sign-in-timed-out');
      tellConnection();
      return;
    }
    let polled: Awaited<ReturnType<typeof postDeviceFlow>> | null = null;
    try {
      polled = await postDeviceFlow(instance, '/api/extension/connect/token', { deviceCode: flow.deviceCode });
    } catch {
      polled = null;
    }
    if (state.flow !== flow) return;
    const status = polled?.answer.status;
    if (status === 'approved' && typeof polled?.answer.apiKey === 'string' && polled.answer.apiKey) {
      state.flow = null;
      state.keyToKeep = true;
      startHost(instance, polled.answer.apiKey);
      return;
    }
    if (status === 'denied' || status === 'expired' || (polled && refusedAsReadOnly(polled))) {
      state.flow = null;
      state.status = 'none';
      state.error = errorOf(status === 'denied' ? 'denied' : status === 'expired' ? 'sign-in-expired' : 'read-only');
      tellConnection();
      return;
    }
    if (status === 'slow_down') flow.interval = Math.min(flow.interval + 5, 60);
    pollFlow(instance, flow);
  }, flow.interval * 1000);
  state.flowTimer.unref?.();
}

/**
 * The folders a run is going in: those the requests held, other than `except`, run in once **Run** approved them,
 * and those of the shell's local runs.
 */
function foldersRunning(except?: HeldRequest): string[] {
  return [
    ...[...state.held.values()].filter((held) => held !== except && held.approved).map((held) => held.approved!.folder),
    ...state.localRuns,
  ];
}

/**
 * Plan a held request's run in `folder`, reading the browsers it needs only when its command is the one the person
 * clicked **Run** on (`browsersFor`), both plans with the variables and the command held as it starts.
 */
async function planHeld(held: HeldRequest, folder: string | null): Promise<RequestPlan> {
  const { variables, browsersFor } = held;
  const plan = await planRequestedRun(held.request, folder, foldersRunning(held), variables);
  if (!plan.runnable || browsersFor === null || plan.display !== browsersFor) return plan;
  return planRequestedRun(held.request, folder, foldersRunning(held), variables, browsersNeeded);
}

/** Whether `held` is still held as `id` and waits for the person's answer: not being answered, nor run. */
function unanswered(id: string, held: HeldRequest | undefined): held is HeldRequest {
  return !!held && state.held.get(id) === held && !held.answering && !held.token && !held.launched;
}

/** Check a held request again, after the person linked its folder. */
export async function planAgain(id: string): Promise<RunRequestPromptView | null> {
  const held = state.held.get(id);
  if (!unanswered(id, held)) return null;
  await readVariablesAgain(held);
  if (!unanswered(id, held)) return null;
  const plan = await planHeld(held, linksHere().get(held.request.projectId) ?? null);
  // Answered or gone while it was planned: the window shows it no more.
  if (!unanswered(id, held)) return null;
  held.plan = plan;
  return promptOf(held);
}

/** Reads a held request's run variables again when the last read was not answered. */
async function readVariablesAgain(held: HeldRequest): Promise<void> {
  if (held.variables.ok || !held.variables.unreadable || !state.host) return;
  held.browsersFor = null;
  held.variables = await state.host.runVariables(held.request.id);
}

/** Which call of `planWaiting` is the latest: an earlier one that ends after it changes nothing. */
let planning = 0;

/**
 * Check every request still asked about again, once a folder took a run or freed up, and show the window each one
 * whose checks or command changed.
 */
async function planWaiting(): Promise<void> {
  const turn = ++planning;
  const waiting = [...state.held].filter(([id, held]) => unanswered(id, held));
  await Promise.all(waiting.map(([, held]) => readVariablesAgain(held)));
  // The variables each plan is made with: a plan whose request read them again meanwhile (at **Run**) is dropped.
  const planned = waiting.map(([, held]) => held.variables);
  const plans = await Promise.all(
    waiting.map(([, held]) => planHeld(held, linksHere().get(held.request.projectId) ?? null).catch(() => null)),
  );
  if (turn !== planning) return;
  waiting.forEach(([id, held], i) => {
    const plan = plans[i];
    if (!plan || !unanswered(id, held) || held.variables !== planned[i] || samePlan(held.plan, plan)) return;
    held.plan = plan;
    tellWindow({ type: 'run-request', request: promptOf(held) });
  });
}

function samePlan(a: RequestPlan, b: RequestPlan): boolean {
  return a.runnable === b.runnable && a.display === b.display && JSON.stringify(a.checks) === JSON.stringify(b.checks);
}

/** Whether a value is a request id, as the routes take it. */
export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && RUN_REQUEST_ID.test(value);
}

/**
 * The person's answer in the window. **Run** on a request whose checks pass takes the request token, for the shell;
 * **Not now** declines it, or refuses it with the checks that failed. **Run** for a protected environment needs the
 * person's confirmation naming it (`confirmedEnvironment`, its key), else it shows the request again.
 */
export async function answerRunRequest(
  id: string,
  decision: 'run' | 'not-now',
  shownCommand: string | null = null,
  confirmedEnvironment: string | null = null,
): Promise<{ ok: true; launch: boolean } | { ok: false; statusCode: number; message: string }> {
  const held = state.held.get(id);
  const host = state.host;
  if (!held || !host || held.token || held.launched || held.answering) {
    return { ok: false, statusCode: 404, message: 'This request is no longer asked about' };
  }
  held.answering = true;
  try {
    if (decision === 'run') {
      const folder = linksHere().get(held.request.projectId) ?? null;
      // Read again: a variable changed since the window showed the command changes the command, and no plan reads the
      // browsers until the command they give is checked and confirmed.
      held.browsersFor = null;
      held.variables = await host.runVariables(id);
      // Stopped, dropped or disconnected while they were read: the window no longer shows it.
      if (state.held.get(id) !== held || held.stopRequested || state.host !== host) {
        if (state.held.get(id) === held && held.stopRequested) drop(id, 'stopped');
        return { ok: false, statusCode: 409, message: 'This request was stopped' };
      }
      held.plan = await planRequestedRun(held.request, folder, foldersRunning(held), held.variables);
      // The folder, the run variables or the environment changed since the window showed them: it shows the checks and
      // the command again.
      if (!folder || !held.plan.runnable || held.plan.args.length === 0 || held.plan.display !== shownCommand) {
        tellWindow({ type: 'run-request', request: promptOf(held) });
        return {
          ok: false,
          statusCode: 409,
          message: held.plan.runnable
            ? 'The folder, the run variables or the environment changed since: check the command again'
            : 'A check failed: the run cannot start',
        };
      }
      const environment = held.plan.environment;
      if (environment?.protected && confirmedEnvironment !== environment.key) {
        tellWindow({ type: 'run-request', request: promptOf(held) });
        return { ok: false, statusCode: 409, message: `Confirm the run for ${environment.name} first` };
      }
      // The command shown, checked and confirmed: only now does the folder's config run, for the browsers it needs.
      held.browsersFor = held.plan.display;
      held.plan = await planHeld(held, folder);
      if (state.held.get(id) !== held || held.stopRequested || state.host !== host) {
        if (state.held.get(id) === held && held.stopRequested) drop(id, 'stopped');
        return { ok: false, statusCode: 409, message: 'This request was stopped' };
      }
      if (!held.plan.runnable || held.plan.display !== shownCommand) {
        tellWindow({ type: 'run-request', request: promptOf(held) });
        return { ok: false, statusCode: 409, message: 'A check failed: the run cannot start' };
      }
      // The shell keeps a protected environment's run to its required tags itself, from the environment it is handed.
      const filter = environment?.protected ? requiredTagsFilterArg(environment) : null;
      const approved = {
        args: held.plan.args.filter((arg) => arg !== filter),
        folder,
        variables: [...held.plan.variables],
        environment: environment && { ...environment, requiredTags: [...environment.requiredTags] },
      };
      const { requestToken } = await host.answer(id, { decision: 'run' });
      if (!requestToken) throw new RequestHostError(502, 'The instance gave no request token');
      if (state.held.get(id) !== held || held.stopRequested) {
        await host.report(id, { state: 'ended', outcome: 'stopped' }).catch(() => {});
        drop(id, 'stopped');
        return { ok: true, launch: false };
      }
      held.token = requestToken;
      held.approved = approved;
      // A token the window never hands the shell (the window closed) is dropped once it can start nothing.
      expireLater(id, held, REQUEST_TOKEN_LIFETIME_MS);
      tellWindow({ type: 'run-request-gone', id, reason: 'answered' });
      void planWaiting();
      return { ok: true, launch: true };
    }
    const failed = held.plan.checks.filter((c) => c.level === 'fail').map((c) => c.message);
    await host.answer(
      id,
      failed.length > 0 ? { decision: 'refused', detail: failed.join(' ').slice(0, 500) } : { decision: 'not-now' },
    );
  } catch (error) {
    drop(id, 'expired');
    const status = error instanceof RequestHostError ? error.status : 502;
    return { ok: false, statusCode: status === 409 ? 409 : 502, message: (error as Error).message };
  } finally {
    held.answering = false;
  }
  drop(id, 'answered');
  return { ok: true, launch: false };
}

/**
 * The person's answer in the window to a test request: **It works** (`works`) tells the instance the request was
 * answered, which ends it as passed, and **Not now** declines it. Nothing runs either way.
 */
export async function answerTestRequest(
  id: string,
  decision: 'works' | 'not-now',
): Promise<{ ok: true } | { ok: false; statusCode: number; message: string }> {
  const held = state.tests.get(id);
  const host = state.host;
  if (!held || !host || held.answering)
    return { ok: false, statusCode: 404, message: 'This request is no longer asked about' };
  held.answering = true;
  try {
    await host.answer(id, decision === 'works' ? { decision: 'run' } : { decision: 'not-now' });
  } catch (error) {
    dropTest(id, 'expired');
    const status = error instanceof RequestHostError ? error.status : 502;
    return { ok: false, statusCode: status === 409 ? 409 : 502, message: (error as Error).message };
  } finally {
    held.answering = false;
  }
  dropTest(id, 'answered');
  return { ok: true };
}

/** Whether `id` names a test request the window asks about. */
export function isHeldTestRequest(id: string): boolean {
  return state.tests.has(id);
}

/** Whether this app holds the run request `id`, asking the person about it or with its run. */
export function isHeldRunRequest(id: string): boolean {
  return state.held.has(id);
}

/**
 * What the shell starts for a request after **Run**: the instance and the request token, once, the project, the
 * folder **Run** approved, the arguments after `playwright test` it approved, the run variables its command started
 * with, which the shell checks again and sets on the process, and the environment it is for, whose key the shell sets
 * as `PIWI_ENVIRONMENT` (null for none). The `--grep-invert` that keeps a protected environment's run to its required
 * tags, which the confirmation showed, is not among the arguments: the shell adds it from the environment
 * (`requiredTagsFilterArg`). Null for any other request, and for one approved with no arguments, which would run every
 * test.
 */
export function launchOf(id: string): {
  instance: string;
  token: string;
  projectId: number;
  folder: string;
  args: string[];
  runVariables: RunVariable[];
  environment: EnvironmentForRun | null;
} | null {
  const held = state.held.get(id);
  const approved = held?.approved;
  if (!held?.token || held.launched || !state.instance || !approved || approved.args.length === 0) return null;
  const token = held.token;
  held.token = null;
  held.launched = true;
  if (held.expiry) clearTimeout(held.expiry);
  held.expiry = null;
  return {
    instance: state.instance,
    token,
    projectId: held.request.projectId,
    folder: approved.folder,
    args: approved.args,
    runVariables: approved.variables,
    environment: approved.environment,
  };
}

/** The shell started the run of a request. */
export async function requestedRunStarted(id: string): Promise<void> {
  const held = state.held.get(id);
  if (!(held?.launched || state.adopted.has(id)) || !state.host) return;
  await state.host.report(id, { state: 'running' }).catch(() => {});
}

/** Playwright's exit code after an interrupt: the window's Stop, or Ctrl+C. */
const INTERRUPTED = 130;

/** The outcome of a requested run from how its Playwright process exited, and whether a stop was asked for it. */
export function outcomeOf(code: number | null, stopRequested: boolean): RunRequestOutcome {
  if (stopRequested || code === INTERRUPTED) return 'stopped';
  if (code === 0) return 'passed';
  if (code === 1) return 'failed';
  return 'error';
}

/** The adopted requests whose end is being reported now, still held until it is. */
const reportingEnd = new Set<string>();

/**
 * The shell's run of a request ended with `code` (null when it was killed); `stopped` when a stop was asked for it,
 * from the dashboard or the window. Answers whether this server knew the request: false for one it never ran nor
 * adopted, whose end the shell keeps for the next start (`useKeptKey`'s `ended`).
 */
export async function requestedRunEnded(id: string, code: number | null, stopped = false): Promise<boolean> {
  const held = state.held.get(id);
  if (reportingEnd.has(id)) return true;
  if (!held?.launched && !state.adopted.has(id)) return false;
  if (held?.launched) {
    state.held.delete(id);
    void planWaiting();
  } else reportingEnd.add(id);
  const outcome = outcomeOf(code, !!held?.stopRequested || stopped);
  const detail = outcome === 'error' ? `Playwright exited with ${code ?? 'no code'}` : undefined;
  try {
    await state.host?.report(id, { state: 'ended', outcome, ...(detail ? { detail } : {}) }).catch(() => {});
  } finally {
    // Held until reported, so a server that started again does not end it as lost meanwhile.
    if (reportingEnd.delete(id)) state.adopted.delete(id);
  }
  return true;
}

/** The run of a request the shell could not start. */
export async function requestedRunFailed(id: string, detail: string): Promise<void> {
  const held = state.held.get(id);
  if (!held && !state.adopted.delete(id)) return;
  if (held?.expiry) clearTimeout(held.expiry);
  state.held.delete(id);
  if (held?.approved) void planWaiting();
  await state.host?.report(id, { state: 'ended', outcome: 'error', detail: detail.slice(0, 500) }).catch(() => {});
}

/** The host is stopping: the connection to the instance closes, and the window's and the shell's listeners go. */
export function shutdownRunTarget(): void {
  endConnection();
  tellConnection();
  windowListeners.clear();
  shellListeners.clear();
}

/** For tests: forget everything. */
export function resetDesktopRunTarget(): void {
  shutdownRunTarget();
  appVersion = '0.0.0';
  appKind = 'desktop';
  setWireTool('Piwi editor extension');
  state.links = new Map();
  state.linksFor = null;
}
