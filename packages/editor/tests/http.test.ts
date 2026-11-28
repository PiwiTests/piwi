import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WIRE_VERSION } from '@piwitests/core/wire-version';
import { hasProxy, instanceFetch, isLoopback, onWireGap, setWireTool } from '../src/http.js';

describe('the requests to an instance', () => {
  test('name a proxy through the environment, upper or lower case', () => {
    expect(hasProxy({})).toBe(false);
    expect(hasProxy({ HTTPS_PROXY: ' ' })).toBe(false);
    expect(hasProxy({ https_proxy: 'http://proxy.corp:3128' })).toBe(true);
    expect(hasProxy({ HTTP_PROXY: 'http://proxy.corp:3128' })).toBe(true);
  });

  test('reach this machine directly', () => {
    for (const url of ['http://localhost:3000', 'http://app.localhost', 'http://127.0.0.1:9', 'http://[::1]:3000/x']) {
      expect(isLoopback(url)).toBe(true);
    }
    for (const url of ['https://piwi.example.com', 'http://10.0.0.4:3000', 'not a url']) {
      expect(isLoopback(url)).toBe(false);
    }
  });

  describe('with a proxy named', () => {
    let proxy: http.Server;
    let proxied: string[] = [];
    let local: http.Server;

    beforeAll(async () => {
      // A proxy that records the address it is asked for, and refuses the tunnel to it.
      proxy = http.createServer((req, res) => {
        proxied.push(req.url ?? '');
        res.statusCode = 403;
        res.end();
      });
      proxy.on('connect', (req: http.IncomingMessage, socket: Socket) => {
        proxied.push(req.url ?? '');
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
      local = http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ via: 'direct' }));
      });
      await Promise.all([proxy, local].map((s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', r))));
    });

    afterAll(async () => {
      await Promise.all([proxy, local].map((s) => new Promise<void>((r) => s.close(() => r()))));
    });

    test('go through it to an instance off this machine, and directly to one on it', async () => {
      proxied = [];
      const env = { HTTP_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` };
      await instanceFetch('http://piwi.example.com/api/projects/menu', {}, env).catch(() => null);
      expect(proxied).toHaveLength(1);
      expect(proxied[0]).toContain('piwi.example.com');
      const on = await instanceFetch(`http://127.0.0.1:${(local.address() as AddressInfo).port}/x`, {}, env);
      expect(await on.json()).toEqual({ via: 'direct' });
      expect(proxied).toHaveLength(1);
    });
  });
});

describe('the wire version', () => {
  /** An instance answering `wire` in its `Piwi-Wire` header, recording the header of each request. */
  async function instance(wire: string | null, status = 200) {
    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers['piwi-wire'] as string | undefined);
      res.writeHead(status, wire ? { 'Piwi-Wire': wire } : {});
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  test('is named on each request, and a gap is told once per instance, from an answer that succeeded', async () => {
    const told: string[] = [];
    onWireGap((warning) => told.push(warning));
    const agreeing = await instance(`${WIRE_VERSION}; min=${WIRE_VERSION}`);
    const failing = await instance(null, 502);
    const unversioned = await instance(null);
    const older = await instance('0; min=0');
    try {
      await instanceFetch(`${agreeing.url}/api/version`, { headers: { 'X-API-Key': 'pd_x' } });
      await instanceFetch(`${failing.url}/api/version`);
      await instanceFetch(`${unversioned.url}/api/version`);
      await instanceFetch(`${older.url}/api/version`);
      await instanceFetch(`${older.url}/api/version`);
      expect(agreeing.seen).toEqual([String(WIRE_VERSION)]);
      expect(told).toEqual([
        `The dashboard at ${older.url} is older than this Piwi editor extension: update the dashboard, or it may not read all of what is sent to it.`,
      ]);
    } finally {
      await Promise.all([agreeing.close(), failing.close(), unversioned.close(), older.close()]);
    }
  });

  test('names the app the service runs in', async () => {
    const told: string[] = [];
    onWireGap((warning) => told.push(warning));
    setWireTool('Piwi Runner');
    const newer = await instance(`${WIRE_VERSION + 2}; min=${WIRE_VERSION + 1}`);
    try {
      await instanceFetch(`${newer.url}/api/version`);
      expect(told).toEqual([
        `The dashboard at ${newer.url} expects a newer Piwi Runner: update Piwi Runner, or the dashboard may not read all of what is sent to it.`,
      ]);
    } finally {
      setWireTool('Piwi editor extension');
      await newer.close();
    }
  });
});
