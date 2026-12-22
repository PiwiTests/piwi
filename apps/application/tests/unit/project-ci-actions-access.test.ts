import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { apiError } from '../../server/utils/api-error';
import { InstanceRole, ProjectRole, type AccessSummary } from '#shared/permissions';
import { openTempDb } from './temp-db';

/**
 * What a project's CI actions tell each caller, through the server's routes and through the demo router: the actions,
 * with their targets, request templates and fixed input values, only for a caller with `project:manage` reading the
 * project; anyone else, and a run or an execution that carries its project, reads whether CI actions are on.
 */

delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../server/utils/route-required-permission', () => ({
  getRouteRequiredPermissions: () => ['project:read'],
}));
vi.mock('~~/app/demo/db.client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDemoDb: async () => state.db,
}));

interface FakeEvent {
  headers: Record<string, string>;
  context: { access?: AccessSummary };
  params: Record<string, string>;
  node: { req: { headers: Record<string, string> } };
}

vi.stubGlobal('defineRouteMeta', () => {});
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('getRouterParam', (event: FakeEvent, name: string) => event.params[name]);
vi.stubGlobal('getQuery', () => ({}));
vi.stubGlobal('getRequestHeader', (event: FakeEvent, name: string) => event.headers[name.toLowerCase()]);
vi.stubGlobal('useRuntimeConfig', () => ({ authEnabled: false }));
vi.stubGlobal('apiError', apiError);
vi.stubEnv('PIWI_AUTH_ENABLED', 'true');

type Handler = (event: FakeEvent) => Promise<any>;
const getProject = (await import('../../server/api/projects/[id].get')).default as unknown as Handler;
const listProjects = (await import('../../server/api/projects.get')).default as unknown as Handler;
const getRun = (await import('../../server/api/test-runs/[id].get')).default as unknown as Handler;
const getExecution = (await import('../../server/api/test-run-cases/[id].get')).default as unknown as Handler;
const { generateApiKey } = await import('../../server/utils/auth');
const { handleDemoRequest } = await import('~~/app/demo/api/router');

const VIEWER = 2;
const MAINTAINER = 3;
const PROJECT_ADMIN = 4;
const TEMPLATE_VALUE = 'template-value';

const ciRerun = {
  enabled: true,
  actions: [
    {
      id: 'smoke',
      name: 'Smoke',
      target: {
        type: 'ci-server',
        preset: 'custom',
        baseUrl: 'https://ci.example.com/',
        fields: {},
        custom: {
          auth: 'bearer',
          request: { method: 'POST', path: 'build', headers: [{ name: 'X-Channel', value: TEMPLATE_VALUE }] },
        },
      },
      inputs: [{ name: 'REGION', mode: 'fixed', value: TEMPLATE_VALUE }],
      accepts: ['tests'],
    },
  ],
  defaults: { rerun: 'smoke' },
};

let close: () => Promise<void>;
const keys = new Map<number, string>();

beforeAll(async () => {
  const opened = await openTempDb();
  close = opened.close;
  state.db = opened.db;
  const { db } = opened;
  await db.insert(schema.users).values(
    [VIEWER, MAINTAINER, PROJECT_ADMIN].map((id) => ({
      id,
      username: `user-${id}`,
      password: '',
      role: InstanceRole.MEMBER,
    })),
  );
  await db.insert(schema.projects).values({ id: 1, name: 'shop', ciRerun });
  await db
    .insert(schema.testRuns)
    .values({ id: 1, projectId: 1, status: 'failed', startTime: new Date(), totalTests: 1 });
  await db.insert(schema.testCases).values({ id: 1, projectId: 1, title: 'pays', filePath: 'pay.spec.ts' });
  await db.insert(schema.testRunsCases).values({ id: 1, testRunId: 1, testCaseId: 1, status: 'failed' });
  await db.insert(schema.roleBindings).values([
    { userId: VIEWER, projectId: 1, role: ProjectRole.VIEWER },
    { userId: MAINTAINER, projectId: 1, role: ProjectRole.MAINTAINER },
    { userId: PROJECT_ADMIN, projectId: 1, role: ProjectRole.PROJECT_ADMIN },
  ]);
  for (const userId of [VIEWER, MAINTAINER, PROJECT_ADMIN]) {
    const key = generateApiKey();
    await db.insert(schema.apiKeys).values({ userId, name: 'ci', keyHash: key.hash, keyPrefix: key.prefix });
    keys.set(userId, key.plaintext);
  }
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await close();
});

function as(userId: number): FakeEvent {
  const headers = { authorization: `Bearer ${keys.get(userId)}` };
  return { headers, context: {}, params: { id: '1' }, node: { req: { headers } } };
}

const demo = (path: string, userId: number) =>
  handleDemoRequest(path, 'GET', undefined, undefined, userId) as Promise<any>;

const readers = [
  ['the server routes', (u: number) => getProject(as(u)), (u: number) => listProjects(as(u))],
  ['the demo router', (u: number) => demo('/api/projects/1', u), (u: number) => demo('/api/projects', u)],
] as const;

describe.each(readers)('CI actions read through %s', (_name, get, list) => {
  test.each([
    ['viewer', VIEWER],
    ['maintainer', MAINTAINER],
  ])('a %s learns that they are on, and nothing of what they send', async (_role, userId) => {
    const project = await get(userId);
    expect(project.ciRerun).toEqual({ enabled: true, actions: [], defaults: {} });
    expect(JSON.stringify(project)).not.toContain(TEMPLATE_VALUE);
  });

  test('a project admin reads them whole', async () => {
    const project = await get(PROJECT_ADMIN);
    expect(project.ciRerun.actions).toHaveLength(1);
    expect(project.ciRerun.actions[0].target.custom.request.path).toBe('build');
    expect(project.ciRerun.defaults).toEqual({ rerun: 'smoke' });
  });

  test('the project list gives them to nobody', async () => {
    for (const userId of [VIEWER, PROJECT_ADMIN]) {
      const { items } = await list(userId);
      expect(items).toHaveLength(1);
      expect(items[0].ciRerun).toEqual({ enabled: true, actions: [], defaults: {} });
      expect(JSON.stringify(items)).not.toContain(TEMPLATE_VALUE);
    }
  });
});

describe.each([
  ['a run', (u: number) => getRun(as(u)), (u: number) => demo('/api/test-runs/1', u)],
  ['an execution', (u: number) => getExecution(as(u)), (u: number) => demo('/api/test-run-cases/1', u)],
] as const)('CI actions of the project %s carries', (_name, server, demoRead) => {
  test('go to nobody, on the server and in the demo', async () => {
    for (const read of [server, demoRead]) {
      for (const userId of [VIEWER, PROJECT_ADMIN]) {
        const answer = await read(userId);
        const project = answer.project ?? answer.testRun.project;
        expect(project.ciRerun).toEqual({ enabled: true, actions: [], defaults: {} });
        expect(JSON.stringify(answer)).not.toContain(TEMPLATE_VALUE);
      }
    }
  });
});

test('a project with no CI actions reads null for everyone', async () => {
  const db = state.db as Awaited<ReturnType<typeof openTempDb>>['db'];
  await db.insert(schema.projects).values({ id: 2, name: 'docs' });
  await db.insert(schema.roleBindings).values({ userId: VIEWER, projectId: 2, role: ProjectRole.VIEWER });
  expect((await getProject({ ...as(VIEWER), params: { id: '2' } })).ciRerun).toBeNull();
});
