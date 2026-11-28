import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { eq } from 'drizzle-orm';
import { OLDEST_WIRE_VERSION, WIRE_VERSION } from '@piwitests/core/wire-version';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { durationStats } from '#shared/utils/stats';
import { migrateToLatest } from './temp-db';

/**
 * The payloads a reporter of each wire version this dashboard still reads sent, replayed against the ingest routes:
 * a run in a batch, and a run streamed. Each was recorded once from the reporter of its version
 * (`packages/reporter/tests/wire-payloads.spec.ts`, `PIWI_RECORD_WIRE_PAYLOADS=1`) and is never recorded again, so a
 * change to the routes that an older reporter's run would not survive fails here.
 */

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the route modules (which import the barrel) load.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../server/utils/auth', () => ({
  requireAuth: async () => ({ id: 0, role: 'administrator' }),
  getCurrentUser: async () => null,
  isAuthEnabled: () => false,
}));
vi.mock('../../server/utils/run-finalize-side-effects', () => ({ runFinalizeSideEffects: vi.fn(async () => {}) }));

interface RouteEvent {
  params?: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: RouteEvent) => event.body);
vi.stubGlobal('getRouterParam', (event: RouteEvent, name: string) => event.params?.[name]);
vi.stubGlobal('getRequestHeader', (event: RouteEvent, name: string) => event.headers[name.toLowerCase()]);
vi.stubGlobal('apiError', apiError);
vi.stubGlobal('durationStats', durationStats);

type Route = (event: RouteEvent) => Promise<Record<string, any>>;
const ROUTES: Record<string, Route> = {
  submit: (await import('../../server/api/test-runs/submit.post')).default as unknown as Route,
  start: (await import('../../server/api/test-runs/start.post')).default as unknown as Route,
  events: (await import('../../server/api/test-runs/[id]/events.post')).default as unknown as Route,
  finish: (await import('../../server/api/test-runs/[id]/finish.post')).default as unknown as Route,
};

const { testCaseCache } = await import('../../server/utils/test-case-cache');
const { testSuiteCache } = await import('../../server/utils/test-suite-cache');

interface Recorded {
  method: string;
  path: string;
  runToken: string | null;
  body: unknown;
}

const FIXTURES = path.join(__dirname, '..', 'fixtures', 'wire');
const versions = Array.from(
  { length: WIRE_VERSION - OLDEST_WIRE_VERSION + 1 },
  (_, index) => OLDEST_WIRE_VERSION + index,
);

function fixture(version: number, name: 'batch' | 'stream'): Recorded[] {
  const file = path.join(FIXTURES, `v${version}`, `${name}.json`);
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { requests: Recorded[] }).requests;
}

/** The route a recorded request reaches, and its run id when the path names one. */
function routeOf(recordedPath: string): { route: Route; id?: string } {
  const match = /^\/api\/test-runs\/(?:(submit|start)|\{\{runId\}\}\/(events|finish))$/.exec(recordedPath);
  if (!match) throw new Error(`No route replays ${recordedPath}`);
  return match[1] ? { route: ROUTES[match[1]]! } : { route: ROUTES[match[2]!]!, id: '{{runId}}' };
}

/** Replays a run's requests in order, the run's id and stream token taken from the dashboard's own answers. */
async function replay(requests: Recorded[]): Promise<number> {
  let runId: number | null = null;
  let streamToken = '';
  for (const request of requests) {
    const fill = (text: string) =>
      text.replaceAll('{{runId}}', String(runId)).replaceAll('{{streamToken}}', streamToken);
    const { route, id } = routeOf(request.path);
    const answer = await route({
      params: id ? { id: fill(id) } : {},
      headers: request.runToken ? { 'x-piwi-run-token': fill(request.runToken) } : {},
      body: JSON.parse(fill(JSON.stringify(request.body))),
    });
    if (answer.runId !== undefined) runId = answer.runId as number;
    if (typeof answer.streamToken === 'string') streamToken = answer.streamToken;
  }
  if (runId === null) throw new Error('No request of the run answered its id');
  return runId;
}

type Db = ReturnType<typeof drizzle<typeof schema>>;
let db: Db;

beforeEach(async () => {
  db = drizzle(createClient({ url: ':memory:' }), { schema });
  await migrateToLatest(db);
  state.db = db;
  // Each test's database starts over, and so do the caches of its projects' tests.
  for (const projectId of [1, 2]) {
    testCaseCache.invalidate(projectId);
    testSuiteCache.invalidate(projectId);
  }
});

/**
 * What the recorded run stores: four tests, one passed, one failed, one flaky after a retry (counted with the passed)
 * and one skipped without running, each attempt a row.
 */
const STORED = {
  status: 'failed',
  totalTests: 4,
  passedTests: 2,
  failedTests: 1,
  flakyTests: 1,
  attempts: ['didnotrun', 'failed', 'failed', 'passed', 'passed'],
};

async function storedRun(runId: number) {
  const [run] = await db.select().from(schema.testRuns).where(eq(schema.testRuns.id, runId));
  const cases = await db
    .select({ status: schema.testRunsCases.status })
    .from(schema.testRunsCases)
    .where(eq(schema.testRunsCases.testRunId, runId));
  const { status, totalTests, passedTests, failedTests, flakyTests } = run!;
  return {
    status,
    totalTests,
    passedTests,
    failedTests,
    flakyTests,
    attempts: cases.map((row) => row.status).sort(),
  };
}

describe('the payloads of each wire version this dashboard reads', () => {
  test('are recorded for every version from the oldest it reads to its own', () => {
    for (const version of versions) {
      expect(fs.existsSync(path.join(FIXTURES, `v${version}`, 'batch.json')), `v${version} batch`).toBe(true);
      expect(fs.existsSync(path.join(FIXTURES, `v${version}`, 'stream.json')), `v${version} stream`).toBe(true);
    }
  });

  test.each(versions)('a run in a batch of wire version %i is stored whole', async (version) => {
    const stored = await storedRun(await replay(fixture(version, 'batch')));
    expect(stored).toEqual(STORED);
  });

  test.each(versions)('a streamed run of wire version %i is stored whole', async (version) => {
    const stored = await storedRun(await replay(fixture(version, 'stream')));
    expect(stored).toEqual(STORED);
  });
});
