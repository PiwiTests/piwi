import { afterEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { WIRE_VERSION } from '@piwitests/core/wire-version';
import { HttpClient } from '../src/internal/transport/http-client.js';
import { Logger } from '../src/internal/support/logger.js';

// The wire version: each request names the one this reporter speaks, and the first answer that succeeds from each
// dashboard is read once for a gap, which is warned of and never refused.

function dashboard(
  wire: string | null,
  status = 200,
): Promise<{ url: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(String(req.headers['piwi-wire']));
    res.writeHead(status, { 'Content-Type': 'application/json', ...(wire ? { 'Piwi-Wire': wire } : {}) });
    res.end('{}');
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(() => r())) });
    }),
  );
}

afterEach(() => vi.restoreAllMocks());

describe('the wire version', () => {
  it('is named on each request, and a dashboard that agrees is not warned of', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const server = await dashboard(`${WIRE_VERSION}; min=${WIRE_VERSION}`);
    try {
      const client = new HttpClient(server.url, new Logger(false));
      await client.getJSON('/api/version');
      await client.getJSON('/api/version');
      expect(server.seen).toEqual([String(WIRE_VERSION), String(WIRE_VERSION)]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it('warns once of a dashboard older than this reporter, and not of one released before the header', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const wire of [`${WIRE_VERSION - 1}; min=${WIRE_VERSION - 1}`, null]) {
      const server = await dashboard(wire);
      try {
        const client = new HttpClient(server.url, new Logger(false));
        await client.getJSON('/api/version');
        await client.getJSON('/api/version');
      } finally {
        await server.close();
      }
    }
    // A dashboard that names no version speaks the first one, this reporter's.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('is older than this @piwitests/reporter: update the dashboard');
  });

  it('warns of a dashboard that expects a newer reporter, and reads no answer that failed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = await dashboard(null, 502);
    try {
      await new HttpClient(failing.url, new Logger(false)).getJSON('/api/version').catch(() => null);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await failing.close();
    }
    const server = await dashboard(`${WIRE_VERSION + 2}; min=${WIRE_VERSION + 1}`);
    try {
      await new HttpClient(server.url, new Logger(false)).getJSON('/api/version');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain('expects a newer @piwitests/reporter: update @piwitests/reporter');
    } finally {
      await server.close();
    }
  });
});
