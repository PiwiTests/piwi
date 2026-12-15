/**
 * The Tests panel's team results, on the desktop app's server: the tests that failed last or are flaky in the team
 * project a local project's folder is linked to are asked through the run target's key, checked, and kept two
 * minutes; an answer the app cannot read, a project with no folder or an app connected to no instance says so. Run on
 * change reads them for the specs it runs, as their stored paths name them.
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
/** What the fake team instance answers. */
let answer: unknown;
let asked = 0;
let server: http.Server;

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
  answer = {
    tests: [
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['adds an item'], status: 'failed' },
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['checkout', 'pays'], status: 'flaky' },
    ],
    truncated: false,
  };
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://instance');
    if (url.pathname === '/api/run-targets/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'snapshot', requests: [], stops: [] })}\n\n`);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/api/run-targets/projects/7/test-history') {
      asked += 1;
      res.end(JSON.stringify(answer));
    } else if (url.pathname === '/api/run-targets/self') res.end(JSON.stringify({ compares: true }));
    else res.end(JSON.stringify({ requests: [], stops: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  void useKeptKey(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, KEY, new Map([[7, folder]]));
  await until(() => runTargetConnection().compares === true);
});

afterEach(async () => {
  resetDesktopRunTarget();
  forgetTeamHistories();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('the team results of a project', () => {
  test('are asked of the team project its folder is linked to, and kept two minutes', async () => {
    const result = await desktopTeamHistory(1, T0);
    expect(result).toMatchObject({ status: 'ok', teamProjectId: 7, history: { truncated: false } });
    expect(result.status === 'ok' && result.history.tests).toHaveLength(2);
    await desktopTeamHistory(1, T0 + 60_000);
    expect(asked).toBe(1);
    await desktopTeamHistory(1, T0 + 3 * 60_000);
    expect(asked).toBe(2);
  });

  test('say so when the instance answers something the app cannot read', async () => {
    answer = { tests: 'none' };
    expect(await desktopTeamHistory(1, T0)).toMatchObject({ status: 'unavailable', problem: 'unreadable' });
  });

  test('say so for a project with no folder on this machine, or an app connected to no instance', async () => {
    state.folder = null;
    expect(await desktopTeamHistory(1, T0)).toMatchObject({ status: 'unavailable', problem: 'no-folder' });
    resetDesktopRunTarget();
    expect(await desktopTeamHistory(1, T0)).toMatchObject({ status: 'unavailable', problem: 'not-connected' });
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
    });
    expect(read).toEqual({ tests: [{ filePath: 'a.spec.ts', titles: ['adds'], status: 'failed' }], truncated: false });
    const many = Array.from({ length: MAX_TEAM_HISTORY_TESTS + 1 }, () => ({
      filePath: 'a.spec.ts',
      titles: ['adds'],
      status: 'flaky',
    }));
    expect(teamTestHistoryOf({ tests: many })).toMatchObject({ truncated: true });
    expect(teamTestHistoryOf({ tests: many })!.tests).toHaveLength(MAX_TEAM_HISTORY_TESTS);
    expect(teamTestHistoryOf(null)).toBeNull();
  });

  test('names a spec of the linked folder stored under a folder above it, unless stored under several paths', () => {
    const rows = [
      { filePath: 'e2e/tests/cart.spec.ts', titles: ['adds'], status: 'failed' as const },
      { filePath: 'tests/cart.spec.ts.bak', titles: ['adds'], status: 'failed' as const },
    ];
    expect(storedTurnsOfFile('tests/cart.spec.ts', rows)).toEqual([rows[0]]);
    expect(teamHistoryOfFiles(['tests/cart.spec.ts', 'tests/other.spec.ts'], rows)).toEqual([
      { file: 'tests/cart.spec.ts', titles: ['adds'], status: 'failed' },
    ]);
    const twice = [...rows, { filePath: 'other/tests/cart.spec.ts', titles: ['pays'], status: 'flaky' as const }];
    expect(storedTurnsOfFile('tests/cart.spec.ts', twice)).toEqual([]);
    expect(storedTurnsOfFile('cart.spec.ts', [{ filePath: 'cart.spec.ts' }, { filePath: 'a/cart.spec.ts' }])).toEqual([
      { filePath: 'cart.spec.ts' },
    ]);
  });
});
