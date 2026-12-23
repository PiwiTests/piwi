import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { machineHosts, notedHosts, runMcp, serveMcp, type RouterHost, type RouterOptions } from '../src/cli/mcp.js';

/** `piwi mcp` over its streams: how it ends with its agent, and what it says of its hosts with `--verbose`. */

const HOST: RouterHost = { key: 'a', name: 'Editor A', url: 'http://127.0.0.1:9/mcp', headers: {}, roots: [] };

/** A line asking for `tool`, as an agent sends it. */
const ask = (id: number, tool: string) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: { run: 'r1' } } })}\n`;

/** A host that lists the run `r1` and never answers another tool, but to say its call was cancelled. */
function silentHost() {
  const cancelled: string[] = [];
  const asked = new PassThrough();
  const post: RouterOptions['post'] = (_host, body, _ms, signal) => {
    const name = String(body.params?.name);
    if (name === 'run_list') {
      const text = JSON.stringify({ ok: true, runs: [{ run: 'r1' }] });
      return Promise.resolve({ result: { content: [{ type: 'text', text }] } });
    }
    asked.write(name);
    return new Promise((_resolve, reject) =>
      signal?.addEventListener('abort', () => {
        cancelled.push(name);
        reject(new Error('cancelled'));
      }),
    );
  };
  return { cancelled, post, heard: new Promise<void>((resolve) => asked.once('data', () => resolve())) };
}

afterEach(() => vi.restoreAllMocks());

describe('serveMcp', () => {
  it('ends once the agent closes its input, cancelling at its host a call still under way', async () => {
    const input = new PassThrough();
    const host = silentHost();
    const served = serveMcp({
      input,
      output: new PassThrough(),
      router: { hosts: async () => [HOST], post: host.post },
      closeMs: 20,
    });
    input.write(ask(1, 'run_follow'));
    await host.heard;
    input.end();
    await served;
    expect(host.cancelled).toEqual(['run_follow']);
  });

  it('answers what the agent asked just before it closed its input', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const served = serveMcp({ input, output, router: { hosts: async () => [HOST], post: silentHost().post } });
    input.end(ask(7, 'run_list'));
    await served;
    expect(JSON.parse(String(output.read()))).toMatchObject({ id: 7 });
  });

  it('ends when nobody reads its answers any more, though its input stays open', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const served = serveMcp({ input, output, router: { hosts: async () => [HOST] }, closeMs: 20 });
    output.destroy(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    await served;
  });

  it('notes a host that refuses a request, and one that does not answer, with the cause', async () => {
    const notes: string[] = [];
    const input = new PassThrough();
    const post: RouterOptions['post'] = async (host) => {
      if (host.key === 'a') return { error: { code: -32000, message: 'no run here' } };
      throw Object.assign(new TypeError('fetch failed'), { cause: new Error('connect ECONNREFUSED') });
    };
    const served = serveMcp({
      input,
      output: new PassThrough(),
      router: {
        hosts: async () => [HOST, { ...HOST, key: 'b', name: 'Editor B' }],
        post,
        note: (text) => notes.push(text),
      },
    });
    input.end(ask(1, 'run_list'));
    await served;
    expect(notes).toEqual([
      'Editor A refused run_list: no run here',
      'Editor B at http://127.0.0.1:9/mcp did not answer run_list: fetch failed (connect ECONNREFUSED)',
    ]);
  });
});

describe('the hosts of --verbose', () => {
  it('are told once, and again when they change', async () => {
    const notes: string[] = [];
    let found: RouterHost[] = [];
    let problem: string | null = 'the desktop app is left out: why';
    const hosts = notedHosts(
      (text) => notes.push(text),
      async (left) => {
        if (problem) left(problem);
        return found;
      },
    );
    await hosts();
    await hosts();
    found = [HOST];
    problem = null;
    expect(await hosts()).toEqual([HOST]);
    expect(notes).toEqual(['hosts: none; the desktop app is left out: why', 'hosts: Editor A']);
  });

  it('say why a desktop app whose server proves nothing is left out', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-mcp-cli-'));
    const server = http.createServer((_request, response) => response.writeHead(200).end('{}'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = path.join(folder, 'desktop.json');
    fs.writeFileSync(config, JSON.stringify({ url, token: 'pd_x', pid: process.pid }));
    const notes: string[] = [];
    try {
      const env = { PIWI_DESKTOP_CONFIG: config, PIWI_EDITORS_DIR: path.join(folder, 'none') };
      expect(await machineHosts(env, (text) => notes.push(text))).toEqual([]);
      expect(notes).toEqual([
        `the desktop app is left out: its server at ${url} did not prove it holds the token of ${config}`,
      ]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('runMcp', () => {
  it('refuses an argument it does not take with 2, on stderr alone', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runMcp(['--loud'])).toBe(2);
    expect(String(err.mock.calls[0]![0])).toContain('piwi mcp: unknown option --loud');
    expect(out).not.toHaveBeenCalled();
  });
});
