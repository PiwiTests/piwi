/**
 * The Tests panel's team results, on the desktop app's server: the tests that failed last or are flaky in the team
 * project a local project's folder is linked to are asked through the run target's key, checked, and kept two
 * minutes with the instance's refusals, for the connection that asked alone; an answer the app cannot read, a project
 * with no folder or an app connected to no instance says so. Run on change reads them for the specs it runs, as their
 * stored paths name them.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ folder: null as string | null }));
vi.mock('../../server/utils/desktop-links', () => ({
  desktopLinkedFolder: () => state.folder,
  desktopLinkedFolders: () => [],
}));

const { resetDesktopRunTarget, runTargetConnection, useKeptKey } = await import('@piwitests/editor/run-target');
const { desktopTeamHistory, forgetTeamHistories } = await import('../../server/utils/desktop-team-history');
const { teamHistoryOfFiles } = await import('../../server/utils/desktop-tests');
const { teamTestHistoryOf, storedTurnsOfFile, MAX_TEAM_HISTORY_TESTS } = await import('#shared/desktop-tests');

const KEY = `pd_${'a'.repeat(64)}`;
const T0 = Date.parse('2026-12-15T08:00:00Z');

let folder: string;
/** What the fake team instance answers, with which status. */
let answer: unknown;
let status = 200;
/** Holds the instance's answer while set. */
let hold: Promise<void> | null = null;
let asked = 0;
let server: http.Server;
let instanceUrl: string;

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

beforeEach(async () => {
  folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-team-history-')));
  state.folder = folder;
  asked = 0;
  status = 200;
  hold = null;
  answer = {
    tests: [
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['adds an item'], status: 'failed' },
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['checkout', 'pays'], status: 'flaky' },
    ],
    files: ['e2e/tests/cart.spec.ts'],
    truncated: false,
  };
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://instance');
    if (url.pathname === '/api/run-targets/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'snapshot', requests: [], stops: [] })}\n\n`);
      return;
    }
    if (url.pathname === '/api/run-targets/projects/7/test-history') {
      asked += 1;
      void (hold ?? Promise.resolve()).then(() => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(status === 200 ? answer : { code: 'TEAM_COMPARISON_OFF', message: 'Declined.' }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/api/run-targets/self') res.end(JSON.stringify({ compares: true }));
    else res.end(JSON.stringify({ requests: [], stops: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  instanceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await connect();
});

async function connect() {
  void useKeptKey(instanceUrl, KEY, new Map([[7, folder]]));
  await until(() => runTargetConnection().compares === true);
}

afterEach(async () => {
  resetDesktopRunTarget();
  forgetTeamHistories();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('the team results of a project', () => {
  test('are asked of the team project its folder is linked to, and kept two minutes', async () => {
    const result = await desktopTeamHistory(1, { now: T0 });
    expect(result).toMatchObject({ status: 'ok', teamProjectId: 7, history: { truncated: false } });
    expect(result.status === 'ok' && result.history.tests).toHaveLength(2);
    await desktopTeamHistory(1, { now: T0 + 60_000 });
    expect(asked).toBe(1);
    await desktopTeamHistory(1, { now: T0 + 3 * 60_000 });
    expect(asked).toBe(2);
  });

  test('are asked again on refresh, and asked once for callers that ask together', async () => {
    await desktopTeamHistory(1, { now: T0 });
    await desktopTeamHistory(1, { now: T0 + 1000, refresh: true });
    expect(asked).toBe(2);
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const both = Promise.all([
      desktopTeamHistory(1, { now: T0 + 2000, refresh: true }),
      desktopTeamHistory(1, { now: T0 + 2000, refresh: true }),
    ]);
    await until(() => asked === 3);
    release();
    expect((await both).map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(asked).toBe(3);
  });

  test("keep the instance's refusal two minutes too", async () => {
    status = 403;
    expect(await desktopTeamHistory(1, { now: T0 })).toMatchObject({ status: 'unavailable', problem: 'refused' });
    status = 200;
    expect(await desktopTeamHistory(1, { now: T0 + 60_000 })).toMatchObject({ status: 'unavailable' });
    expect(await desktopTeamHistory(1, { now: T0 + 3 * 60_000 })).toMatchObject({ status: 'ok' });
    expect(asked).toBe(2);
  });

  test('keep no answer read by a connection that ended while it was asked', async () => {
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    const first = desktopTeamHistory(1, { now: T0 });
    await until(() => asked === 1);
    resetDesktopRunTarget();
    await connect();
    release();
    await first;
    hold = null;
    expect(await desktopTeamHistory(1, { now: T0 + 1000 })).toMatchObject({ status: 'ok' });
    expect(asked).toBe(2);
  });

  test('say so when the instance answers something the app cannot read', async () => {
    answer = { tests: 'none' };
    expect(await desktopTeamHistory(1, { now: T0 })).toMatchObject({ status: 'unavailable', problem: 'unreadable' });
  });

  test('say so for a project with no folder on this machine, or an app connected to no instance', async () => {
    state.folder = null;
    expect(await desktopTeamHistory(1, { now: T0 })).toMatchObject({ status: 'unavailable', problem: 'no-folder' });
    resetDesktopRunTarget();
    expect(await desktopTeamHistory(1, { now: T0 })).toMatchObject({ status: 'unavailable', problem: 'not-connected' });
  });
});

describe('an answer of the team instance', () => {
  test('keeps the tests it can read, and says when it held more than the app reads', () => {
    const read = teamTestHistoryOf({
      tests: [
        { filePath: 'a.spec.ts', titles: ['adds'], status: 'failed' },
        { filePath: 'a.spec.ts', titles: [], status: 'failed' },
        { filePath: 'a.spec.ts', titles: ['adds'], status: 'passed' },
        { filePath: '', titles: ['adds'], status: 'flaky' },
        null,
      ],
      files: ['b/a.spec.ts', 42],
    });
    expect(read).toEqual({
      tests: [{ filePath: 'a.spec.ts', titles: ['adds'], status: 'failed' }],
      files: ['b/a.spec.ts', 'a.spec.ts'],
      truncated: false,
    });
    const many = Array.from({ length: MAX_TEAM_HISTORY_TESTS + 1 }, () => ({
      filePath: 'a.spec.ts',
      titles: ['adds'],
      status: 'flaky',
    }));
    expect(teamTestHistoryOf({ tests: many, files: [] })).toMatchObject({ truncated: true });
    expect(teamTestHistoryOf({ tests: many, files: [] })!.tests).toHaveLength(MAX_TEAM_HISTORY_TESTS);
    expect(teamTestHistoryOf({ tests: [] })).toBeNull();
    expect(teamTestHistoryOf(null)).toBeNull();
  });

  test('names a spec of the linked folder stored under a folder above it, unless stored under several paths', () => {
    const rows = [
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['adds'], status: 'failed' as const },
      { filePath: 'tests/cart.spec.ts.bak', titles: ['adds'], status: 'failed' as const },
    ];
    expect(storedTurnsOfFile('tests/cart.spec.ts', rows)).toEqual([rows[0]]);
    const files = rows.map((r) => r.filePath);
    expect(teamHistoryOfFiles(['tests/cart.spec.ts', 'tests/other.spec.ts'], { tests: rows, files })).toEqual([
      { file: 'tests/cart.spec.ts', titles: ['adds'], status: 'failed' },
    ]);
    expect(
      teamHistoryOfFiles(['tests/cart.spec.ts'], { tests: rows, files: [...files, 'a/tests/cart.spec.ts'] }),
    ).toEqual([]);
    const twice = [...rows, { filePath: 'other/tests/cart.spec.ts', titles: ['pays'], status: 'flaky' as const }];
    expect(storedTurnsOfFile('tests/cart.spec.ts', twice)).toEqual([]);
    expect(storedTurnsOfFile('cart.spec.ts', [{ filePath: 'cart.spec.ts' }, { filePath: 'a/cart.spec.ts' }])).toEqual([
      { filePath: 'cart.spec.ts' },
    ]);
  });
});
