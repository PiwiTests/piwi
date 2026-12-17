import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { DESKTOP_RUN_SOCKET_PATH } from '#shared/desktop-runs';
import {
  listenForRunSockets,
  serverOfRequest,
  type DesktopRunSocketOptions,
} from '../../server/utils/desktop-run-socket';

/** The desktop server's listener for the windows' WebSockets to the runs' hub, on a real HTTP server. */

const TOKEN = `pd_${'d'.repeat(64)}`;

interface Window {
  closed: boolean;
}

/** A hub that says hello to each window it opens. */
function fakeHub() {
  const windows: Window[] = [];
  const hub = {
    async openWindow(sink: { send(payload: unknown): void }) {
      const window: Window = { closed: false };
      windows.push(window);
      sink.send({ type: 'hello', viewer: `w${windows.length}` });
      return {
        viewer: `w${windows.length}`,
        close: () => {
          window.closed = true;
        },
      };
    },
    async command() {
      return null;
    },
  };
  return { hub: hub as never, windows };
}

let server: http.Server | null = null;

async function listen(options: Partial<DesktopRunSocketOptions> = {}): Promise<number> {
  server = http.createServer((_request, response) => response.end('plain'));
  listenForRunSockets(server, { token: TOKEN, signIn: () => false, runs: async () => null, ...options });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
  server = null;
});

function open(port: number, options: { path?: string; origin?: string; token?: string | null } = {}): WebSocket {
  const token = options.token === undefined ? TOKEN : options.token;
  return new WebSocket(`ws://127.0.0.1:${port}${options.path ?? DESKTOP_RUN_SOCKET_PATH}`, {
    origin: options.origin ?? `http://127.0.0.1:${port}`,
    headers: token ? { cookie: `piwi_token=${token}` } : {},
  });
}

/** The status a refused or unanswered upgrade gets. */
function statusOf(socket: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
    socket.once('open', () => reject(new Error('opened')));
    socket.once('error', () => {});
  });
}

function closeOf(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => socket.once('close', (code, reason) => resolve({ code, reason: String(reason) })));
}

async function waitFor<T>(read: () => T | undefined | null | false, ms = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('a window’s WebSocket to the runs’ hub', () => {
  test('serves the stream, binary, to a page of its own origin with the token, and closes the window with it', async () => {
    const { hub, windows } = fakeHub();
    const port = await listen({ runs: async () => hub });
    const socket = open(port);
    const message = await new Promise<{ data: Buffer; binary: boolean }>((resolve) =>
      socket.once('message', (data, binary) => resolve({ data: data as Buffer, binary })),
    );
    expect(message.binary).toBe(true);
    expect(String(message.data)).toBe(`${JSON.stringify({ type: 'hello', viewer: 'w1' })}\n`);
    socket.close();
    await waitFor(() => windows[0]?.closed);
  });

  test('refuses another origin, no token and sign-in before it upgrades', async () => {
    let signIn = false;
    const port = await listen({ signIn: () => signIn, runs: async () => fakeHub().hub });
    expect(await statusOf(open(port, { origin: 'http://127.0.0.1:1' }))).toBe(403);
    expect(await statusOf(open(port, { token: null }))).toBe(401);
    expect(await statusOf(open(port, { token: `pd_${'e'.repeat(64)}` }))).toBe(401);
    signIn = true;
    expect(await statusOf(open(port))).toBe(403);
  });

  test('serves any other path as a plain request, whatever it asks to upgrade to', async () => {
    const port = await listen();
    expect(await statusOf(open(port, { path: '/api/projects' }))).toBe(200);
    const h2c = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.get(
        {
          host: '127.0.0.1',
          port,
          path: '/api/health',
          headers: { connection: 'Upgrade, HTTP2-Settings', upgrade: 'h2c' },
        },
        (response) => {
          let body = '';
          response.on('data', (chunk) => (body += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.on('upgrade', () => reject(new Error('upgraded')));
      request.on('error', reject);
    });
    expect(h2c).toEqual({ status: 200, body: 'plain' });
  });

  test('closes with 4503 while the hub does not listen', async () => {
    const port = await listen({ runs: () => null });
    expect(await closeOf(open(port))).toEqual({ code: 4503, reason: 'The runs’ hub is not listening' });
  });

  test('opens no window for a socket that closed before the hub answered', async () => {
    const { hub, windows } = fakeHub();
    let answer: (value: unknown) => void = () => {};
    const asked = new Promise((resolve) => (answer = resolve));
    let calls = 0;
    const port = await listen({
      runs: () => {
        calls += 1;
        return asked.then(() => hub);
      },
    });
    const socket = open(port);
    await new Promise((resolve) => socket.once('open', resolve));
    await waitFor(() => calls === 1);
    const closed = closeOf(socket);
    socket.close();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer(undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(windows).toEqual([]);
  });

  test('closes a socket that sends more than a small message, and keeps serving', async () => {
    const { hub, windows } = fakeHub();
    const port = await listen({ runs: async () => hub });
    const socket = open(port);
    await new Promise((resolve) => socket.once('message', resolve));
    const closed = closeOf(socket);
    socket.send(Buffer.alloc(64 * 1024));
    expect((await closed).code).toBe(1009);
    await waitFor(() => windows[0]?.closed);
    const again = open(port);
    await new Promise((resolve) => again.once('message', resolve));
    again.close();
  });
});

describe('Nitro’s own WebSockets', () => {
  test('stay off, as they take an upgrade on every path of every build', () => {
    const config = readFileSync(new URL('../../nuxt.config.ts', import.meta.url), 'utf8');
    expect(config).not.toMatch(/\bwebsocket\s*:/);
  });
});

describe('serverOfRequest', () => {
  test('names the server a request reached, and none for a request no server accepted', async () => {
    let seen: http.Server | null = null;
    server = http.createServer((request, response) => {
      seen = serverOfRequest(request);
      response.end();
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await fetch(`http://127.0.0.1:${port}/`);
    expect(seen).toBe(server);
    expect(serverOfRequest({ socket: {} } as http.IncomingMessage)).toBeNull();
  });
});
