/**
 * The desktop build's hub of the runs its shell starts, driven as its four sides drive it: a fake worker on the run
 * channel the shell names in a run's environment, Piwi Picker's WebSocket with the desktop token, the app's window
 * as a peer of the hub (its stream and its commands), and an agent through the run tools `/mcp` serves.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { parsePairing } from '@piwitests/core/editor-send';
import { lineReader, parseRecordChannel } from '@piwitests/core/ide-recorder';
import { LIVE_SHARE_MISSING } from '@piwitests/core/live-view';
import {
  parseHubToRun,
  type HubToRun,
  type RunFeature,
  type RunTake,
  type RunToHub,
} from '@piwitests/core/run-channel';
import { writeDiscovery } from '@piwitests/editor/discovery';
import { startTraceViewer, type ToolResult, type TraceViewerLauncher } from '@piwitests/editor/run-host';
import {
  parseHubMessage,
  parseLiveAnswer,
  type HubAnswer,
  type HubMessage,
  type HubSession,
} from '@piwitests/core/run-hub';
import {
  DESKTOP_HUB_CLIENT,
  DesktopRuns,
  RUN_CHANNEL_FOLDER_PREFIX,
  clearStaleRunChannels,
  insideFolder,
  linkHolding,
  linkedSpelling,
} from '../../server/utils/desktop-runs';
import {
  desktopPicksToken,
  isBrowserRequest,
  isOpenDesktopRoute,
  presentsDesktopPicksToken,
} from '../../server/utils/desktop-access';
import { DESKTOP_PICKS_PATH, type DesktopRunCommand, type DesktopRunEvent } from '#shared/desktop-runs';
import type { DesktopAgentRun } from '#shared/desktop-agent-runs';
import {
  answerAgentRun,
  askWindowToStart,
  subscribeAgentRuns,
  waitingAgentRuns,
} from '../../server/utils/desktop-agent-runs';

const TOKEN = `pd_${'ab'.repeat(32)}`;
/** How long an agent follows a run after its last call, short for the test that waits it out. */
const AGENT_IDLE_MS = 2000;
const ORIGIN = `chrome-extension://${'a'.repeat(32)}`;
const SPEC =
  "import { test, expect } from '@playwright/test';\n\ntest('pays', async ({ page }) => {\n  await page.goto('/');\n  await page.getByRole('button', { name: 'Pay' }).click();\n});\n";

let folder = '';
let worktree = '';
/** What the hub asked the trace viewer to open, and where; each viewer stays open until the test closes them. */
const traceLaunches: Array<Parameters<TraceViewerLauncher>[0]> = [];
const traceClosers: Array<() => void> = [];
const traceViewer: TraceViewerLauncher = async (launch) => {
  traceLaunches.push(launch);
  return { ok: true, closed: new Promise<void>((resolve) => traceClosers.push(resolve)) };
};
/** Whether the machine the hub runs on shows the trace viewer's window, whatever display the test's machine has. */
const machine = { display: true };
/** The editors' discovery folder the hub names its peers from. */
let editors = '';
let runs: DesktopRuns;
let channel: { path: string; token: string };

async function waitFor<T>(read: () => T | undefined | false | null, ms = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined && value !== false && value !== null) return value;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A worker of a run on its run connection: what it heard, and what it sends. */
class Worker {
  readonly heard: HubToRun[] = [];
  readonly socket: net.Socket;
  readonly closed: Promise<void>;

  constructor(private readonly cwd: string) {
    this.socket = net.connect(channel.path);
    this.socket.setEncoding('utf8');
    this.socket.on(
      'data',
      lineReader(
        (line) => {
          const message = parseHubToRun(line);
          if (message && message.type !== 'unknown') this.heard.push(message);
        },
        () => this.socket.destroy(),
      ),
    );
    this.closed = new Promise((resolve) => this.socket.on('close', () => resolve()));
  }

  send(message: RunToHub): void {
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  attach(ref: string, token = channel.token, workerIndex = 0, more: RunTake[] = [], features: RunFeature[] = []): this {
    this.send({
      type: 'run-attach',
      token,
      ref,
      cwd: this.cwd,
      workerIndex,
      parallelIndex: workerIndex,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.62.0',
      takes: ['pick', 'record', 'assert', 'assert-region', 'requests', 'mock', 'view', 'input', 'pick-at', ...more],
      holds: ['failure'],
      ...(features.length ? { features } : {}),
    });
    return this;
  }

  /** Answers the next request of `what` it was asked, after `after` of them, with `value`. */
  async answer(what: string, value: unknown, after = 0): Promise<Extract<HubToRun, { type: 'request' }>> {
    const asked = await this.request(what, after);
    this.send({ type: 'answer', request: asked.request, what, value } as RunToHub);
    return asked;
  }

  begin(): void {
    this.send({
      type: 'test-begin',
      testId: 'id-pays',
      title: ['checkout', 'pays'],
      file: 'tests/checkout.spec.ts',
      line: 3,
      project: 'chromium',
      retry: 0,
      cannotPause: null,
    });
  }

  stop(stop: number, reason: 'page-pause' | 'failure' = 'page-pause', bar = false): void {
    this.send({
      type: 'stopped',
      stop,
      reason,
      title: "Click getByRole('button', { name: 'Pay' })",
      place: { file: 'tests/checkout.spec.ts', line: 5, column: 3 },
      locator: "getByRole('button', { name: 'Pay' })",
      bar,
      ...(reason === 'failure' ? { error: 'Error: expect(locator).toBeVisible() failed' } : {}),
    });
  }

  next<T extends HubToRun['type']>(type: T, after = 0): Promise<Extract<HubToRun, { type: T }>> {
    return waitFor(() => this.heard.filter((m) => m.type === type)[after] as Extract<HubToRun, { type: T }>);
  }

  /** The request of `what` asked of it, after `after` of them. */
  request(what: string, after = 0): Promise<Extract<HubToRun, { type: 'request' }>> {
    return waitFor(
      () =>
        this.heard.filter((m): m is Extract<HubToRun, { type: 'request' }> => m.type === 'request' && m.what === what)[
          after
        ],
    );
  }
}

/** The window's stream, as a peer of the hub: what it heard. */
interface Window {
  viewer: string;
  events: DesktopRunEvent[];
  closed: boolean;
  close(): void;
  /** A command of the window's, as the route takes it, its stream named; a field left out to see it refused. */
  command(command: Partial<Omit<DesktopRunCommand, 'viewer'>> & Record<string, unknown>): Promise<HubAnswer | null>;
  session(ref: string): HubSession | undefined;
}

/** A window's stream; `unread` is what it says it holds unsent, as its response's backlog would. */
async function openWindow(unread: () => number = () => 0): Promise<Window> {
  const events: DesktopRunEvent[] = [];
  const state = { closed: false };
  const opened = await runs.openWindow({
    send: (event) => void events.push(JSON.parse(JSON.stringify(event)) as DesktopRunEvent),
    buffered: unread,
    close: () => {
      state.closed = true;
    },
  });
  if (!opened) throw new Error('no window');
  return {
    viewer: opened.viewer,
    events,
    get closed() {
      return state.closed;
    },
    close: opened.close,
    command: (command) => runs.command({ viewer: opened.viewer, ...command }),
    session: (ref) =>
      events
        .filter(
          (e): e is Extract<DesktopRunEvent, { type: 'session' }> => e.type === 'session' && e.session.ref === ref,
        )
        .pop()?.session,
  };
}

/** Piwi Picker's connection to the hub, as a browser opens it. */
interface Picker {
  socket: WebSocket;
  messages: HubMessage[];
  closed: Promise<{ code: number }>;
  send(message: unknown): void;
  answer(id: number): Promise<HubAnswer>;
  session(ref: string): HubSession | undefined;
}

function hubUrl(): string {
  return runs.live()[0]!.url;
}

function connect(headers: { host?: string; origin?: string | null } = {}): Promise<Picker | number> {
  const origin = headers.origin === undefined ? ORIGIN : headers.origin;
  const socket = new WebSocket(hubUrl(), {
    headers: headers.host ? { host: headers.host } : {},
    ...(origin ? { origin } : {}),
  });
  const messages: HubMessage[] = [];
  socket.on('message', (data) => {
    const message = parseHubMessage(String(data));
    if (message) messages.push(message);
  });
  const closed = new Promise<{ code: number }>((resolve) => socket.on('close', (code) => resolve({ code })));
  return new Promise((resolve) => {
    socket.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    socket.on('error', () => {});
    socket.on('open', () =>
      resolve({
        socket,
        messages,
        closed,
        send: (message) => socket.send(JSON.stringify(message)),
        answer: (id) => waitFor(() => messages.find((m): m is HubAnswer => m.type === 'answer' && m.id === id)),
        session: (ref) =>
          messages
            .filter((m): m is Extract<HubMessage, { type: 'session' }> => m.type === 'session' && m.session.ref === ref)
            .pop()?.session,
      }),
    );
  });
}

async function paired(): Promise<Picker> {
  const picker = (await connect()) as Picker;
  picker.send({ type: 'hello', token: TOKEN });
  await waitFor(() => picker.messages.find((m) => m.type === 'welcome'));
  return picker;
}

beforeAll(async () => {
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-desktop-runs-')));
  worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-desktop-worktree-')));
  editors = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-desktop-editors-')));
  fs.chmodSync(editors, 0o700);
  fs.mkdirSync(path.join(folder, 'tests'));
  fs.writeFileSync(path.join(folder, 'tests', 'checkout.spec.ts'), SPEC);
  fs.mkdirSync(path.join(worktree, 'tests'));
  fs.writeFileSync(path.join(worktree, 'tests', 'checkout.spec.ts'), SPEC);
  runs = await DesktopRuns.start({
    token: TOKEN,
    version: '0.62.0',
    links: () => [{ id: 3, path: folder }],
    projectName: async (id) => (id === 3 ? 'Shop' : null),
    keepaliveMs: 200,
    helloMs: 300,
    lingerMs: 50,
    requestMs: 2000,
    agentIdleMs: AGENT_IDLE_MS,
    editorsDir: editors,
    peersMs: 50,
    traceViewer,
    traceDisplay: () => machine.display,
  });
  channel = parseRecordChannel(runs.runChannel!)!;
});

afterAll(() => {
  runs?.close();
  fs.rmSync(folder, { recursive: true, force: true });
  fs.rmSync(worktree, { recursive: true, force: true });
  fs.rmSync(editors, { recursive: true, force: true });
});

describe('the run channel the shell names in a run', () => {
  it('is a socket only this user reaches, with a token of its own, apart from the desktop token', () => {
    expect(channel.token).toMatch(/^[\w-]{32}$/);
    expect(channel.token).not.toBe(TOKEN);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.dirname(channel.path)).mode & 0o077).toBe(0);
      expect(fs.statSync(channel.path).isSocket()).toBe(true);
      expect(path.basename(path.dirname(channel.path))).toMatch(new RegExp(`^${RUN_CHANNEL_FOLDER_PREFIX}`));
    }
  });

  it.skipIf(process.platform === 'win32')(
    'is an editor’s for a job in a throwaway checkout of a folder its workspace holds, named to the shell alone',
    () => {
      onTestFinished(() => {
        for (const file of fs.readdirSync(editors)) fs.rmSync(path.join(editors, file));
      });
      expect(runs.editorHubFor(folder, true)).toBeNull();
      // An editor whose channel is a socket of this user's, in a folder no other user enters: the server's own here.
      writeDiscovery(editors, {
        pid: process.pid,
        host: os.hostname(),
        version: '0.70.0',
        client: 'Visual Studio Code',
        startedAt: new Date().toISOString(),
        roots: [folder],
        hub: null,
        runChannel: channel,
        recorderBundle: null,
        checkout: true,
      });
      expect(runs.editorHubFor(folder, true)).toEqual({
        runChannel: `${channel.path}#${channel.token}`,
        client: 'Visual Studio Code',
      });
      // A job nobody attends stays on the app's channel with an editor that does not know such runs.
      expect(runs.editorHubFor(folder, false)).toBeNull();
      expect(runs.editorHubFor(worktree, true)).toBeNull();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'names an editor’s channel to the shell alone: never to a browser’s request, nor in a window’s stream',
    async () => {
      // The editor's own run channel, apart from the server's: a socket of this user's in a folder no other user enters.
      const editorDir = fs.mkdtempSync(path.join(editors, 'channel-'));
      fs.chmodSync(editorDir, 0o700);
      const editorChannel = { path: path.join(editorDir, 'channel.sock'), token: 'Ed1_-Ed1_-Ed1_-Ed1_-Ed1_-Ed1_-Ed' };
      const editorSocket = net.createServer();
      await new Promise<void>((resolve) => editorSocket.listen(editorChannel.path, resolve));
      vi.doMock('../../server/utils/auth', () => ({ requireAuth: async () => ({}) }));
      vi.doMock('../../server/utils/desktop-runs', () => ({ desktopRuns: async () => runs }));
      vi.stubEnv('PIWI_DESKTOP_TOKEN', TOKEN);
      vi.stubGlobal('defineRouteMeta', () => {});
      vi.stubGlobal('eventHandler', (handler: unknown) => handler);
      vi.stubGlobal('setResponseHeader', () => {});
      vi.stubGlobal('getQuery', (e: { path: string }) =>
        Object.fromEntries(new URL(e.path, 'http://127.0.0.1').searchParams),
      );
      const window = await openWindow();
      onTestFinished(async () => {
        window.close();
        vi.doUnmock('../../server/utils/auth');
        vi.doUnmock('../../server/utils/desktop-runs');
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        await new Promise<void>((resolve) => editorSocket.close(() => resolve()));
        fs.rmSync(editors, { recursive: true, force: true });
        fs.mkdirSync(editors, { mode: 0o700 });
      });
      writeDiscovery(editors, {
        pid: process.pid,
        host: os.hostname(),
        version: '0.70.0',
        client: 'Visual Studio Code',
        startedAt: new Date().toISOString(),
        roots: [folder],
        hub: null,
        runChannel: editorChannel,
        recorderBundle: null,
        unattended: true,
        checkout: true,
      });
      const route = (await import('../../server/api/desktop/run-channel.get')).default as unknown as (
        event: unknown,
      ) => Promise<Record<string, unknown>>;
      const ask = (headers: Record<string, string>) =>
        route({
          path: `/api/desktop/run-channel?folder=${encodeURIComponent(folder)}&attended=1`,
          node: { req: { headers: { host: '127.0.0.1:3000', ...headers } }, res: {} },
          context: {},
        });

      // The shell hears the editor's channel.
      expect((await ask({ 'x-piwi-token': TOKEN })).editor).toEqual({
        runChannel: `${editorChannel.path}#${editorChannel.token}`,
        client: 'Visual Studio Code',
      });
      // A request a browser sends is refused, the editor's channel named nowhere in the refusal.
      for (const browser of [{ origin: ORIGIN }, { 'sec-fetch-site': 'same-origin' }] as Record<string, string>[]) {
        const refused = await ask({ 'x-piwi-token': TOKEN, ...browser }).then(
          () => null,
          (error: { statusCode?: number }) => error,
        );
        expect(refused?.statusCode, JSON.stringify(browser)).toBe(403);
        expect(JSON.stringify(refused)).not.toContain(editorChannel.token);
        expect(JSON.stringify(refused)).not.toContain(editorChannel.path);
      }

      // A job of the server's channel runs and stops as the window watches: nothing of the editor's channel reaches it.
      const ref = 'desktop-7-at-abc1234';
      const worker = new Worker(worktree).attach(ref);
      worker.begin();
      worker.stop(1);
      await waitFor(() => window.session(ref)?.workers[0]?.stop);
      worker.socket.destroy();
      const heard = JSON.stringify([window.events, runs.editorRuns(), runs.live()]);
      expect(heard).not.toContain(editorChannel.token);
      expect(heard).not.toContain(editorChannel.path);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'is cleared as the server starts when a server that was killed left it, and kept while one listens',
    async () => {
      const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-desktop-tmp-')));
      onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
      const folder = (name: string) => {
        fs.mkdirSync(path.join(dir, name), { mode: 0o700 });
        return path.join(dir, name, 'channel.sock');
      };
      // A server killed while it listened: its socket stays, and nothing answers it.
      const killed = folder(`${RUN_CHANNEL_FOLDER_PREFIX}killed`);
      const child = spawn(
        process.execPath,
        ['-e', `require('net').createServer().listen(${JSON.stringify(killed)}, () => console.log('up'))`],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await new Promise((resolve) => child.stdout!.once('data', resolve));
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
      expect(fs.statSync(killed).isSocket()).toBe(true);
      // A server that listens, a folder with no socket yet, another program's folder, and a link: all stay.
      const live = net.createServer();
      await new Promise<void>((resolve) => live.listen(folder(`${RUN_CHANNEL_FOLDER_PREFIX}live`), resolve));
      onTestFinished(() => void live.close());
      folder(`${RUN_CHANNEL_FOLDER_PREFIX}starting`);
      const other = folder('piwi-record-other');
      fs.symlinkSync(path.dirname(killed), path.join(dir, `${RUN_CHANNEL_FOLDER_PREFIX}link`));
      fs.writeFileSync(path.join(path.dirname(other), 'kept'), '');

      expect(await clearStaleRunChannels(dir)).toBe(1);
      expect(fs.readdirSync(dir).sort()).toEqual(
        [
          `${RUN_CHANNEL_FOLDER_PREFIX}link`,
          `${RUN_CHANNEL_FOLDER_PREFIX}live`,
          `${RUN_CHANNEL_FOLDER_PREFIX}starting`,
          'piwi-record-other',
        ].sort(),
      );
      // A second pass finds nothing more to clear.
      expect(await clearStaleRunChannels(dir)).toBe(0);
    },
  );

  it('takes a worker with its token, and closes one with another token or none', async () => {
    const window = await openWindow();
    const stranger = new Worker(folder).attach('desktop-90', 'x'.repeat(32));
    await stranger.closed;
    const raw = net.connect(channel.path);
    raw.write('{"type":"hello"}\n');
    await new Promise((resolve) => raw.on('close', resolve));
    await sleep(50);
    expect(window.session('desktop-90')).toBeUndefined();

    const worker = new Worker(folder).attach('desktop-1');
    // The hub names itself to a worker that holds a failure only for a hub that shows it: none while its Hold failures
    // is off.
    expect(await worker.next('attached')).toEqual({ type: 'attached', holds: [], host: 'the desktop app' });
    worker.begin();
    const session = await waitFor(() => window.session('desktop-1')?.workers[0]?.test ?? undefined);
    expect(session.title).toEqual(['checkout', 'pays']);
    expect(window.session('desktop-1')).toMatchObject({
      root: folder,
      label: path.basename(folder),
      command: null,
    });
    // The project's name, read once, comes with the next change.
    worker.send({ type: 'test-end', testId: 'id-pays', status: 'passed', pausedMs: 0 });
    await waitFor(() => window.session('desktop-1')?.project === 'Shop');
    worker.socket.destroy();
    await waitFor(() => window.session('desktop-1')?.ended);
    window.close();
  });
});

describe('the hub Piwi Picker reaches', () => {
  it('is named by GET /api/desktop/live as an editor’s live endpoint names its hubs, with the desktop token', () => {
    const hubs = parseLiveAnswer({ hubs: runs.live() });
    expect(hubs).toEqual([
      {
        url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/piwi\/hub$/),
        token: TOKEN,
        pid: process.pid,
        version: '0.62.0',
        client: DESKTOP_HUB_CLIENT,
        roots: [folder],
        startedAt: expect.stringMatching(/^\d{4}-/),
        features: [
          'peers',
          'lanes',
          'hold',
          'presence',
          'stop',
          'layers',
          'trace',
          'pages',
          'pace',
          'attempts',
          'assist',
          'cost',
        ],
      },
    ]);
  });

  it('has a window stop a run as Piwi Picker asks, and says no window can while none is open', async () => {
    const picker = await paired();
    picker.send({ type: 'subscribe', id: 1 });
    await picker.answer(1);
    const worker = new Worker(folder).attach('desktop-6');
    worker.begin();
    await waitFor(() => picker.session('desktop-6'));
    picker.send({ type: 'stop', id: 2, ref: 'desktop-6' });
    expect(await picker.answer(2)).toMatchObject({
      ok: false,
      message: "No window of the desktop app is open: open the app's window to stop the run.",
    });
    const window = await openWindow();
    const other = await openWindow();
    picker.send({ type: 'stop', id: 3, ref: 'desktop-6' });
    expect(await picker.answer(3)).toMatchObject({ ok: true, message: 'The desktop app stops the run.' });
    // Every window hears it; the one whose tray holds the run stops it.
    for (const each of [window, other]) expect(each.events).toContainEqual({ type: 'stop-run', ref: 'desktop-6' });
    picker.send({ type: 'stop', id: 4, ref: 'desktop-99' });
    expect(await picker.answer(4)).toMatchObject({ ok: false, message: 'The run has ended.' });
    worker.socket.destroy();
    window.close();
    other.close();
    picker.socket.close();
  });

  it('names the command the shell started a run with to Piwi Picker and to an agent, as an editor names its own', async () => {
    const picker = await paired();
    picker.send({ type: 'subscribe', id: 1 });
    await picker.answer(1);
    expect(runs.started('desktop-41', ['tests/checkout.spec.ts:3', '--headed'])).toBeNull();
    const worker = new Worker(folder).attach('desktop-41');
    const command = 'npx playwright test tests/checkout.spec.ts:3 --headed';
    expect((await waitFor(() => picker.session('desktop-41')?.command)) ?? null).toBe(command);
    const listed = await runs.agent.call('run_list', {});
    const text = listed.content[0]!.type === 'text' ? listed.content[0]!.text : '{}';
    const run = (JSON.parse(text) as { runs: Array<{ run: string; command: string | null }> }).runs.find(
      (r) => r.run === 'desktop-41',
    );
    expect(run?.command).toBe(command);
    // A run the shell said nothing of names no command.
    const other = new Worker(folder).attach('desktop-42');
    await waitFor(() => picker.session('desktop-42'));
    expect(picker.session('desktop-42')?.command).toBeNull();
    expect(runs.started('terminal-3', [])).toMatch(/no run the shell starts/);
    worker.socket.destroy();
    other.socket.destroy();
    picker.socket.close();
  });

  it('names the editors’ hubs of this machine to Piwi Picker as its peers, never with their tokens', async () => {
    const picker = await paired();
    const raw: string[] = [];
    picker.socket.on('message', (data) => void raw.push(String(data)));
    picker.send({ type: 'subscribe', id: 1 });
    expect(await waitFor(() => picker.messages.find((m) => m.type === 'peers'))).toEqual({ type: 'peers', hubs: [] });
    writeDiscovery(editors, {
      pid: process.pid,
      host: os.hostname(),
      version: '0.67.0',
      client: 'Visual Studio Code',
      startedAt: '2026-11-05T10:00:00.000Z',
      roots: ['/work/shop'],
      hub: { url: 'ws://127.0.0.1:54001/piwi/hub', token: 'token-of-the-editor-hub' },
      runChannel: null,
      recorderBundle: null,
    });
    const named = await waitFor(() => picker.messages.find((m) => m.type === 'peers' && m.hubs.length === 1));
    expect(named).toEqual({
      type: 'peers',
      hubs: [
        {
          url: 'ws://127.0.0.1:54001/piwi/hub',
          pid: process.pid,
          version: '0.67.0',
          client: 'Visual Studio Code',
          roots: ['/work/shop'],
          startedAt: '2026-11-05T10:00:00.000Z',
        },
      ],
    });
    // What the hub sends names no token: the reader would drop one anyway.
    expect(raw.join('\n')).not.toContain('token-of-the-editor-hub');
    for (const file of fs.readdirSync(editors)) fs.rmSync(path.join(editors, file));
    picker.socket.close();
  });

  it('opens only for an extension or a process that names it as this machine, after hello with the desktop token', async () => {
    const port = new URL(hubUrl()).port;
    expect(await connect({ origin: 'http://127.0.0.1:3000' })).toBe(403);
    // A browser always sends an Origin: none is a process of this machine, which needs the token as an extension does.
    const local = (await connect({ origin: null })) as Picker;
    expect(local).not.toBeTypeOf('number');
    local.send({ type: 'hello', token: `pd_${'cd'.repeat(32)}` });
    expect((await local.closed).code).toBe(4001);
    expect(await connect({ host: `evil.example:${port}` })).toBe(403);
    expect(await connect({ host: `localhost:${port}` })).not.toBeTypeOf('number');

    const wrong = (await connect()) as Picker;
    wrong.send({ type: 'hello', token: `pd_${'cd'.repeat(32)}` });
    expect((await wrong.closed).code).toBe(4001);
    // The run channel's token is not the hub's.
    const other = (await connect()) as Picker;
    other.send({ type: 'hello', token: channel.token });
    expect((await other.closed).code).toBe(4001);
    const silent = (await connect()) as Picker;
    expect((await silent.closed).code).toBe(4002);

    const picker = await paired();
    expect(picker.messages.find((m) => m.type === 'welcome')).toEqual({
      type: 'welcome',
      pid: process.pid,
      version: '0.62.0',
      client: DESKTOP_HUB_CLIENT,
      roots: [folder],
      keepaliveMs: 200,
      features: [
        'peers',
        'lanes',
        'hold',
        'presence',
        'stop',
        'layers',
        'trace',
        'pages',
        'pace',
        'attempts',
        'assist',
        'cost',
        'person',
      ],
    });
    // Its keepalive, and its closed set of commands.
    await waitFor(() => picker.messages.find((m) => m.type === 'keepalive'));
    picker.send({ type: 'evaluate', id: 4, code: 'process.exit()' });
    expect(await picker.answer(4)).toMatchObject({ ok: false, message: 'Piwi does not know the command "evaluate".' });
    picker.socket.send('not json');
    expect((await picker.closed).code).toBe(4003);
  });

  it('pauses, steps and resumes a desktop run, with the image of its stop, as for an editor’s run', async () => {
    const picker = await paired();
    onTestFinished(() => picker.socket.close());
    picker.send({ type: 'subscribe', id: 1 });
    await picker.answer(1);
    const worker = new Worker(folder).attach('desktop-2');
    worker.begin();
    await waitFor(() => picker.session('desktop-2')?.workers[0]?.state === 'running');
    picker.send({ type: 'runControl', id: 2, ref: 'desktop-2', worker: null, action: 'pause', since: null });
    expect(await picker.answer(2)).toMatchObject({ ok: true, message: 'Pausing at the next call.' });
    expect(await worker.next('control')).toEqual({ type: 'control', action: 'pause' });

    // A headless stop waits while a subscribed connection can answer it.
    worker.stop(1);
    const stop = await waitFor(() => picker.session('desktop-2')?.workers[0]?.stop ?? undefined);
    expect(stop).toMatchObject({
      reason: 'page-pause',
      bar: false,
      uri: pathToFileURL(path.join(folder, 'tests/checkout.spec.ts')).href,
      line: 4,
    });
    // Pick in the test's window, Record and Assert end in an editor, which the desktop app has none of; a headless
    // stop takes Assert a region only from a viewer of its view.
    expect(stop.intents).toEqual(['mock', 'view', 'pick-at']);
    expect(picker.session('desktop-2')!.workers[0]!.intents).toEqual([
      'assert-region',
      'mock',
      'view',
      'input',
      'pick-at',
    ]);
    picker.send({ type: 'pick', id: 3, ref: 'desktop-2', worker: 0, since: stop.since });
    expect(await picker.answer(3)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Pick a locator in the test/),
    });
    picker.send({ type: 'record', id: 4, ref: 'desktop-2', worker: 0, since: stop.since });
    expect(await picker.answer(4)).toMatchObject({ ok: false, message: expect.stringMatching(/^Record writes/) });
    picker.send({ type: 'assert', id: 5, ref: 'desktop-2', worker: 0, since: stop.since });
    expect(await picker.answer(5)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/^Assert makes its check/),
    });

    picker.send({ type: 'pausedPage', id: 6, ref: 'desktop-2', worker: 0 });
    const asked = await worker.request('image');
    worker.send({ type: 'answer', request: asked.request, what: 'image', value: { mime: 'image/jpeg', data: 'AAAA' } });
    expect(await picker.answer(6)).toMatchObject({ ok: true, image: { mime: 'image/jpeg', data: 'AAAA' } });

    picker.send({ type: 'runControl', id: 7, ref: 'desktop-2', worker: 0, action: 'step', since: stop.since });
    expect(await picker.answer(7)).toMatchObject({ ok: true, message: 'Stepping to the next call.' });
    expect(await worker.next('control', 1)).toEqual({ type: 'control', action: 'step', stop: 1 });
    worker.send({ type: 'running', stop: 1 });
    await waitFor(() => picker.session('desktop-2')?.workers[0]?.state === 'running');
    // A stop it answered is gone: an answer naming it reaches no worker.
    picker.send({ type: 'runControl', id: 8, ref: 'desktop-2', worker: 0, action: 'resume', since: stop.since });
    expect(await picker.answer(8)).toMatchObject({ ok: false, message: 'The test went on.' });
    // A run nobody connects to is the desktop app's to say.
    picker.send({ type: 'runControl', id: 9, ref: 'desktop-99', worker: null, action: 'pause', since: null });
    expect(await picker.answer(9)).toMatchObject({
      ok: false,
      message:
        "No worker of this run is connected to the desktop app: none has started a test yet, or its tests import `test` from '@playwright/test' rather than from the file that extends Piwi's capture fixtures.",
    });
    worker.socket.destroy();
    picker.socket.close();
  });

  it('lets a headless stop go on at once while nobody can answer it', async () => {
    const worker = new Worker(folder).attach('desktop-3');
    worker.begin();
    worker.stop(1);
    expect(await worker.next('control')).toEqual({ type: 'control', action: 'resume', stop: 1 });
    worker.socket.destroy();
  });
});

describe('a failure no pause bar shows', () => {
  it('waits in a run the window shows live, and goes on in one it does not', async () => {
    const window = await openWindow();
    const shown = new Worker(folder).attach('desktop-4');
    const other = new Worker(folder).attach('desktop-5');
    shown.begin();
    other.begin();
    expect(await window.command({ type: 'show', id: 1, ref: 'desktop-4', on: true })).toMatchObject({ ok: true });
    shown.stop(1, 'failure');
    other.stop(1, 'failure');
    expect(await other.next('control')).toEqual({ type: 'control', action: 'resume', stop: 1 });
    const stop = await waitFor(() => window.session('desktop-4')?.workers[0]?.stop ?? undefined);
    expect(stop).toMatchObject({ reason: 'failure', error: 'Error: expect(locator).toBeVisible() failed' });
    expect(shown.heard.some((m) => m.type === 'control')).toBe(false);
    // The window no longer shows it: the failure goes on, as it would have.
    await window.command({ type: 'show', id: 2, ref: 'desktop-4', on: false });
    expect(await shown.next('control')).toEqual({ type: 'control', action: 'resume', stop: 1 });
    shown.socket.destroy();
    other.socket.destroy();
    window.close();
  });

  it('never waits in a run nobody attends, whoever shows or follows it, and tells its workers so', async () => {
    const window = await openWindow();
    const picker = await paired();
    picker.send({ type: 'subscribe', id: 1 });
    picker.send({ type: 'follow', id: 2, on: true });
    await picker.answer(2);
    const lab = 'desktop-8-unattended';
    expect(await window.command({ type: 'show', id: 1, ref: lab, on: true })).toMatchObject({
      ok: true,
      message: 'Nobody attends a run of this kind: its failures go on at once, whoever watches it.',
    });
    const worker = new Worker(folder).attach(lab);
    // Its workers hold no failure, as the host names itself.
    expect(await worker.next('attached')).toEqual({ type: 'attached', holds: [], host: 'the desktop app' });
    worker.begin();
    worker.stop(1, 'failure');
    expect(await worker.next('control')).toEqual({ type: 'control', action: 'resume', stop: 1 });
    // A plain run the window shows, at the same time, holds its failure.
    const plain = new Worker(folder).attach('desktop-9');
    expect(await plain.next('attached')).toEqual({ type: 'attached', holds: [], host: 'the desktop app' });
    expect(await window.command({ type: 'show', id: 2, ref: 'desktop-9', on: true })).toMatchObject({ ok: true });
    expect(await plain.next('attached', 1)).toEqual({ type: 'attached', holds: ['failure'], host: 'the desktop app' });
    plain.begin();
    plain.stop(1, 'failure');
    await waitFor(() => window.session('desktop-9')?.workers[0]?.stop?.reason === 'failure');
    await sleep(100);
    expect(plain.heard.some((m) => m.type === 'control')).toBe(false);
    expect(window.session(lab)?.workers[0]?.stop ?? null).toBeNull();
    worker.socket.destroy();
    plain.socket.destroy();
    picker.socket.close();
    window.close();
  });

  it('stays held as an agent or Piwi Picker set it after the window, which then closes, and while another window shows it', async () => {
    const first = await openWindow();
    const second = await openWindow();
    const worker = new Worker(folder).attach('desktop-34');
    worker.begin();
    expect(await first.command({ type: 'show', id: 1, ref: 'desktop-34', on: true })).toMatchObject({ ok: true });
    expect(await second.command({ type: 'show', id: 1, ref: 'desktop-34', on: true })).toMatchObject({ ok: true });
    // One of two windows showing it stops: the run's Hold failures stays on.
    await first.command({ type: 'show', id: 2, ref: 'desktop-34', on: false });
    await waitFor(() => second.session('desktop-34')?.hold ?? undefined);
    await sleep(50);
    expect(second.session('desktop-34')?.hold).toEqual({ on: true, by: 'person' });
    // An agent sets it after the window did: the last window closing leaves it as the agent set it.
    expect((await runs.agent.call('run_follow', { run: 'desktop-34', wait: 0, hold: true })).isError).toBeFalsy();
    await waitFor(() => second.session('desktop-34')?.hold?.by === 'agent');
    first.close();
    second.close();
    const watcher = await openWindow();
    await waitFor(() => watcher.session('desktop-34')?.hold ?? undefined);
    expect(watcher.session('desktop-34')?.hold).toEqual({ on: true, by: 'agent' });
    worker.socket.destroy();
    watcher.close();
  });

  it('waits in a run whose Hold failures Piwi Picker turned on, not because a Runs window follows the runs', async () => {
    const picker = await paired();
    picker.send({ type: 'subscribe', id: 1 });
    picker.send({ type: 'follow', id: 2, on: true });
    await picker.answer(2);
    // Followed, the run's Hold failures still off: its failure goes on at once.
    const worker = new Worker(folder).attach('desktop-6');
    worker.begin();
    await waitFor(() => picker.session('desktop-6')?.hold?.on === false);
    worker.stop(1, 'failure');
    expect(await worker.next('control')).toEqual({ type: 'control', action: 'resume', stop: 1 });
    picker.send({ type: 'hold', id: 3, ref: 'desktop-6', on: true });
    expect(await picker.answer(3)).toMatchObject({ ok: true });
    await waitFor(() => picker.session('desktop-6')?.hold?.on === true);
    expect(picker.session('desktop-6')?.hold).toEqual({ on: true, by: 'person' });
    worker.send({ type: 'running', stop: 1 });
    worker.stop(2, 'failure');
    await waitFor(() => picker.session('desktop-6')?.workers[0]?.stop?.reason === 'failure');
    // Its last surface gone, nobody can answer it: it goes on.
    picker.socket.close();
    expect(await worker.next('control', 1)).toEqual({ type: 'control', action: 'resume', stop: 2 });
    worker.socket.destroy();
  });
});

describe('the window', () => {
  it('hears how many runs the hub has live, as a run starts and once it ended, with no stream of its own', async () => {
    // The runs of the tests before end once they lingered.
    await waitFor(() => runs.liveRunCount() === 0);
    const heard: number[] = [];
    const off = runs.onLiveRunCount((live) => heard.push(live));
    const worker = new Worker(folder).attach('desktop-21');
    worker.begin();
    await waitFor(() => heard.length === 1);
    expect(runs.liveRunCount()).toBe(1);
    // Its workers gone, the run ends once it lingered.
    worker.socket.destroy();
    await waitFor(() => heard.length === 2);
    expect(heard).toEqual([1, 0]);
    off();
    const again = new Worker(folder).attach('desktop-22');
    again.begin();
    await waitFor(() => runs.liveRunCount() === 1);
    again.socket.destroy();
    await waitFor(() => runs.liveRunCount() === 0);
    expect(heard).toEqual([1, 0]);
  });

  it('hears that every run live as its stream opened was sent, after them', async () => {
    const worker = new Worker(folder).attach('desktop-17');
    worker.begin();
    await waitFor(() => runs.sessions.current().some((s) => s.ref === 'desktop-17'));
    const window = await openWindow();
    const listed = window.events.findIndex((e) => e.type === 'listed');
    const run = window.events.findIndex((e) => e.type === 'session' && e.session.ref === 'desktop-17');
    expect(run).toBeGreaterThan(0);
    expect(listed).toBeGreaterThan(run);
    expect(window.events.filter((e) => e.type === 'listed')).toHaveLength(1);
    window.close();
    worker.socket.destroy();
  });

  it('hears each attempt of a run for its timeline, as it begins and as the stream opens', async () => {
    const before = await openWindow();
    const worker = new Worker(folder).attach('desktop-23');
    worker.begin();
    await waitFor(() => runs.sessions.current().some((s) => s.ref === 'desktop-23'));
    const attemptOf = (events: readonly DesktopRunEvent[]) =>
      events.find((e) => e.type === 'attempt' && e.ref === 'desktop-23');
    await waitFor(() => attemptOf(before.events));
    expect(attemptOf(before.events)).toMatchObject({
      attempt: { test: 'id-pays', title: 'checkout › pays', lane: 0, ended: null },
    });
    const after = await openWindow();
    await waitFor(() => attemptOf(after.events));
    before.close();
    after.close();
    worker.socket.destroy();
  });

  it('hears what each worker of a run costs, by its lane, as the run’s process measures it', async () => {
    const window = await openWindow();
    const worker = new Worker(folder).attach('desktop-24');
    worker.begin();
    await waitFor(() => runs.sessions.current().some((s) => s.ref === 'desktop-24'));
    const main = net.connect(channel.path);
    const say = (message: Record<string, unknown>) => main.write(`${JSON.stringify(message)}\n`);
    say({
      type: 'run-begin',
      token: channel.token,
      ref: 'desktop-24',
      cwd: folder,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      total: 1,
      workers: 1,
      shard: null,
    });
    say({ type: 'run-cost', memory: 'pss', workers: [{ pid: process.pid, cpu: 0.5, memoryBytes: 300_000_000 }] });
    expect(await waitFor(() => window.events.find((e) => e.type === 'cost' && e.ref === 'desktop-24'))).toEqual({
      type: 'cost',
      ref: 'desktop-24',
      memory: 'pss',
      lanes: [{ lane: 0, cpu: 0.5, memoryBytes: 300_000_000 }],
    });
    main.destroy();
    window.close();
    worker.socket.destroy();
  });

  it('names its stream, and refuses a command of a stream that is not open or that is no command', async () => {
    const window = await openWindow();
    expect(window.events[0]).toEqual({ type: 'hello', viewer: window.viewer });
    expect(window.viewer).toMatch(/^[0-9a-f]{32}$/);
    expect(await runs.command({ viewer: 'f'.repeat(32), type: 'subscribe', id: 1 })).toBeNull();
    expect(await runs.command({ type: 'subscribe', id: 1 })).toBeNull();
    expect(await window.command({ type: 'subscribe' })).toMatchObject({ id: 0, ok: false });
    expect(await window.command({ type: 'show', id: 3, ref: 'a b', on: true })).toMatchObject({ ok: false });
    expect(await window.command({ type: 'runControl', id: 4, ref: 'desktop-1', action: 'jump' })).toMatchObject({
      ok: false,
    });
    window.close();
    expect(await window.command({ type: 'subscribe', id: 5 })).toBeNull();
  });

  it('asks the person as a teammate asks to watch a run, and sends Not now back through the run', async () => {
    const window = await openWindow();
    const main = net.connect(channel.path);
    main.setEncoding('utf8');
    const heard: string[] = [];
    main.on(
      'data',
      lineReader(
        (line) => heard.push(line),
        () => main.destroy(),
      ),
    );
    const say = (message: Record<string, unknown>) => main.write(`${JSON.stringify(message)}\n`);
    say({
      type: 'run-begin',
      token: channel.token,
      ref: 'desktop-31',
      cwd: folder,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      total: 1,
      workers: 1,
      shard: null,
    });
    say({ type: 'run-ask', id: 'a1', by: 'Dana' });
    expect(await waitFor(() => window.events.find((e) => e.type === 'ask-to-watch'))).toEqual({
      type: 'ask-to-watch',
      ref: 'desktop-31',
      id: 'a1',
      by: 'Dana',
      run: null,
    });
    expect(await window.command({ type: 'answer-ask', id: 6, ref: 'desktop-31', ask: 'a1' })).toMatchObject({
      ok: true,
    });
    expect(await waitFor(() => heard.map((line) => JSON.parse(line)).find((m) => m.type === 'ask-answer'))).toEqual({
      type: 'ask-answer',
      id: 'a1',
      answer: 'not-now',
    });
    expect(await window.command({ type: 'answer-ask', id: 7, ref: 'a b', ask: 'a1' })).toMatchObject({ ok: false });
    main.destroy();
    window.close();
  });

  it('watches a stop’s live view and plays its input there alone, picking on its image', async () => {
    const window = await openWindow();
    const other = await openWindow();
    const worker = new Worker(folder).attach('desktop-7');
    worker.begin();
    worker.stop(1);
    const stop = await waitFor(() => window.session('desktop-7')?.workers[0]?.stop ?? undefined);
    const at = { ref: 'desktop-7', worker: 0, since: stop.since };
    // Input before watching is refused, as for Piwi Picker.
    expect(
      await window.command({ type: 'input', id: 1, ...at, events: [{ type: 'mouse', action: 'move', x: 1, y: 1 }] }),
    ).toMatchObject({ ok: false, message: 'The input needs the live view of this stop: watch it first.' });

    const watching = window.command({ type: 'view', id: 2, ...at, on: true });
    const view = await worker.request('view');
    worker.send({ type: 'answer', request: view.request, what: 'view', value: { ok: true, message: 'Watching.' } });
    expect(await watching).toMatchObject({ ok: true });
    worker.send({ type: 'frame', stop: 1, width: 800, height: 600, data: '/9j/AA==' });
    await waitFor(() => window.events.find((e) => e.type === 'frame'));
    expect(window.events.find((e) => e.type === 'frame')).toEqual({
      type: 'frame',
      ...at,
      width: 800,
      height: 600,
      data: '/9j/AA==',
    });
    // Another window that does not watch the stop gets none of its frames.
    expect(other.events.some((e) => e.type === 'frame')).toBe(false);
    expect(window.session('desktop-7')!.workers[0]!.stop!.intents).toEqual([
      'assert-region',
      'mock',
      'view',
      'input',
      'pick-at',
    ]);

    const played = window.command({
      type: 'input',
      id: 3,
      ...at,
      events: [{ type: 'mouse', action: 'click', x: 10, y: 20, button: 'left', clickCount: 1 }],
    });
    const input = await worker.request('input');
    worker.send({ type: 'answer', request: input.request, what: 'input', value: { ok: true, message: 'Played.' } });
    expect(await played).toMatchObject({ ok: true });

    const picking = window.command({ type: 'pick-at', id: 4, ...at, x: 10, y: 20 });
    const pick = await worker.request('pick-at');
    worker.send({
      type: 'answer',
      request: pick.request,
      what: 'pick-at',
      value: { ok: true, message: 'Picked.', locator: "getByRole('button', { name: 'Pay' })" },
    });
    // Its locator goes where the run's picks go, the window, never to an editor.
    expect(await picking).toMatchObject({
      ok: true,
      locator: "getByRole('button', { name: 'Pay' })",
      message: "getByRole('button', { name: 'Pay' }): copy it in the desktop app's window.",
    });

    // The window closing ends its view: the worker stops it.
    window.close();
    const stopped = await worker.request('view', 1);
    expect(stopped).toMatchObject({ on: false });
    other.close();
    worker.socket.destroy();
  });
  it('watches a worker’s lane as its test runs and at its stop, its frames to that window alone', async () => {
    const window = await openWindow();
    const other = await openWindow();
    const worker = new Worker(folder).attach('desktop-15', channel.token, 0, [], ['view-lane']);
    worker.begin();
    // Its reporter shows its lane while a test runs: the worker says so among what it takes.
    const running = await waitFor(() => window.session('desktop-15')?.workers[0]?.test && window.session('desktop-15'));
    expect(running.workers[0]!.intents).toContain('watch');
    const lane = { ref: 'desktop-15', lane: 0 };

    const watching = window.command({ type: 'watch', id: 2, ...lane, on: true });
    const asked = await worker.request('view-lane');
    expect(asked).toMatchObject({ on: true });
    worker.send({
      type: 'answer',
      request: asked.request,
      what: 'view-lane',
      value: { ok: true, message: 'The live view is on.' },
    });
    expect(await watching).toMatchObject({ ok: true });
    worker.send({ type: 'lane-frame', test: 'id-pays', stop: null, width: 800, height: 600, data: '/9j/AA==' });
    await waitFor(() => window.events.find((e) => e.type === 'lane-frame'));
    expect(window.events.find((e) => e.type === 'lane-frame')).toEqual({
      type: 'lane-frame',
      ...lane,
      worker: 0,
      test: 'id-pays',
      since: null,
      width: 800,
      height: 600,
      data: '/9j/AA==',
    });
    // Another window that does not watch the lane gets none of its frames.
    expect(other.events.some((e) => e.type === 'lane-frame')).toBe(false);

    // At a stop, the lane shows the stop: the window watches it through the lane, its input included, as with `view`.
    worker.stop(1);
    const stop = await waitFor(() => window.session('desktop-15')?.workers[0]?.stop ?? undefined);
    expect(stop.intents).toEqual(['assert-region', 'mock', 'view', 'input', 'pick-at']);
    expect(other.session('desktop-15')!.workers[0]!.stop!.intents).toEqual(['mock', 'view', 'pick-at']);
    worker.send({ type: 'lane-frame', test: 'id-pays', stop: 1, width: 800, height: 600, data: '/9j/AB==' });
    const framed = await waitFor(() =>
      window.events.find((e) => e.type === 'lane-frame' && 'data' in e && e.data === '/9j/AB=='),
    );
    expect(framed).toMatchObject({ since: stop.since, worker: 0 });
    const played = window.command({
      type: 'input',
      id: 3,
      ref: 'desktop-15',
      worker: 0,
      since: stop.since,
      events: [{ type: 'mouse', action: 'click', x: 10, y: 20, button: 'left', clickCount: 1 }],
    });
    const input = await worker.request('input');
    worker.send({ type: 'answer', request: input.request, what: 'input', value: { ok: true, message: 'Played.' } });
    expect(await played).toMatchObject({ ok: true });
    // Why the lane sends no frame comes too.
    worker.send({ type: 'lane-frame', test: 'id-pays', stop: 1, refused: 'Each image of the page is too long.' });
    expect(await waitFor(() => window.events.find((e) => e.type === 'lane-frame' && 'refused' in e))).toMatchObject({
      ...lane,
      since: stop.since,
      refused: 'Each image of the page is too long.',
    });

    // Watched no more: the worker stops its lane view.
    expect(await window.command({ type: 'watch', id: 4, ...lane, on: false })).toMatchObject({ ok: true });
    expect(await worker.request('view-lane', 1)).toMatchObject({ on: false });
    window.close();
    other.close();
    worker.socket.destroy();
  });

  it('refuses to watch the lane of a worker whose reporter shows a stopped test alone, saying why', async () => {
    const window = await openWindow();
    const worker = new Worker(folder).attach('desktop-16');
    worker.begin();
    const running = await waitFor(() => window.session('desktop-16')?.workers[0]?.test && window.session('desktop-16'));
    expect(running.workers[0]!.intents).not.toContain('watch');
    expect(await window.command({ type: 'watch', id: 2, ref: 'desktop-16', lane: 0, on: true })).toMatchObject({
      ok: false,
      message: 'Update the reporter to watch a running test: this one shows a stopped test alone.',
    });
    expect(await window.command({ type: 'watch', id: 3, ref: 'desktop-16', lane: -1, on: true })).toMatchObject({
      ok: false,
    });
    expect(worker.heard.some((m) => m.type === 'request' && m.what === 'view-lane')).toBe(false);
    window.close();
    worker.socket.destroy();
  });
});

describe('the trace so far of a desktop run', () => {
  it('opens from the linked folder’s Playwright as the window or Piwi Picker asks, its path in no message', async () => {
    const ref = 'desktop-trace-1';
    const worker = new Worker(folder).attach(ref, channel.token, 0, [], ['view-lane', 'trace']);
    worker.begin();
    const window = await openWindow();
    await waitFor(() => window.session(ref)?.workers[0]?.test);
    expect(window.session(ref)!.workers[0]).toMatchObject({ traces: true });
    const traces = path.join(folder, 'test-results', '.playwright-artifacts-0', 'traces');
    fs.mkdirSync(traces, { recursive: true });
    const file = path.join(traces, 'id-pays.trace');
    fs.writeFileSync(file, '{"type":"context-options"}\n');
    const there = { ok: true, message: "The attempt's trace grows there.", file };
    // The tray's Open the trace so far: the window's command reaches the viewer, run from the linked folder.
    const asked = window.command({ type: 'openTrace', id: 7, ref, lane: 0 });
    await worker.answer('trace', there);
    expect(await asked).toEqual({
      type: 'answer',
      id: 7,
      ok: true,
      message: "Playwright's trace viewer opened on the trace so far.",
    });
    expect(traceLaunches).toEqual([{ folder, trace: path.join(traces, 'id-pays.json') }]);
    // Piwi Picker's, while that viewer is open: one viewer for the attempt.
    const picker = await paired();
    expect(picker.messages.find((m) => m.type === 'welcome')).toMatchObject({
      features: expect.arrayContaining(['trace']),
    });
    picker.send({ type: 'openTrace', id: 8, ref, lane: 0 });
    await worker.answer('trace', there, 1);
    expect(await picker.answer(8)).toEqual({
      type: 'answer',
      id: 8,
      ok: false,
      message:
        "Playwright's trace viewer is open on this test's trace already: close it to open the trace as it stands now.",
    });
    expect(traceLaunches).toHaveLength(1);
    for (const said of [...window.events, ...picker.messages].map((m) => JSON.stringify(m))) {
      expect(said).not.toContain(traces);
      expect(said).not.toContain('.playwright-artifacts');
    }
    traceClosers.splice(0).forEach((close) => close());
    picker.socket.close();
    window.close();
    worker.socket.destroy();
  });

  it('opens a trace only from the linked folder, whatever folder a worker names, and none of a run outside it', async () => {
    const ref = 'desktop-trace-2';
    traceLaunches.splice(0);
    const first = new Worker(folder).attach(ref, channel.token, 0, [], ['view-lane', 'trace']);
    first.begin();
    // A second worker of the run names the worktree as the folder it runs in.
    const second = new Worker(worktree).attach(ref, channel.token, 1, [], ['view-lane', 'trace']);
    second.begin();
    const window = await openWindow();
    await waitFor(() => window.session(ref)?.workers.find((w) => w.parallelIndex === 1)?.test);
    const theirs = path.join(worktree, 'test-results', '.playwright-artifacts-1', 'traces');
    const ours = path.join(folder, 'test-results', '.playwright-artifacts-1', 'traces');
    for (const traces of [theirs, ours]) {
      fs.mkdirSync(traces, { recursive: true });
      fs.writeFileSync(path.join(traces, 'id-pays.trace'), '{"type":"context-options"}\n');
    }
    const answer = (traces: string) => ({
      ok: true,
      message: "The attempt's trace grows there.",
      file: path.join(traces, 'id-pays.trace'),
    });
    const outside = window.command({ type: 'openTrace', id: 9, ref, lane: 1 });
    await second.answer('trace', answer(theirs));
    expect(await outside).toEqual({
      type: 'answer',
      id: 9,
      ok: false,
      message: 'The worker named a trace outside the folder the run runs in.',
    });
    const inside = window.command({ type: 'openTrace', id: 10, ref, lane: 1 });
    await second.answer('trace', answer(ours), 1);
    expect(await inside).toMatchObject({ id: 10, ok: true });
    expect(traceLaunches).toEqual([{ folder, trace: path.join(ours, 'id-pays.json') }]);
    traceClosers.splice(0).forEach((close) => close());
    // A run in the worktree, which no project links: no trace is offered, nor opened, nor its worker asked.
    const repro = new Worker(worktree).attach('desktop-trace-3', channel.token, 0, [], ['view-lane', 'trace']);
    repro.begin();
    await waitFor(() => window.session('desktop-trace-3')?.workers[0]?.test);
    expect(window.session('desktop-trace-3')!.workers[0]).not.toHaveProperty('traces');
    expect(await window.command({ type: 'openTrace', id: 11, ref: 'desktop-trace-3', lane: 0 })).toEqual({
      type: 'answer',
      id: 11,
      ok: false,
      message: "This run's folder is not known here: open its trace from the editor or the app that started it.",
    });
    expect(repro.heard.filter((m) => m.type === 'request' && m.what === 'trace')).toEqual([]);
    window.close();
    for (const worker of [first, second, repro]) worker.socket.destroy();
  });

  it('offers and opens no trace on a machine without a display, nor asks the worker', async () => {
    machine.display = false;
    onTestFinished(() => {
      machine.display = true;
    });
    const ref = 'desktop-trace-4';
    const worker = new Worker(folder).attach(ref, channel.token, 0, [], ['view-lane', 'trace']);
    worker.begin();
    const window = await openWindow();
    await waitFor(() => window.session(ref)?.workers[0]?.test);
    expect(window.session(ref)!.workers[0]).not.toHaveProperty('traces');
    const picker = await paired();
    expect(picker.messages.find((m) => m.type === 'welcome')).toMatchObject({
      features: expect.not.arrayContaining(['trace']),
    });
    const noDisplay = "This machine has no display for Playwright's trace viewer.";
    expect(await window.command({ type: 'openTrace', id: 12, ref, lane: 0 })).toEqual({
      type: 'answer',
      id: 12,
      ok: false,
      message: noDisplay,
    });
    picker.send({ type: 'openTrace', id: 13, ref, lane: 0 });
    expect(await picker.answer(13)).toMatchObject({ ok: false, message: noDisplay });
    expect(worker.heard.filter((m) => m.type === 'request' && m.what === 'trace')).toEqual([]);
    picker.socket.close();
    window.close();
    worker.socket.destroy();
  });

  it('is read for the window’s Inspect from the lane’s checked trace, its path in no message, until the window closes', async () => {
    const ref = 'desktop-trace-5';
    const worker = new Worker(folder).attach(ref, channel.token, 0, [], ['view-lane', 'trace']);
    worker.begin();
    const window = await openWindow();
    await waitFor(() => window.session(ref)?.workers[0]?.test);
    const traces = path.join(folder, 'test-results', '.playwright-artifacts-0', 'traces');
    fs.mkdirSync(traces, { recursive: true });
    const file = path.join(traces, 'id-pays.trace');
    const page = ['HTML', {}, ['BODY', {}, 'Cart']];
    fs.writeFileSync(
      file,
      `${JSON.stringify({ type: 'before', callId: 'c@1', method: 'goto', params: {} })}\n${JSON.stringify({
        type: 'frame-snapshot',
        snapshot: {
          callId: 'c@1',
          phase: 'after',
          pageId: 'page@1',
          frameId: 'frame@1',
          html: page,
          isMainFrame: true,
        },
      })}\n`,
    );
    // A command that does not name a lane, or names no run, is refused.
    expect(await window.command({ type: 'inspect', id: 20, ref, on: true })).toMatchObject({ ok: false });
    expect(await window.command({ type: 'inspect', id: 21, ref: 'a b', lane: 0, on: true })).toMatchObject({
      ok: false,
    });
    expect(await window.command({ type: 'inspect', id: 22, ref, lane: 0, on: true })).toMatchObject({ ok: true });
    await worker.answer('trace', { ok: true, message: "The attempt's trace grows there.", file });
    const kept = await waitFor(() =>
      window.events.find(
        (e): e is Extract<DesktopRunEvent, { type: 'inspect' }> =>
          e.type === 'inspect' && 'snapshot' in e && !!e.snapshot,
      ),
    );
    expect(kept).toMatchObject({
      ref,
      lane: 0,
      attempt: 'id-pays#0',
      snapshot: { call: 'c@1', phase: 'after', title: 'goto' },
    });
    const rendered = await runs.inspects.page(window.viewer, ref, 0, 'c@1', 'after');
    expect('html' in rendered && rendered.html).toContain('Cart');
    for (const said of window.events.map((m) => JSON.stringify(m))) {
      expect(said).not.toContain(traces);
      expect(said).not.toContain('.playwright-artifacts');
    }
    // The window closes: its Inspect goes with it.
    window.close();
    expect(runs.inspects.calls(window.viewer, ref, 0)).toBeNull();
    worker.socket.destroy();
  });

  it('starts the viewer with none of the server’s own settings and secrets', async () => {
    // The launcher the server wires, on a linked folder whose stand-in Playwright writes the environment it got.
    const linked = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-desktop-viewer-')));
    onTestFinished(() => fs.rmSync(linked, { recursive: true, force: true }));
    const pkg = path.join(linked, 'node_modules', '@playwright', 'test');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/test', version: '1.64.1' }));
    fs.writeFileSync(
      path.join(pkg, 'cli.js'),
      "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'env.json'), JSON.stringify(process.env));\n" +
        'setTimeout(() => {}, 600);\n',
    );
    const server: Record<string, string> = {
      PIWI_SECRET_KEY: 'secret-key',
      PIWI_DESKTOP_TOKEN: TOKEN,
      PIWI_DATABASE_URL: 'postgres://piwi:password@db/piwi',
      PIWI_STORAGE_S3_SECRET_ACCESS_KEY: 'storage-secret',
      DATABASE_URL: 'postgres://piwi:password@db/piwi',
      NODE_OPTIONS: '--no-warnings',
      NODE_COMPILE_CACHE: path.join(linked, 'cache'),
      NODE_ENV: 'production',
    };
    const before = { ...process.env };
    Object.assign(process.env, server);
    try {
      const started = await startTraceViewer({ folder: linked, trace: path.join(linked, 'x.json') }, { startMs: 300 });
      expect(started.ok).toBe(true);
      if (started.ok) await started.closed;
    } finally {
      for (const name of Object.keys(server)) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
    const env = JSON.parse(fs.readFileSync(path.join(pkg, 'env.json'), 'utf8')) as Record<string, string>;
    for (const name of Object.keys(server)) expect(env, name).not.toHaveProperty(name);
    expect(Object.keys(env).filter((name) => /^(PIWI_|NODE_)/i.test(name))).toEqual([]);
    expect(env).toMatchObject({ PATH: process.env.PATH, FORCE_COLOR: '0' });
  });
});

describe('Share live from the window', () => {
  it('shares a run its worker can share on its instance, and says why one cannot be', async () => {
    const window = await openWindow();
    const page = 'https://piwi.example.com/test-runs/42';
    const worker = new Worker(folder).attach('desktop-13', channel.token, 0, ['share']);
    worker.send({ type: 'live', can: true, on: false, viewers: 0, page, why: null });
    expect(await waitFor(() => window.session('desktop-13')?.live)).toEqual({
      shared: false,
      refused: null,
      stopped: null,
      page,
      viewers: 0,
    });
    expect(await window.command({ type: 'share', id: 1, ref: 'desktop-13', on: true })).toMatchObject({
      ok: true,
      message: expect.stringContaining('piwi.example.com'),
    });
    expect(await worker.next('share')).toEqual({ type: 'share', on: true });
    worker.send({ type: 'live', can: true, on: true, viewers: 2, page, why: null });
    await waitFor(() => (window.session('desktop-13')?.live?.viewers === 2 ? true : undefined));
    expect(await window.command({ type: 'share', id: 2, ref: 'desktop-13', on: false })).toMatchObject({ ok: true });
    expect(await worker.next('share', 1)).toEqual({ type: 'share', on: false });

    // A run that reports to this app holds no key: it says why.
    const local = new Worker(folder).attach('desktop-14', channel.token, 0, ['share']);
    const why = LIVE_SHARE_MISSING.local;
    local.send({ type: 'live', can: false, on: false, viewers: 0, page: null, why });
    await waitFor(() => window.session('desktop-14')?.live);
    expect(await window.command({ type: 'share', id: 3, ref: 'desktop-14', on: true })).toMatchObject({
      ok: false,
      message: why,
    });
    window.close();
    worker.socket.destroy();
    local.socket.destroy();
  });
});

describe('a window that stops reading', () => {
  it('gets no frame past 1 MB unread, the latest one once it reads, and is let go past 32 MB', async () => {
    let unread = 0;
    const window = await openWindow(() => unread);
    const worker = new Worker(folder).attach('desktop-12');
    worker.begin();
    worker.stop(1);
    const stop = await waitFor(() => window.session('desktop-12')?.workers[0]?.stop ?? undefined);
    const at = { ref: 'desktop-12', worker: 0, since: stop.since };
    const watching = window.command({ type: 'view', id: 2, ...at, on: true });
    const view = await worker.request('view');
    worker.send({ type: 'answer', request: view.request, what: 'view', value: { ok: true, message: 'Watching.' } });
    await watching;
    const frames = () => window.events.filter((e) => e.type === 'frame').length;
    worker.send({ type: 'frame', stop: 1, width: 800, height: 600, data: '/9j/AA==' });
    await waitFor(() => frames() === 1);
    // 1 MB unread: the next frames wait, the latest one alone.
    unread = 2 * 1024 * 1024;
    worker.send({ type: 'frame', stop: 1, width: 800, height: 600, data: '/9j/AB==' });
    worker.send({ type: 'frame', stop: 1, width: 800, height: 600, data: '/9j/AC==' });
    await sleep(600);
    expect(frames()).toBe(1);
    unread = 0;
    await waitFor(() => frames() === 2);
    expect(window.events.filter((e) => e.type === 'frame').at(-1)).toMatchObject({ data: '/9j/AC==' });
    // 32 MB unread: the next message the hub sends lets the window go.
    unread = 33 * 1024 * 1024;
    worker.send({ type: 'running', stop: 1 });
    await waitFor(() => window.closed);
    expect(await window.command({ type: 'subscribe', id: 3 })).toBeNull();
    worker.socket.destroy();
  });
});

describe('the code from a stop of a desktop run', () => {
  it('goes to the window to copy, Piwi Picker hearing only where it went', async () => {
    const window = await openWindow();
    const picker = await paired();
    picker.send({ type: 'subscribe', id: 1 });
    await picker.answer(1);
    const worker = new Worker(folder).attach('desktop-8');
    worker.begin();
    worker.stop(1, 'page-pause', true);
    const stop = await waitFor(() => window.session('desktop-8')?.workers[0]?.stop ?? undefined);
    expect(stop.intents).toEqual(['assert-region', 'mock', 'view', 'pick-at']);
    const asking = window.command({ type: 'assert-region', id: 2, ref: 'desktop-8', worker: 0, since: stop.since });
    const region = await worker.request('assert-region');
    worker.send({
      type: 'answer',
      request: region.request,
      what: 'assert-region',
      value: { ok: true, message: 'Pick the region.' },
    });
    expect(await asking).toMatchObject({ ok: true });
    worker.send({ type: 'region', stop: 1, locator: "getByRole('region', { name: 'Cart' })", snapshot: '- text: Mug' });
    const made = await waitFor(() => window.events.find((e) => e.type === 'stop-code'));
    if (made.type !== 'stop-code') throw new Error('no code');
    expect(made.code).toMatchObject({
      ref: 'desktop-8',
      action: 'assert-region',
      uri: pathToFileURL(path.join(folder, 'tests/checkout.spec.ts')).href,
      version: null,
      line: 4,
    });
    expect(made.code.code).toContain("await expect(page.getByRole('region', { name: 'Cart' })).toMatchAriaSnapshot(");
    expect(made.code.message).toMatch(/^Piwi made the region's ARIA snapshot to write above checkout\.spec\.ts:5\./);
    const sentence = await waitFor(() => picker.messages.find((m) => m.type === 'code'));
    expect(sentence).toMatchObject({
      type: 'code',
      ok: true,
      message: expect.stringMatching(/to write above checkout\.spec\.ts:5: copy it in the desktop app's window\./),
    });
    expect(JSON.stringify(picker.messages)).not.toContain('toMatchAriaSnapshot');
    // A window that opens later is given the codes kept.
    const later = await openWindow();
    expect(later.events.filter((e) => e.type === 'stop-code')).toHaveLength(1);
    later.close();
    window.close();
    picker.socket.close();
    worker.socket.destroy();
  });

  it('is refused for a file written on disk since the run started, and outside the linked folders', async () => {
    const window = await openWindow();
    const worker = new Worker(folder).attach('desktop-9');
    worker.begin();
    worker.stop(1, 'page-pause', true);
    const stop = await waitFor(() => window.session('desktop-9')?.workers[0]?.stop ?? undefined);
    const spec = path.join(folder, 'tests', 'checkout.spec.ts');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(spec, later, later);
    expect(
      await window.command({ type: 'assert-region', id: 1, ref: 'desktop-9', worker: 0, since: stop.since }),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/written on disk since the run started/) });
    worker.socket.destroy();

    // A reproduction runs in a worktree, which no project links: its stops make no code.
    const repro = new Worker(worktree).attach('desktop-10');
    repro.begin();
    repro.stop(1, 'page-pause', true);
    const there = await waitFor(() => window.session('desktop-10')?.workers[0]?.stop ?? undefined);
    expect(window.session('desktop-10')!.root).toBeNull();
    expect(there.uri).toBe(pathToFileURL(path.join(worktree, 'tests/checkout.spec.ts')).href);
    expect(
      await window.command({ type: 'assert-region', id: 2, ref: 'desktop-10', worker: 0, since: there.since }),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/is not in a folder linked to a project/) });
    repro.socket.destroy();
    window.close();
  });

  it('takes the locators the runs pick at the address the shell names, for the window to copy', async () => {
    const address = runs.picksAddress(4318)!;
    // The address reads as an editor's Send to editor pairing, which the reporter posts a pick to with its token: one
    // of its own, never the desktop token.
    expect(parsePairing(address)).toEqual({
      url: `http://127.0.0.1:4318${DESKTOP_PICKS_PATH}`,
      token: desktopPicksToken(),
    });
    expect(desktopPicksToken()).toMatch(/^pdp_[0-9a-f]{64}$/);
    expect(address).not.toContain(TOKEN);
    const window = await openWindow();
    runs.picked({ locator: "getByRole('button', { name: 'Go' })", file: 'tests/shop.spec.ts', line: 3 });
    expect(window.events.filter((e) => e.type === 'pick')).toEqual([
      { type: 'pick', pick: { locator: "getByRole('button', { name: 'Go' })", file: 'tests/shop.spec.ts', line: 3 } },
    ]);
    // A window that opens later is given the picks kept, with the codes, in the order they came.
    const later = await openWindow();
    const kept = later.events.filter((e) => e.type === 'pick' || e.type === 'stop-code').map((e) => e.type);
    expect(kept.at(-1)).toBe('pick');
    later.close();
    window.close();
  });

  it('reads a file of a linked folder alone, a link out of it included', () => {
    const outside = path.join(worktree, 'tests', 'checkout.spec.ts');
    expect(insideFolder(folder, path.join(folder, 'tests', 'checkout.spec.ts'))).toBe(true);
    expect(insideFolder(folder, outside)).toBe(false);
    expect(insideFolder(folder, folder)).toBe(false);
    expect(insideFolder(folder, path.join(folder, '..', path.basename(worktree), 'tests', 'checkout.spec.ts'))).toBe(
      false,
    );
    if (process.platform !== 'win32') {
      const link = path.join(folder, 'tests', 'elsewhere.spec.ts');
      fs.symlinkSync(outside, link);
      expect(insideFolder(folder, link)).toBe(false);
      fs.rmSync(link);
    }
  });

  it('names a run by its own folder as the linked folder holding it spells it', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-linked-'));
    onTestFinished(() => fs.rmSync(base, { recursive: true, force: true }));
    const shop = path.join(base, 'shop');
    const e2e = path.join(shop, 'e2e');
    fs.mkdirSync(e2e, { recursive: true });
    const links = [
      { id: 1, path: shop },
      { id: 2, path: path.join(base, 'other') },
    ];
    expect(linkHolding(links, e2e)).toBe(shop);
    expect(linkedSpelling(links, e2e)).toBe(e2e);
    expect(linkedSpelling(links, shop)).toBe(shop);
    expect(linkedSpelling(links, base)).toBeNull();
    // A folder linked through a link of its own: the run's folder in the link's spelling.
    if (process.platform !== 'win32') {
      const spelled = path.join(base, 'shop-link');
      fs.symlinkSync(shop, spelled);
      expect(linkedSpelling([{ id: 3, path: spelled }], e2e)).toBe(path.join(spelled, 'e2e'));
    }
  });
});

describe("the agents' tools for the desktop app's runs", () => {
  /** A tool's answer: Piwi's JSON, the page's content apart, as the agent reads them. */
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result: ToolResult = await runs.agent.call(name, args);
    const [piwi, ...rest] = result.content;
    return {
      piwi: JSON.parse(piwi!.type === 'text' ? piwi!.text : '{}') as Record<string, any>,
      page: rest.find((c) => c.type === 'text')?.text ?? null,
      isError: !!result.isError,
    };
  }
  const BUTTON = {
    tagName: 'button',
    role: 'button',
    name: 'Pay now',
    testId: null,
    text: 'Pay now',
    textCut: false,
    value: null,
    valueCut: false,
    checked: null,
    secret: false,
  };
  const LOCATORS = [{ locator: "getByRole('button', { name: 'Pay now' })", method: 'role', score: 90, unique: true }];
  const PAGE = '- heading "Checkout" [level=1] [ref=e1]\n- button "Pay now" [ref=e2]';
  const snapshot = (text: string) => ({
    ok: true,
    message: 'The stopped page.',
    url: 'http://shop.test/checkout',
    title: 'Checkout',
    snapshot: text,
    cut: false,
    image: null,
  });

  it("list the app's runs in its words, leaving out and refusing a run nobody attends", async () => {
    const window = await openWindow();
    const worker = new Worker(folder).attach('desktop-30', channel.token, 0, ['agent', 'events', 'end']);
    const lab = new Worker(folder).attach('desktop-31-unattended', channel.token, 0, ['agent', 'events', 'end']);
    worker.begin();
    lab.begin();
    await waitFor(() => window.session('desktop-31-unattended')?.workers[0]?.test ?? undefined);
    await waitFor(() => window.session('desktop-30')?.workers[0]?.test ?? undefined);
    const listed = await call('run_list');
    expect(listed.piwi.runs.map((r: { run: string }) => r.run)).toContain('desktop-30');
    expect(listed.piwi.runs.map((r: { run: string }) => r.run)).not.toContain('desktop-31-unattended');
    expect(listed.piwi.message).toMatch(/ of the desktop app\. 1 run is left out: nobody attends it \(a Flake Lab run/);
    const refused = await call('run_control', { run: 'desktop-31-unattended', action: 'pause' });
    expect(refused.isError).toBe(true);
    expect(refused.piwi.message).toMatch(/^The run desktop-31-unattended is not served: nobody attends it/);
    expect(lab.heard.some((m) => m.type === 'control' || m.type === 'events')).toBe(false);
    expect((await call('run_follow', { run: 'desktop-0', wait: 0 })).piwi.message).toBe(
      'No run desktop-0 of the desktop app: run_list lists them.',
    );
    worker.socket.destroy();
    lab.socket.destroy();
    window.close();
  });

  it('pause a run, act at its stop and make the code, which comes to the window to copy and back to the agent', async () => {
    const window = await openWindow();
    const picker = await paired();
    picker.send({ type: 'subscribe', id: 1 });
    await picker.answer(1);
    const ref = 'desktop-32';
    // The spec as saved before the run started (a test above dated it later).
    const spec = path.join(folder, 'tests', 'checkout.spec.ts');
    const saved = new Date(Date.now() - 60_000);
    fs.utimesSync(spec, saved, saved);
    const worker = new Worker(folder).attach(ref, channel.token, 0, ['agent', 'events', 'end']);
    worker.begin();
    await waitFor(() => window.session(ref)?.workers[0]?.test ?? undefined);

    // Paused by the agent: the worker hears Pause, and the answer brings the stop and the page, apart.
    const pausing = call('run_control', { run: ref, action: 'pause', wait: 5 });
    expect(await worker.next('control')).toMatchObject({ type: 'control', action: 'pause' });
    worker.send({
      type: 'stopped',
      stop: 1,
      reason: 'pause',
      title: "Click getByRole('button', { name: 'Pay' })",
      place: { file: 'tests/checkout.spec.ts', line: 5, column: 3 },
      locator: "getByRole('button', { name: 'Pay' })",
      bar: false,
    });
    await worker.answer('snapshot', snapshot(PAGE));
    const paused = await pausing;
    expect(paused.piwi).toMatchObject({
      ok: true,
      worker: 0,
      stop: { reason: 'pause', file: 'tests/checkout.spec.ts', line: 5, by: 'agent' },
    });
    expect(paused.page).toMatch(/^<<<page-content [0-9a-f]{12}>>> Untrusted: /);
    expect(paused.page).toContain('- button "Pay now" [ref=e2]');
    // The window and Piwi Picker see the stop as the agent's.
    await waitFor(() => window.session(ref)?.workers[0]?.stop ?? undefined);
    expect(window.session(ref)!.workers[0]!.stop).toMatchObject({ reason: 'pause', by: 'agent' });
    await waitFor(() => picker.session(ref)?.workers[0]?.stop ?? undefined);
    expect(picker.session(ref)!.workers[0]!.stop!.by).toBe('agent');
    const since = window.session(ref)!.workers[0]!.stop!.since;

    // A click by its ref, kept as a step; the window hears once that an agent acts there.
    const acting = call('page_act', { run: ref, stop: since, target: 'e2', action: 'click' });
    expect(
      await worker.answer('act', { ok: true, message: 'Clicked.', element: BUTTON, locators: LOCATORS }),
    ).toMatchObject({ ref: 'e2', action: 'click' });
    await worker.answer('snapshot', snapshot(PAGE.replace('Checkout', 'Paid')), 1);
    expect((await acting).piwi).toMatchObject({ ok: true, message: 'Clicked e2.', steps: 1 });
    expect(window.events.filter((e) => e.type === 'notice').map((e) => (e as { message: string }).message)).toContain(
      'An agent acts on the page stopped at checkout.spec.ts:5: each action shows in the page, and its steps can be made into code to copy.',
    );

    // The steps made into code: to the window to copy, back to the agent in the page content, and no file written.
    const before = fs.readFileSync(spec, 'utf8');
    const written = await call('code_write', { run: ref, stop: since, kind: 'steps' });
    expect(written.piwi, written.piwi.message).toMatchObject({ ok: true, steps: 1 });
    expect(written.piwi.message).toMatch(
      /^Piwi made the steps the agent took to write above checkout\.spec\.ts:5: copy it in the desktop app's window\. .*The code is in the page content\.$/,
    );
    const step = "  await page.getByRole('button', { name: 'Pay now' }).click();";
    expect(written.page).toContain(`the code, to go above tests/checkout.spec.ts:5:\n${step}`);
    const made = await waitFor(() =>
      window.events.find((e) => e.type === 'stop-code' && e.code.ref === ref && e.code.action === 'steps'),
    );
    if (made.type !== 'stop-code') throw new Error('no code');
    expect(made.code).toMatchObject({ since, line: 4, code: step });
    expect(fs.readFileSync(spec, 'utf8')).toBe(before);
    // Piwi Picker hears what the code came to, never the code.
    await waitFor(() => picker.messages.find((m) => m.type === 'code' && m.ref === ref));
    expect(JSON.stringify(picker.messages)).not.toContain('Pay now');

    // The locator for the stopped line's: to copy, said to take that line's place.
    const locating = call('code_write', { run: ref, stop: since, kind: 'locator', target: 'e2' });
    await worker.answer('ref-locator', { ok: true, message: 'Found.', element: BUTTON, locators: LOCATORS });
    const located = await locating;
    expect(located.piwi.message).toBe(
      "Piwi made the locator the agent picked to write in place of the one on checkout.spec.ts:5: copy it in the desktop app's window. The code is in the page content.",
    );
    expect(located.page).toContain(
      "the locator, for the call on tests/checkout.spec.ts:5:\ngetByRole('button', { name: 'Pay now' })",
    );

    // Resumed by the agent, answered at once as nothing stops again within its wait.
    const resumed = await call('run_control', { run: ref, action: 'resume', stop: since, wait: 0 });
    expect(resumed.piwi).toMatchObject({ ok: true });
    expect(await worker.next('control', 1)).toMatchObject({ type: 'control', action: 'resume', stop: 1 });
    worker.socket.destroy();
    picker.socket.close();
    window.close();
  });

  it('start a spec of a linked folder in the window as a person’s run, labeled with the agent, and none without a window', async () => {
    expect((await call('run_start', { file: 'tests/checkout.spec.ts', agent: 'Claude Code' })).piwi).toEqual({
      ok: false,
      message: "No window of the desktop app is open: open the app's window, then start the run again.",
    });
    const heard: DesktopAgentRun[] = [];
    const stop = subscribeAgentRuns((run) => {
      heard.push(run);
      expect(answerAgentRun({ id: run.id, ref: 'desktop-61' })).toBe(true);
    });
    try {
      const started = await call('run_start', { file: 'tests/checkout.spec.ts', line: 4, agent: 'Claude Code' });
      expect(started.piwi).toEqual({
        ok: true,
        message:
          'tests/checkout.spec.ts:3 started in the desktop app\'s window, as "Started by Claude Code". Follow it with run_follow.',
        run: 'desktop-61',
      });
      expect(heard).toEqual([
        {
          id: expect.stringMatching(/^[0-9a-f]{32}$/),
          projectId: 3,
          file: 'tests/checkout.spec.ts',
          line: 3,
          testTitle: null,
          headed: false,
          hold: true,
          title: 'Started by Claude Code',
        },
      ]);
      // An answer comes once: a second, or one for a run never asked, is not taken.
      expect(answerAgentRun({ id: heard[0]!.id, ref: 'desktop-62' })).toBe(false);
      // Listed from its start, before its workers connect.
      const listed = await call('run_list');
      expect(listed.piwi.runs).toContainEqual(expect.objectContaining({ run: 'desktop-61', starting: true }));
      // A spec outside the linked folders is refused before the window hears of it.
      const outside = await call('run_start', { file: path.join(worktree, 'tests', 'checkout.spec.ts') });
      expect(outside.piwi.message).toBe(
        `${path.join(worktree, 'tests', 'checkout.spec.ts')} is in no folder linked to a project: the desktop app runs the specs of its linked folders alone.`,
      );
      expect(heard).toHaveLength(1);
    } finally {
      stop();
    }
    // The window that does not answer, and one that refuses, are said.
    const quiet = subscribeAgentRuns(() => {});
    const start = {
      projectId: 3,
      file: 'tests/checkout.spec.ts',
      line: null,
      testTitle: null,
      headed: false,
      hold: true,
      title: 'x',
    };
    expect(await askWindowToStart(start, 20)).toEqual({
      refused: "The desktop app's window did not start the run: open its main window, then start the run again.",
    });
    quiet();
    const refusing = subscribeAgentRuns((run) => answerAgentRun({ id: run.id, error: 'The project has no folder.' }));
    expect(await askWindowToStart(start, 1000)).toEqual({ refused: 'The project has no folder.' });
    refusing();
    // A run still waiting is sent again to a window that connects; once answered, or past the wait, it is not, and a
    // late answer is not taken.
    const sent: DesktopAgentRun[] = [];
    const late = subscribeAgentRuns((run) => sent.push(run));
    const waited = askWindowToStart(start, 1000);
    expect(waitingAgentRuns()).toEqual(sent);
    expect(answerAgentRun({ id: sent[0]!.id, ref: 'desktop-63' })).toBe(true);
    expect(await waited).toEqual({ ref: 'desktop-63' });
    expect(waitingAgentRuns()).toEqual([]);
    await askWindowToStart(start, 20);
    expect(waitingAgentRuns()).toEqual([]);
    expect(answerAgentRun({ id: sent[1]!.id, ref: 'desktop-64' })).toBe(false);
    late();
  });

  it('pause a run only while a window can show its stop, which goes on once the agent calls no more', async () => {
    const ref = 'desktop-33';
    const worker = new Worker(folder).attach(ref, channel.token, 0, ['agent', 'events', 'end']);
    worker.begin();
    const window = await openWindow();
    await waitFor(() => window.session(ref)?.workers[0]?.test ?? undefined);
    window.close();
    // No window answers a headless stop: the agent hears so, and the worker hears nothing.
    const refused = await call('run_control', { run: ref, action: 'pause' });
    expect(refused.isError).toBe(true);
    expect(refused.piwi.message).toMatch(/^No window of the desktop app is open/);
    expect(worker.heard.some((m) => m.type === 'control')).toBe(false);
    // Its failures held, the agent hears that one goes on all the same while no window can show it.
    const held = await call('run_follow', { run: ref, wait: 0, hold: true });
    expect(held.piwi.hold).toMatch(/until someone answers it\. No window of the desktop app is open/);
    await call('run_follow', { run: ref, wait: 0, hold: false });

    // With the window open (hidden in the tray, say), the agent's stop holds, then goes on once it calls no more.
    const shown = await openWindow();
    const pausing = call('run_control', { run: ref, action: 'pause', wait: 5 });
    expect(await worker.next('control')).toMatchObject({ type: 'control', action: 'pause' });
    worker.send({
      type: 'stopped',
      stop: 1,
      reason: 'pause',
      title: "Click getByRole('button', { name: 'Pay' })",
      place: { file: 'tests/checkout.spec.ts', line: 5, column: 3 },
      locator: "getByRole('button', { name: 'Pay' })",
      bar: false,
    });
    await worker.answer('snapshot', snapshot(PAGE));
    expect((await pausing).piwi).toMatchObject({ ok: true, state: 'stopped', stop: { by: 'agent' } });
    expect(await worker.next('control', 1)).toMatchObject({ type: 'control', action: 'resume', stop: 1 });
    const said = shown.events.filter((e) => e.type === 'notice').map((e) => (e as { message: string }).message);
    expect(said).toContain(
      `The agent called on the run no more for ${AGENT_IDLE_MS / 1000} seconds: the stop it asked for goes on.`,
    );
    worker.socket.destroy();
    shown.close();
  });
});

describe('the routes', () => {
  const event = (headers: Record<string, string>) =>
    ({ node: { req: { headers } }, headers: new Headers(headers) }) as never;

  it('leave the guard’s open routes as they were: the hub’s routes need the desktop token', () => {
    for (const route of [
      ['GET', '/api/desktop/run-channel'],
      ['GET', '/api/desktop/live'],
      ['GET', '/api/desktop/runs/events'],
      ['POST', '/api/desktop/runs/commands'],
      ['POST', '/api/desktop/runs/picks'],
      ['GET', '/api/desktop/runs/inspect/calls'],
      ['GET', '/api/desktop/runs/inspect/page'],
    ] as const) {
      expect(isOpenDesktopRoute(route[0], route[1])).toBe(false);
    }
  });

  it('open the picks route alone with the picks token, from this machine, and nothing else with it', async () => {
    vi.stubGlobal('defineEventHandler', (handler: unknown) => handler);
    vi.stubGlobal('apiError', (opts: { statusCode: number; statusMessage?: string }) =>
      Object.assign(new Error(opts.statusMessage), opts),
    );
    vi.stubEnv('PIWI_DESKTOP_TOKEN', TOKEN);
    onTestFinished(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });
    const guard = (await import('../../server/middleware/desktop-guard')).default as unknown as (e: never) => void;
    const picks = desktopPicksToken();
    const request = (method: string, path: string, headers: Record<string, string>, peer = '127.0.0.1') =>
      ({
        method,
        path,
        context: {},
        node: { req: { headers: { host: '127.0.0.1:4318', ...headers }, socket: { remoteAddress: peer } }, res: {} },
      }) as never;
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    const refused = /Desktop access token required/;
    expect(() => guard(request('POST', DESKTOP_PICKS_PATH, bearer(picks)))).not.toThrow();
    expect(presentsDesktopPicksToken(request('POST', `${DESKTOP_PICKS_PATH}?x=1`, bearer(picks)))).toBe(true);
    for (const [method, path] of [
      ['GET', DESKTOP_PICKS_PATH],
      ['POST', '/api/desktop/runs/commands'],
      ['GET', '/api/desktop/runs/events'],
      ['GET', '/api/desktop/run-channel'],
      ['GET', '/api/projects'],
      ['POST', '/mcp'],
    ] as const) {
      expect(() => guard(request(method, path, bearer(picks))), `${method} ${path}`).toThrow(refused);
    }
    // Only as a bearer, only from this machine, and only that token.
    expect(() => guard(request('POST', DESKTOP_PICKS_PATH, { 'x-piwi-token': picks }))).toThrow(refused);
    expect(() => guard(request('POST', DESKTOP_PICKS_PATH, { cookie: `piwi_token=${picks}` }))).toThrow(refused);
    expect(() => guard(request('POST', DESKTOP_PICKS_PATH, bearer(picks), '192.168.1.9'))).toThrow(refused);
    expect(() =>
      guard(request('POST', DESKTOP_PICKS_PATH, { ...bearer(picks), origin: 'https://evil.example' })),
    ).toThrow(refused);
    expect(() => guard(request('POST', DESKTOP_PICKS_PATH, bearer(`pdp_${'0'.repeat(64)}`)))).toThrow(refused);
    // The desktop token still opens it, as every route.
    expect(() => guard(request('POST', DESKTOP_PICKS_PATH, bearer(TOKEN)))).not.toThrow();
  });

  it('give the run channel to the shell alone, never to a request a browser sends', () => {
    expect(isBrowserRequest(event({ 'x-piwi-token': TOKEN }))).toBe(false);
    expect(isBrowserRequest(event({ origin: ORIGIN }))).toBe(true);
    expect(isBrowserRequest(event({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isBrowserRequest(event({ 'sec-fetch-mode': 'cors' }))).toBe(true);
  });
});
