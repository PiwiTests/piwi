/**
 * The demo's list routes over the generated seed, read as the personas: every GET route of the demo router whose path
 * takes no id answers rows of the projects the persona reads and no other, as the server's routes do through
 * `getProjectScope`. A persona with no role reads no project, so no row of any project reaches them.
 */
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('~~/app/demo/db.client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDemoDb: async () => state.db,
}));

const { handleDemoRequest } = await import('~~/app/demo/api/router');

const AVERY = 1;
const SAM = 3;
const NOAH = 5;
const RILEY = 8;

/** Routes that answer rows of projects outside the scope, as their server twin does. */
const OUTSIDE_SCOPE: Record<string, string> = {
  '/api/subscriptions':
    'lists every global subscription to every user, as `server/api/subscriptions/index.get.ts` does',
};

const rootDir = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
let tmpDir: string;
let closeDb: () => void;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'piwi-demo-persona-lists-'));
  execFileSync('node', ['scripts/generate-demo-seed.mjs'], {
    cwd: rootDir,
    stdio: 'ignore',
    env: { ...process.env, PIWI_DEMO_SEED_OUTPUT_DIR: tmpDir },
  });
  const { createClient } = await import('@libsql/client');
  const { drizzle } = await import('drizzle-orm/libsql');
  const schema = await import('~~/server/database/schema.sqlite');
  const client = createClient({ url: `file:${join(tmpDir, 'demo.db')}` });
  await client.executeMultiple(readFileSync(join(tmpDir, 'seed.sql'), 'utf8'));
  state.db = drizzle(client, { schema });
  closeDb = () => client.close();
}, 120_000);

afterAll(() => {
  closeDb?.();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

/** The demo router's GET paths that take no id, read from its route table. */
function listPaths(): string[] {
  const source = readFileSync(join(rootDir, 'app/demo/api/router.ts'), 'utf8');
  const paths = new Set<string>();
  for (const m of source.matchAll(/method: 'GET',\s*(?:\/\/[^\n]*\n\s*)*pattern: \/\^((?:\\\/|[^$/(])*)\$\//g)) {
    paths.add(m[1]!.replaceAll('\\/', '/').replaceAll('\\-', '-'));
  }
  return [...paths].filter((path) => !(path in OUTSIDE_SCOPE)).sort();
}

/** Every project id a response names in a `projectId` field. */
function projectIdsIn(value: unknown, found = new Set<number>()): Set<number> {
  if (Array.isArray(value)) for (const item of value) projectIdsIn(item, found);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'projectId' && typeof item === 'number') found.add(item);
      else projectIdsIn(item, found);
    }
  }
  return found;
}

/** The projects a list route names to `userId`; none when it refuses the request, as a server route answers 4xx. */
async function projectIdsAs(userId: number, path: string): Promise<number[]> {
  try {
    return [...projectIdsIn(await handleDemoRequest(path, 'GET', undefined, undefined, userId))].sort();
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return [];
    throw new Error(`${path} failed for user ${userId}: ${String(error)}`, { cause: error });
  }
}

describe('the demo list routes answer only the projects a persona reads', () => {
  test('the route table yields the list routes', () => {
    expect(listPaths()).toEqual(expect.arrayContaining(['/api/gaps/inbox', '/api/flake-lab/inbox', '/api/projects']));
  });

  test('the administrator gets rows of several projects', async () => {
    const seen = new Set<number>();
    for (const path of listPaths()) for (const id of await projectIdsAs(AVERY, path)) seen.add(id);
    expect(seen.size).toBeGreaterThan(1);
  }, 120_000);

  test('the persona with no role gets no row of any project', async () => {
    const leaks: string[] = [];
    for (const path of listPaths()) {
      const ids = await projectIdsAs(NOAH, path);
      if (ids.length) leaks.push(`${path}: projects ${ids.join(', ')}`);
    }
    expect(leaks).toEqual([]);
  }, 120_000);

  test('a runs list marks as its viewer’s own the runs that persona reported', async () => {
    const mine = async (userId: number) => {
      const project = await handleDemoRequest('/api/projects/1', 'GET', undefined, 'limit=200', userId);
      return ((project as { testRuns: { id: number; mine?: true }[] }).testRuns ?? []).filter((r) => r.mine).length;
    };
    expect(await mine(RILEY)).toBeGreaterThan(0);
    expect(await mine(SAM)).toBe(0);
  });

  test('the viewer of project 1 gets rows of project 1 alone', async () => {
    const leaks: string[] = [];
    for (const path of listPaths()) {
      const ids = (await projectIdsAs(SAM, path)).filter((id) => id !== 1);
      if (ids.length) leaks.push(`${path}: projects ${ids.join(', ')}`);
    }
    expect(leaks).toEqual([]);
  }, 120_000);
});
