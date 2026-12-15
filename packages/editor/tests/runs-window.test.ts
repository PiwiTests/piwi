/**
 * The Runs window the hub serves on its own port: the page's files, the window's stream and its commands behind the
 * hub's token, from the page's own origin, which the page's address hands it as a pass traded once; a hub of its own,
 * its sessions faked, and requests sent as a browser sends them (`Host`, `Origin`, `Authorization`).
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { RUNS_PAGE_PASS_MS, parseHubMessage, type HubMessage } from '@piwitests/core/run-hub';
import type { RunSession } from '../src/protocol';
import { HubWindows } from '../src/hub-windows';
import { hubFeatures, RunHub } from '../src/run-hub';
import type { RunSessions } from '../src/run-sessions';
import {
  RunsWindowPasses,
  runsWindowFile,
  runsWindowRoot,
  runsWindowUrl,
  serveRunsWindow,
} from '../src/runs-window-http';

let dir = '';
let root = '';
let hub: RunHub;
let pageRoot: string | null = null;
let clock = 0;
const passes = new RunsWindowPasses(() => clock);
/** Whether each request the page's routes answered came through a forwarded port, in order. */
const forwardedSeen: boolean[] = [];

beforeAll(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-runs-window-')));
  root = path.join(dir, 'runs-window');
  fs.mkdirSync(path.join(root, '_nuxt'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>Runs</title>');
  fs.writeFileSync(path.join(root, '_nuxt', 'app.js'), 'export {};');
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'not for the page');
  pageRoot = root;
  const session: RunSession = { ref: 'ed-1', root: '/work/shop', workers: [], ended: false };
  const sessions = {
    current: () => [session],
    intentsOf: () => [],
    stopIntentsOf: () => [],
    presenceFor: () => null,
    startedOf: () => null,
    attemptsOf: () => [],
    presentOn: () => undefined,
    unwatchAll: () => {},
  } as unknown as RunSessions;
  let opened: RunHub | null = null;
  const windows = new HubWindows({ hub: () => opened, sessions, who: { kind: 'editor', name: 'the Runs window' } });
  opened = await RunHub.open({
    sessions,
    actions: {
      action: async () => ({ ok: false, message: 'No action here.' }),
      requests: async () => ({ ok: false, message: 'No request here.', requests: [] }),
    },
    runInfo: () => ({ command: null, label: null, project: null }),
    welcome: () => ({ pid: process.pid, version: '0.60.0', client: null, roots: [] }),
    surfacesChanged: () => {},
    serve: (req, res, forwarded) => {
      forwardedSeen.push(forwarded);
      return serveRunsWindow(req, res, forwarded, { token: opened?.token ?? '', passes, windows, root: pageRoot });
    },
    runsPagePass: () => (pageRoot ? passes.give() : null),
  });
  hub = opened!;
});

afterAll(() => {
  hub?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A request to the hub's port as a browser sends it, read whole, or its first `lines` lines of a stream. */
function request(
  method: string,
  pathname: string,
  headers: Record<string, string> = {},
  body?: string,
  lines?: number,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: hub.port,
        method,
        path: pathname,
        headers: { host: `127.0.0.1:${hub.port}`, ...headers },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          text += chunk;
          if (lines && text.split('\n').filter(Boolean).length >= lines) {
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text });
            req.destroy();
          }
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const bearer = () => ({ authorization: `Bearer ${hub.token}` });

describe('the page', () => {
  test('serves the page, its scripts, and the page for a path of its own', async () => {
    const page = await request('GET', '/runs/');
    expect(page.status).toBe(200);
    expect(page.body).toContain('<title>Runs</title>');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect((await request('GET', '/runs')).headers.location).toBe('/runs/');
    const script = await request('GET', '/runs/_nuxt/app.js');
    expect(script.headers['content-type']).toContain('text/javascript');
    expect(script.headers['cache-control']).toContain('immutable');
    expect((await request('GET', '/runs/some/view')).body).toContain('<title>Runs</title>');
    expect((await request('GET', '/runs/_nuxt/missing.js')).status).toBe(404);
  });

  test('never serves a file outside its folder, nor the page for a route of an API', async () => {
    expect((await request('GET', '/runs/../secret.txt')).status).toBe(404);
    expect((await request('GET', '/runs/%2e%2e/secret.txt')).status).toBe(404);
    expect(runsWindowFile(root, '/runs/../secret.txt')).toBeNull();
    expect(runsWindowFile(root, '/runs/%00')).toBeNull();
    expect(runsWindowFile(root, '/runs/api/desktop/runs/commands')).toBeNull();
    expect(runsWindowFile(root, '/runs/_nuxt/gone')).toBeNull();
    expect(runsWindowFile(root, '/runs/a-page')).toBe(path.join(root, 'index.html'));
  });

  test('says in its features that it serves the page, only where it does', () => {
    const sessions = { opensTraces: false, showsPerson: false } as unknown as RunSessions;
    expect(hubFeatures({ sessions, servesRunsWindow: () => true })).toContain('runs-window');
    expect(hubFeatures({ sessions, servesRunsWindow: () => false })).not.toContain('runs-window');
    expect(hubFeatures({ sessions })).not.toContain('runs-window');
  });

  test('refuses another name for this machine on every route, and answers 426 for anything else', async () => {
    const elsewhere = { host: `piwi.example:${hub.port}` };
    expect((await request('GET', '/runs/', elsewhere)).status).toBe(403);
    expect((await request('GET', '/api/desktop/runs/events', { ...elsewhere, ...bearer() })).status).toBe(403);
    const json = { ...elsewhere, ...bearer(), 'content-type': 'application/json' };
    expect((await request('POST', '/api/desktop/runs/commands', json, '{}')).status).toBe(403);
    expect((await request('POST', '/api/runs-window/pass', json, '{}')).status).toBe(403);
    expect((await request('GET', '/elsewhere')).status).toBe(426);
  });

  test('sends its address without the slash to the page, the run to show first kept', async () => {
    const moved = await request('GET', '/runs?ref=ed-1');
    expect(moved.status).toBe(308);
    expect(moved.headers.location).toBe('/runs/?ref=ed-1');
  });

  test('hears whether a request came through a forwarded port', async () => {
    forwardedSeen.length = 0;
    await request('GET', '/runs/');
    expect(forwardedSeen).toEqual([false]);
  });

  test('says so in a build without the page', async () => {
    pageRoot = null;
    try {
      const page = await request('GET', '/runs/');
      expect(page.status).toBe(404);
      expect(page.body).toContain('no Runs window');
    } finally {
      pageRoot = root;
    }
    expect(runsWindowRoot(dir)).toBe(root);
    expect(runsWindowRoot(root)).toBeNull();
  });

  test('puts a pass in the fragment of its address, never the token', () => {
    expect(runsWindowUrl('http://127.0.0.1:4000/', 'a+b', 'ed-1')).toBe(
      'http://127.0.0.1:4000/runs/?ref=ed-1#pass=a%2Bb',
    );
    expect(runsWindowUrl('http://127.0.0.1:4000', 'pass')).toBe('http://127.0.0.1:4000/runs/#pass=pass');
  });
});

describe('the pass to the page', () => {
  const trade = (pass: unknown, origin = `http://127.0.0.1:${hub.port}`) =>
    request('POST', '/api/runs-window/pass', { origin, 'content-type': 'application/json' }, JSON.stringify({ pass }));

  test('is traded once for the hub’s token, from the page’s own origin, within its time', async () => {
    const pass = passes.give();
    expect(pass).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect((await trade(pass, 'http://evil.example')).status).toBe(403);
    const traded = await trade(pass);
    expect(traded.status).toBe(200);
    expect(traded.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(traded.body)).toEqual({ token: hub.token });
    expect((await trade(pass)).status).toBe(401);
    expect((await trade('x'.repeat(32))).status).toBe(401);
    expect((await trade(42)).status).toBe(401);

    const late = passes.give();
    clock += RUNS_PAGE_PASS_MS;
    expect((await trade(late)).status).toBe(401);
  });

  test('keeps the 16 newest passes given, each apart', () => {
    const own = new RunsWindowPasses(() => 0);
    const given = Array.from({ length: 17 }, () => own.give());
    expect(new Set(given).size).toBe(17);
    expect(own.take(given[0]!)).toBe(false);
    expect(own.take(given[16]!)).toBe(true);
    expect(own.take(given[16]!)).toBe(false);
  });

  test('is given to a hub connection that asks with runs-page, while the hub serves the page', async () => {
    const socket = new WebSocket(hub.url, { origin: `chrome-extension://${'a'.repeat(32)}` });
    const heard: HubMessage[] = [];
    socket.on('message', (data) => void heard.push(parseHubMessage(String(data))!));
    const answer = async (id: number) => {
      for (let tries = 0; tries < 200; tries++) {
        const found = heard.find((m) => m?.type === 'answer' && m.id === id);
        if (found) return found as Extract<HubMessage, { type: 'answer' }>;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`no answer ${id}`);
    };
    try {
      await new Promise((resolve) => socket.on('open', resolve));
      socket.send(JSON.stringify({ type: 'hello', token: hub.token }));
      socket.send(JSON.stringify({ type: 'runs-page', id: 1 }));
      const given = await answer(1);
      expect(given).toMatchObject({ ok: true });
      expect(passes.take(given.pass!)).toBe(true);
      pageRoot = null;
      socket.send(JSON.stringify({ type: 'runs-page', id: 2 }));
      expect(await answer(2)).toEqual({ type: 'answer', id: 2, ok: false, message: 'This hub serves no Runs window.' });
    } finally {
      pageRoot = root;
      socket.close();
    }
  });
});

describe('the stream and the commands', () => {
  test('need the hub’s token, from the page’s own origin', async () => {
    expect((await request('GET', '/api/desktop/runs/events')).status).toBe(401);
    expect((await request('GET', '/api/desktop/runs/events', { authorization: 'Bearer nope' })).status).toBe(401);
    const elsewhere = await request('GET', '/api/desktop/runs/events', {
      ...bearer(),
      origin: 'http://evil.example',
    });
    expect(elsewhere.status).toBe(403);
    const posted = await request(
      'POST',
      '/api/desktop/runs/commands',
      { ...bearer(), origin: `http://localhost:${hub.port}`, 'content-type': 'application/json' },
      '{}',
    );
    expect(posted.status).toBe(403);
  });

  test('opens a window’s stream, which names it, lists the runs, and takes its commands', async () => {
    const stream = await request(
      'GET',
      '/api/desktop/runs/events',
      { ...bearer(), origin: `http://127.0.0.1:${hub.port}` },
      undefined,
      3,
    );
    expect(stream.status).toBe(200);
    const heard = stream.body
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; viewer?: string; session?: { ref: string } });
    expect(heard[0]).toMatchObject({ type: 'hello' });
    expect(heard[1]).toMatchObject({ type: 'session', session: { ref: 'ed-1' } });
    expect(heard[2]).toMatchObject({ type: 'listed' });
    // The stream closed with the request: its viewer is gone.
    const command = (body: unknown) =>
      request(
        'POST',
        '/api/desktop/runs/commands',
        { ...bearer(), 'content-type': 'application/json' },
        JSON.stringify(body),
      );
    expect((await command({ viewer: heard[0]!.viewer, id: 2, type: 'subscribe' })).status).toBe(404);
  });

  test('answers a window’s command while its stream is open', async () => {
    const opened = await new Promise<{ viewer: string; close(): void }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: hub.port,
          path: '/api/desktop/runs/events',
          headers: { host: `127.0.0.1:${hub.port}`, ...bearer() },
        },
        (res) => {
          res.setEncoding('utf8');
          res.once('data', (chunk: string) => {
            const hello = JSON.parse(chunk.split('\n')[0]!) as { viewer: string };
            resolve({ viewer: hello.viewer, close: () => req.destroy() });
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    try {
      const post = (body: unknown) =>
        request(
          'POST',
          '/api/desktop/runs/commands',
          { ...bearer(), 'content-type': 'application/json' },
          JSON.stringify(body),
        );
      const refused = await post({ viewer: opened.viewer, id: 2, type: 'nonsense' });
      expect(refused.status).toBe(200);
      expect(JSON.parse(refused.body)).toMatchObject({ type: 'answer', id: 2, ok: false });
      expect((await post({ viewer: opened.viewer, type: 'nonsense' })).status).toBe(400);
    } finally {
      opened.close();
    }
  });
});
