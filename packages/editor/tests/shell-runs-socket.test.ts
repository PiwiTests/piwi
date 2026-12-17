import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { runChannelReader } from '@piwitests/core/run-channel';
import type { DesktopRunSink, RunWindows } from '../src/hub-windows';
import { ShellRuns, type ShellRunsWords } from '../src/shell-runs';
import type { DesktopRunEvent } from '../src/shell-run-events';
import { RUN_SOCKET_REFUSED, runSocketRefusal, serveRunSocket, type RunSocket } from '../src/shell-runs-socket';

/** A window's stream of a desktop shell's run hub on a WebSocket, as the desktop app's windows read it. */

const TOKEN = `pd_${'d'.repeat(64)}`;

const WORDS: ShellRunsWords = {
  host: 'the test host',
  surfaces: "the test host's window",
  client: 'Test host',
  presence: { kind: 'desktop', name: 'the test host' },
  declined: { record: 'Record writes into an editor, and the test host has none.' },
  picked: (locator) => `${locator}: copy it in the test host's window.`,
  codeSent: (what, at) => `Piwi made ${what} to write ${at}: copy it in the test host's window.`,
  outside: (file) => `${file} is not in a linked folder.`,
  noWindowToStop: "The test host's window is closed.",
  stopping: 'The test host stops the run.',
  closing: 'The test host stopped.',
  log: '[test-runs]',
};

async function waitFor<T>(read: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('runSocketRefusal', () => {
  const request = (headers: Record<string, string>) => ({
    headers,
    cookies: headers.cookie ? { piwi_token: headers.cookie } : {},
  });

  test('accepts a page of its own loopback origin that presents the token', () => {
    expect(
      runSocketRefusal(request({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', cookie: TOKEN }), TOKEN),
    ).toBeNull();
    expect(
      runSocketRefusal(request({ host: 'LOCALHOST:3000', origin: 'http://localhost:3000', cookie: TOKEN }), TOKEN),
    ).toBeNull();
  });

  test('refuses another origin, a host off this machine and an upgrade with no origin, before the token', () => {
    const refused: Record<string, string>[] = [
      { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3001' },
      { host: '127.0.0.1:3000', origin: 'https://evil.example' },
      { host: 'evil.example:3000', origin: 'http://evil.example:3000' },
      { host: '127.0.0.1:3000', origin: 'chrome-extension://abc' },
      { host: '127.0.0.1:3000', origin: 'null' },
      { host: '127.0.0.1:3000' },
    ];
    for (const headers of refused) {
      expect(runSocketRefusal(request({ ...headers, cookie: TOKEN }), TOKEN)).toBe(403);
    }
  });

  test('refuses its own origin without the token', () => {
    expect(runSocketRefusal(request({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' }), TOKEN)).toBe(401);
    expect(
      runSocketRefusal(request({ host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000', cookie: 'pd_wrong' }), TOKEN),
    ).toBe(401);
  });
});

describe('serveRunSocket on a WebSocket', () => {
  let folder: string;
  let runs: ShellRuns | null;
  let served: RunWindows | null;
  let closedWindows: number;
  let server: http.Server;
  let wss: WebSocketServer;
  let url: string;

  beforeEach(async () => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-shell-runs-socket-')));
    runs = await ShellRuns.start({
      token: TOKEN,
      version: '1.2.3',
      folders: () => [{ id: 7, path: folder }],
      words: WORDS,
      folderPrefix: 'piwi-test-shell-run-',
      projectName: async () => 'Checkout',
    });
    closedWindows = 0;
    const hub = runs;
    served = {
      openWindow: async (sink) => {
        const opened = await hub.openWindow(sink);
        return (
          opened && {
            viewer: opened.viewer,
            close: () => {
              closedWindows += 1;
              opened.close();
            },
          }
        );
      },
      command: (body) => hub.command(body),
    };
    server = http.createServer();
    wss = new WebSocketServer({ server });
    wss.on('connection', (ws) => {
      const stream = serveRunSocket(
        {
          send: (data) => ws.send(data),
          buffered: () => ws.bufferedAmount,
          close: (code, reason) => ws.close(code, reason),
          terminate: () => ws.terminate(),
        },
        served,
      );
      ws.on('close', () => stream.left());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    runs?.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    fs.rmSync(folder, { recursive: true, force: true });
  });

  function open(): { socket: WebSocket; heard: DesktopRunEvent[]; closed: Promise<{ code: number; reason: string }> } {
    const socket = new WebSocket(url);
    const heard: DesktopRunEvent[] = [];
    const read = runChannelReader(
      (text) => heard.push(JSON.parse(text) as DesktopRunEvent),
      (header, data) => heard.push({ ...header, data } as unknown as DesktopRunEvent),
      () => socket.terminate(),
    );
    socket.on('message', (data: Buffer, binary: boolean) => {
      expect(binary).toBe(true);
      read(new Uint8Array(data));
    });
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })),
    );
    return { socket, heard, closed };
  }

  test('sends the window its id first, then that every run was listed, each a binary line of JSON', async () => {
    const { heard } = open();
    await waitFor(() => heard.some((event) => event.type === 'listed'));
    expect(heard[0]).toMatchObject({ type: 'hello', viewer: expect.stringMatching(/^[0-9a-f]{32}$/) });
  });

  test('closes the window as its socket closes', async () => {
    const { socket, heard } = open();
    await waitFor(() => heard.some((event) => event.type === 'listed'));
    socket.close();
    await waitFor(() => closedWindows === 1);
  });

  test('closes the socket with the refusal’s status while the hub is not open', async () => {
    served = null;
    const { closed } = open();
    expect(await closed).toEqual({ code: RUN_SOCKET_REFUSED + 503, reason: 'The runs’ hub is not listening' });
  });
});

describe('serveRunSocket as the hub lets a window go', () => {
  function fakeSocket(buffered: number): RunSocket & { calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      send: () => calls.push('send'),
      buffered: () => buffered,
      close: (code) => calls.push(`close ${code}`),
      terminate: () => calls.push('terminate'),
    };
  }

  function fakeWindows(): RunWindows & { sink: () => DesktopRunSink; closed: () => number } {
    let sink: DesktopRunSink | null = null;
    let closed = 0;
    return {
      sink: () => sink!,
      closed: () => closed,
      openWindow: async (opened) => {
        sink = opened;
        return {
          viewer: 'a'.repeat(32),
          close: () => {
            closed += 1;
            opened.close();
          },
        };
      },
      command: async () => null,
    };
  }

  test('closes a socket that sent everything, and cuts one that holds what the window left unread', async () => {
    for (const [buffered, ending] of [
      [0, 'close 1000'],
      [64, 'terminate'],
    ] as const) {
      const socket = fakeSocket(buffered);
      const windows = fakeWindows();
      const stream = serveRunSocket(socket, windows);
      await waitFor(() => windows.sink());
      windows.sink().close();
      expect(socket.calls).toEqual([ending]);
      // The socket's own close that follows asks nothing more.
      stream.left();
      windows.sink().send({ type: 'listed' } as DesktopRunEvent);
      expect(socket.calls).toEqual([ending]);
    }
  });

  test('closes the window that opens after its socket closed', async () => {
    const socket = fakeSocket(0);
    const windows = fakeWindows();
    const stream = serveRunSocket(socket, windows);
    stream.left();
    await waitFor(() => windows.closed() === 1);
    expect(socket.calls).toEqual([]);
  });
});
