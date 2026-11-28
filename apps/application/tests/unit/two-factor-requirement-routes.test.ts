import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import { apiError } from '../../server/utils/api-error';
import { ADMIN_ACCESS, buildAccessSummary, InstanceRole } from '#shared/permissions';
import { recordRouteMeta, underRoutePermission, type RouteAccessState } from './route-access';
import type { User } from '../../server/database/schema';

// The routes of the two-factor requirement: Settings → Users saves it, refused while PIWI_AUTH_TWO_FACTOR pins it or
// while PIWI_SECRET_KEY is unset, and recorded in the audit log; a person it names reads that it is required and
// cannot turn two-factor off.

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set, so clear it before the modules under
// test load.
delete process.env.PIWI_DATABASE_URL;

const state = vi.hoisted(() => ({ db: null, caller: null, routePermission: [] }) as RouteAccessState);
vi.mock('../../server/database', () => ({ getDatabase: async () => state.db }));
vi.mock('../../server/utils/auth', async () => (await import('./route-access')).authMock(state));
vi.mock('../../server/utils/audit', () => ({
  auditClientIp: () => null,
  requestAuditActor: (_event: unknown, user: { id: number; username: string }) => ({
    kind: 'user',
    userId: user.id,
    name: user.username,
  }),
}));
vi.mock('../../server/utils/two-factor', () => ({
  twoFactorStatus: async () => ({ enabled: true, recoveryCodesLeft: 10 }),
  checkCodeWithinLimits: async () => ({ factor: 'code', recoveryCodesLeft: 10 }),
  removeTwoFactor: async () => true,
}));

interface FakeEvent {
  body?: unknown;
}
vi.stubGlobal('defineRouteMeta', (meta: { openAPI?: Record<string, unknown> }) => recordRouteMeta(state, meta));
vi.stubGlobal('eventHandler', (handler: unknown) => handler);
vi.stubGlobal('readBody', async (event: FakeEvent) => event.body);
vi.stubGlobal('apiError', apiError);

type Handler = (event: FakeEvent) => Promise<unknown>;
const load = async (path: string) => underRoutePermission(state, (await import(path)).default as Handler);
const getRequirement = await load('../../server/api/settings/two-factor.get');
const putRequirement = await load('../../server/api/settings/two-factor.put');
const getStatus = await load('../../server/api/auth/two-factor/index.get');
const disable = await load('../../server/api/auth/two-factor/disable.post');

const admin = { id: 1, username: 'avery', role: InstanceRole.ADMINISTRATOR } as User;
const member = { id: 2, username: 'robin', role: InstanceRole.MEMBER } as User;
const asAdmin = () => (state.caller = { user: admin, access: ADMIN_ACCESS });
const asMember = () => (state.caller = { user: member, access: buildAccessSummary(InstanceRole.MEMBER, []) });

let db: TempDb;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  state.db = db;
  vi.stubEnv('PIWI_AUTH_TWO_FACTOR', '');
  vi.stubEnv('PIWI_SECRET_KEY', 'a-test-key-for-two-factor-secrets');
  await db.insert(schema.users).values([
    { ...admin, password: '' },
    { ...member, password: '' },
  ]);
  // A new database: saving forgets the requirement the last one held.
  const { saveTwoFactorRequirement } = await import('../../server/utils/two-factor-requirement');
  await saveTwoFactorRequirement(db, 'optional');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

describe('Settings → Users → Two-factor sign-in', () => {
  test('reads optional, saves a requirement and records who changed it, naming the field alone', async () => {
    asAdmin();
    expect(await getRequirement({})).toEqual({ requirement: 'optional', envManaged: false, canStoreSecrets: true });
    expect(await putRequirement({ body: { requirement: 'administrators' } })).toEqual({
      requirement: 'administrators',
      envManaged: false,
      canStoreSecrets: true,
    });
    expect(await getRequirement({})).toMatchObject({ requirement: 'administrators' });

    // Saving the same choice again changes nothing, and records nothing.
    await putRequirement({ body: { requirement: 'administrators' } });
    const events = await db.select().from(schema.auditEvents);
    expect(events.map((event) => [event.action, event.actorUserId, event.details])).toEqual([
      ['settings.changed', admin.id, { area: 'two-factor', changed: ['requirement'] }],
    ]);
  });

  test('refuses a value it does not know, and a member', async () => {
    asAdmin();
    await expect(putRequirement({ body: { requirement: 'admins' } })).rejects.toMatchObject({ statusCode: 400 });
    asMember();
    await expect(getRequirement({})).rejects.toMatchObject({ statusCode: 403 });
    await expect(putRequirement({ body: { requirement: 'everyone' } })).rejects.toMatchObject({ statusCode: 403 });
  });

  test('refuses a change while PIWI_AUTH_TWO_FACTOR pins it', async () => {
    asAdmin();
    vi.stubEnv('PIWI_AUTH_TWO_FACTOR', 'everyone');
    expect(await getRequirement({})).toMatchObject({ requirement: 'everyone', envManaged: true });
    await expect(putRequirement({ body: { requirement: 'optional' } })).rejects.toMatchObject({ statusCode: 409 });
  });

  test('refuses a requirement while PIWI_SECRET_KEY is unset, and takes optional', async () => {
    asAdmin();
    vi.stubEnv('PIWI_SECRET_KEY', '');
    await expect(putRequirement({ body: { requirement: 'everyone' } })).rejects.toMatchObject({
      statusCode: 409,
      data: { errorCode: 'SECRET_KEY_NOT_CONFIGURED' },
    });
    expect(await putRequirement({ body: { requirement: 'optional' } })).toMatchObject({ canStoreSecrets: false });
  });
});

describe('a person the requirement names', () => {
  test('reads that it is required, and cannot turn two-factor off', async () => {
    asAdmin();
    await putRequirement({ body: { requirement: 'administrators' } });
    expect(await getStatus({})).toMatchObject({ enabled: true, required: true });
    await expect(disable({ body: { code: '123456' } })).rejects.toMatchObject({
      statusCode: 409,
      message: 'This instance requires two-factor sign-in of you, so it stays on.',
    });

    // A member it does not name turns theirs off.
    asMember();
    expect(await getStatus({})).toMatchObject({ required: false });
    expect(await disable({ body: { code: '123456' } })).toEqual({ success: true });
  });
});
