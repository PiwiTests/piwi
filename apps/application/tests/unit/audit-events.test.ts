import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import { ProjectRole, buildAccessSummary, InstanceRole } from '#shared/permissions';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  AUDIT_CATEGORY_LABELS,
  AUDIT_SUBJECT_TYPES,
  auditActorLabel,
  channelAuditEvent,
  connectionAuditEvent,
  connectionUpdatedEvent,
  describeAuditEvent,
  fieldWords,
  parseAuditEventsFilter,
  settingsChangedEvent,
  type AuditActor,
  type AuditEventEntry,
} from '#shared/audit-events';

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the handler modules (which import the barrel) are loaded.
delete process.env.PIWI_DATABASE_URL;
const { listAuditEvents, listProjectAuditEvents, pruneAuditEvents, recordAuditEvent } =
  await import('../../shared/handlers/audit-events');
const { deleteUserAccount, replaceProjectMembers, setProjectAccessCell, updateUserAccount } =
  await import('../../shared/handlers/project-access');
const { createGroup, deleteGroup, setGroupMembers } = await import('../../shared/handlers/groups');
const { createUserApiKeyRecord, deleteUserApiKeyRecord } = await import('../../shared/handlers/users');
const {
  credentialUpdatedEvent,
  deleteCredentialIfUnused,
  insertCredential,
  loadCredentialRecord,
  recordCredentialSaved,
  updateCredential,
} = await import('../../shared/handlers/credentials');
const {
  environmentUpdatedEvent,
  projectSectionEvent,
  projectSettingsSnapshot,
  recordProjectUpdated,
  saveProjectSection,
  updateProject,
} = await import('../../shared/handlers/projects');
const { createEnvironment, updateEnvironment } = await import('../../shared/handlers/environments');

const ADMIN = buildAccessSummary(InstanceRole.ADMINISTRATOR, []);
const avery: AuditActor = { kind: 'user', userId: 1, name: 'avery', ip: '203.0.113.5' };

let db: TempDb;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.users).values([
    { id: 1, username: 'avery', password: '', role: 'administrator', name: 'Avery' },
    { id: 2, username: 'robin', password: '', role: 'member', name: 'Robin' },
    { id: 3, username: 'sam', password: '', role: 'member', name: 'Sam' },
  ]);
  await db.insert(schema.projects).values([
    { id: 10, name: 'web' },
    { id: 11, name: 'api' },
  ]);
});

afterEach(async () => {
  await close();
});

const all = async () => (await listAuditEvents(db, {})).items;

describe('recordAuditEvent and listAuditEvents', () => {
  test('keeps who acted, from where, about whom, newest first', async () => {
    await recordAuditEvent(db, avery, {
      action: 'auth.sign-in',
      subject: { type: 'user', id: 1, name: 'avery' },
      details: { method: 'password' },
    });
    await recordAuditEvent(db, { kind: 'anonymous', ip: '198.51.100.9' }, { action: 'auth.sign-in-failed' });
    const [failed, signIn] = await all();
    expect(failed).toMatchObject({
      action: 'auth.sign-in-failed',
      actorKind: 'anonymous',
      actorUserId: null,
      ip: '198.51.100.9',
      details: null,
    });
    expect(signIn).toMatchObject({
      actorKind: 'user',
      actorUserId: 1,
      actorName: 'avery',
      subjectType: 'user',
      subjectId: 1,
      details: { method: 'password' },
      ip: '203.0.113.5',
    });
  });

  test('records the virtual user of an instance without sign-in (id 0) as no user', async () => {
    await recordAuditEvent(db, { kind: 'user', userId: 0, name: 'system' }, { action: 'group.created' });
    expect((await all())[0]!.actorUserId).toBeNull();
  });

  test('a failure to write is logged and never thrown', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      insert: () => {
        throw new Error('disk full');
      },
    } as unknown as TempDb;
    await expect(recordAuditEvent(broken, avery, { action: 'auth.sign-out' })).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining('[Audit] Could not record auth.sign-out'));
    error.mockRestore();
  });

  test('filters by category, actor, subject, project and period, a page at a time', async () => {
    for (let i = 0; i < 3; i++) await recordAuditEvent(db, avery, { action: 'auth.sign-in' });
    await recordAuditEvent(db, { kind: 'operator' }, { action: 'operator.notice-cleared' });
    await recordAuditEvent(db, avery, {
      action: 'access.changed',
      subject: { type: 'user', id: 2, name: 'robin' },
      projectId: 10,
    });

    expect((await listAuditEvents(db, { category: 'auth' })).items).toHaveLength(3);
    expect((await listAuditEvents(db, { category: 'operator' })).items).toHaveLength(1);
    expect((await listAuditEvents(db, { subjectType: 'user', subjectId: 2 })).items).toHaveLength(1);
    expect((await listAuditEvents(db, { projectId: 10 })).items).toHaveLength(1);
    expect((await listAuditEvents(db, { actorUserId: 1 })).items).toHaveLength(4);
    expect((await listAuditEvents(db, { from: new Date(Date.now() + 60_000).toISOString() })).items).toEqual([]);

    const first = await listAuditEvents(db, { limit: 2 });
    expect(first.items).toHaveLength(2);
    const second = await listAuditEvents(db, { limit: 2, before: first.nextCursor! });
    const third = await listAuditEvents(db, { limit: 2, before: second.nextCursor! });
    expect(third.nextCursor).toBeNull();
    const ids = [...first.items, ...second.items, ...third.items].map((item) => item.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(new Set(ids).size).toBe(5);
  });

  test('a project’s history holds its events alone, without the addresses', async () => {
    await recordAuditEvent(db, avery, { action: 'access.changed', projectId: 10, details: { project: 'web' } });
    await recordAuditEvent(db, avery, { action: 'access.changed', projectId: 11, details: { project: 'api' } });
    await recordAuditEvent(db, avery, { action: 'auth.sign-in' });
    const { items } = await listProjectAuditEvents(db, 10, { category: 'auth', projectId: 11 });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ projectId: 10, projectName: 'web', ip: null });
  });

  test('prunes the events older than the retention', async () => {
    await recordAuditEvent(db, avery, { action: 'auth.sign-in' });
    await db.insert(schema.auditEvents).values({
      action: 'auth.sign-out',
      actorKind: 'user',
      createdAt: new Date(Date.now() - 200 * 24 * 60 * 60 * 1000),
    });
    expect(await pruneAuditEvents(db, 180)).toBe(1);
    expect((await all()).map((item) => item.action)).toEqual(['auth.sign-in']);
  });
});

describe('the access changes record themselves', () => {
  test('a cell of the grid records what it changed, once, and nothing when it changes nothing', async () => {
    const subject = { type: 'user', id: 2 } as const;
    await setProjectAccessCell(db, { subject, projectId: 10, role: ProjectRole.VIEWER }, avery);
    await setProjectAccessCell(db, { subject, projectId: 10, role: ProjectRole.VIEWER }, avery);
    await setProjectAccessCell(db, { subject, projectId: 10, role: ProjectRole.MAINTAINER }, avery);
    await setProjectAccessCell(db, { subject, projectId: null, role: ProjectRole.VIEWER }, avery);
    await setProjectAccessCell(db, { subject, projectId: 10, role: null }, avery);
    const events = (await all()).reverse();
    expect(events.map((e) => [e.subjectName, e.projectId, e.details])).toEqual([
      ['robin', 10, { from: null, to: 'viewer', project: 'web' }],
      ['robin', 10, { from: 'viewer', to: 'maintainer', project: 'web' }],
      ['robin', null, { from: null, to: 'viewer', allProjects: true }],
      ['robin', 10, { from: 'maintainer', to: null, project: 'web' }],
    ]);
    expect(events.every((e) => e.actorName === 'avery' && e.ip === '203.0.113.5')).toBe(true);
  });

  test("replacing a project's members records one event per member it changed", async () => {
    await setProjectAccessCell(
      db,
      { subject: { type: 'user', id: 2 }, projectId: 10, role: ProjectRole.VIEWER },
      avery,
    );
    await replaceProjectMembers(
      db,
      10,
      [
        { subject: { type: 'user', id: 2 }, role: ProjectRole.VIEWER },
        { subject: { type: 'user', id: 3 }, role: ProjectRole.CONTRIBUTOR },
      ],
      { ...avery, access: ADMIN },
    );
    const { items } = await listProjectAuditEvents(db, 10, {});
    expect(items.map((e) => [e.subjectName, e.details?.from, e.details?.to])).toEqual([
      ['sam', null, 'contributor'],
      ['robin', null, 'viewer'],
    ]);
  });

  test('a deleted group and a deleted user leave the roles they held in the history', async () => {
    const qa = await createGroup(db, { name: 'QA' }, avery);
    await setGroupMembers(db, qa.id, [2, 3], avery);
    await setProjectAccessCell(
      db,
      { subject: { type: 'group', id: qa.id }, projectId: 11, role: ProjectRole.VIEWER },
      avery,
    );
    await setProjectAccessCell(
      db,
      { subject: { type: 'user', id: 3 }, projectId: 10, role: ProjectRole.VIEWER },
      avery,
    );
    await deleteGroup(db, qa.id, avery);
    await deleteUserAccount(db, 3, avery, { guard: true });

    const actions = (await all()).map((e) => [e.action, e.subjectName, e.details]);
    expect(actions.slice(0, 4)).toEqual([
      ['access.changed', 'sam', { from: 'viewer', to: null, project: 'web' }],
      ['user.deleted', 'sam', null],
      ['access.changed', 'QA', { from: 'viewer', to: null, project: 'api' }],
      ['group.deleted', 'QA', { members: 2 }],
    ]);
    expect(actions).toContainEqual(['group.members-changed', 'QA', { added: ['robin', 'sam'], removed: [] }]);
  });

  test("a user's groups changed from their page are the groups' members changed", async () => {
    const qa = await createGroup(db, { name: 'QA' }, avery);
    await updateUserAccount(
      db,
      2,
      { groupIds: [qa.id] },
      { ...avery, access: ADMIN },
      { guardLastAdministrator: true },
    );
    await updateUserAccount(db, 2, { groupIds: [] }, { ...avery, access: ADMIN }, { guardLastAdministrator: true });
    const events = await listAuditEvents(db, { subjectType: 'group', subjectId: qa.id });
    expect(events.items.map((e) => [e.action, e.details])).toEqual([
      ['group.members-changed', { added: [], removed: ['robin'] }],
      ['group.members-changed', { added: ['robin'], removed: [] }],
      ['group.created', null],
    ]);
    expect((await listAuditEvents(db, { category: 'user' })).items).toEqual([]);
  });

  test("a project's history holds the roles on all projects and its groups' members", async () => {
    const qa = await createGroup(db, { name: 'QA' }, avery);
    const other = await createGroup(db, { name: 'Other' }, avery);
    await setProjectAccessCell(
      db,
      { subject: { type: 'group', id: qa.id }, projectId: 10, role: ProjectRole.VIEWER },
      avery,
    );
    await setProjectAccessCell(
      db,
      { subject: { type: 'user', id: 3 }, projectId: null, role: ProjectRole.VIEWER },
      avery,
    );
    await setGroupMembers(db, qa.id, [2], avery);
    await setGroupMembers(db, other.id, [2], avery);
    const { items } = await listProjectAuditEvents(db, 10, {});
    expect(items.map((e) => [e.action, e.subjectName])).toEqual([
      ['group.members-changed', 'QA'],
      ['access.changed', 'sam'],
      ['access.changed', 'QA'],
    ]);
    expect(items.every((e) => e.ip === null && e.apiKeyName === null)).toBe(true);
  });

  test("a user's change names what changed, never the new email address", async () => {
    await updateUserAccount(
      db,
      2,
      { email: 'robin@example.com', role: InstanceRole.ADMINISTRATOR },
      { ...avery, access: ADMIN },
      { guardLastAdministrator: true },
    );
    const [event] = await all();
    expect(event).toMatchObject({
      action: 'user.updated',
      subjectName: 'robin',
      details: { email: true, roleFrom: 'member', roleTo: 'administrator' },
    });
    expect(JSON.stringify(event!.details)).not.toContain('robin@example.com');
  });

  test('an API key is recorded by its name and prefix, never its hash', async () => {
    await createUserApiKeyRecord(db, 2, { name: 'CI', hash: 'secret-hash', prefix: 'ab12cd34' }, avery);
    const [key] = await db.select().from(schema.apiKeys);
    await deleteUserApiKeyRecord(db, 2, key!.id, avery);
    const events = await all();
    expect(events.map((e) => [e.action, e.subjectName, e.details?.key, e.details?.prefix])).toEqual([
      ['api-key.revoked', 'robin', 'CI', 'ab12cd34'],
      ['api-key.created', 'robin', 'CI', 'ab12cd34'],
    ]);
    expect(JSON.stringify(events)).not.toContain('secret-hash');
  });
});

describe('settings, credentials, connections and channels', () => {
  const jenkins = {
    name: 'Jenkins',
    description: null,
    service: 'ci-server' as const,
    user: 'bot',
    destination: 'https://ci.example.com/job/',
    scope: { allProjects: true as const },
    allowedInputs: null,
    customRequests: false,
    disabled: false,
  };

  test('a credential’s change names its fields and a replaced secret, and nothing when none changed', async () => {
    const id = await insertCredential(db, jenkins, 'sealed-secret', 1);
    const before = (await loadCredentialRecord(db, id))!;
    await updateCredential(db, id, { disabled: true, name: 'Jenkins bot' }, 'sealed-again');
    const after = (await loadCredentialRecord(db, id))!;
    const event = credentialUpdatedEvent(after, { before, secretReplaced: true })!;
    expect(event).toMatchObject({
      subject: { type: 'credential', id, name: 'Jenkins bot' },
      details: { service: 'ci-server', host: 'ci.example.com', changed: ['name', 'disabled', 'secret'] },
    });
    expect(describeAuditEvent(entryOf(event))).toBe('Changed the credential “Jenkins bot”: name, disabled, secret');
    expect(credentialUpdatedEvent(after, { before: after, secretReplaced: false })).toBeNull();
    const moved = credentialUpdatedEvent(after, { before, secretReplaced: false, tokensRemoved: true })!;
    expect(describeAuditEvent(entryOf(moved))).toBe(
      'Changed the credential “Jenkins bot”: name, disabled; everyone’s own tokens were removed',
    );
  });

  test('a credential saved by another form records its creation, then what changed, and nothing when nothing did', async () => {
    const id = await insertCredential(db, jenkins, 'sealed-secret', 1);
    await recordCredentialSaved(db, avery, id, null, false);
    const before = (await loadCredentialRecord(db, id))!;
    await recordCredentialSaved(db, avery, id, before, false);
    await updateCredential(db, id, { user: 'robot' }, 'sealed-again');
    await recordCredentialSaved(db, avery, id, before, true);
    const events = await all();
    expect(events.map((e) => [e.action, e.details?.changed ?? null])).toEqual([
      ['credential.updated', ['user', 'secret']],
      ['credential.created', null],
    ]);
    expect(describeAuditEvent(events[1]!)).toBe('Created the credential “Jenkins” (CI server, for ci.example.com)');
  });

  test('a credential deleted with what named it is recorded, and one still named elsewhere is kept', async () => {
    const id = await insertCredential(db, jenkins, 'sealed-secret', 1);
    expect(await deleteCredentialIfUnused(db, id, avery)).toBe(true);
    expect((await all()).map((e) => [e.action, e.subjectId, e.subjectName])).toEqual([
      ['credential.deleted', id, 'Jenkins'],
    ]);
    expect(await deleteCredentialIfUnused(db, id, avery)).toBe(false);
    expect(await all()).toHaveLength(1);
  });

  test('a project’s change names the fields that differ and those they change in turn, never a value', async () => {
    const before = await projectSettingsSnapshot(db, 10);
    await updateProject(db, 10, {
      label: 'Web shop',
      runVariables: [{ name: 'API_TOKEN', value: 'hunter2' }],
      description: null,
    });
    await recordProjectUpdated(db, avery, 10, before, { label: 'Web shop', runVariables: [], description: null });
    const [event] = await all();
    expect(event).toMatchObject({
      action: 'project.updated',
      projectId: 10,
      details: { project: 'Web shop', changed: ['label', 'runVariables'] },
    });
    expect(describeAuditEvent(event!)).toBe('Changed the settings of the project Web shop: label, run variables');
    expect(JSON.stringify(event)).not.toContain('hunter2');
    await recordProjectUpdated(db, avery, 10, await projectSettingsSnapshot(db, 10), { label: 'Web shop' });
    expect(await all()).toHaveLength(1);
  });

  test('a project section is recorded when it changed, and not when it was saved as it was', async () => {
    let decisions: Record<string, string> = {};
    const save = (next: Record<string, string>) =>
      saveProjectSection(
        db,
        avery,
        10,
        'capabilities',
        async () => decisions,
        async () => (decisions = next),
      );
    await save({ scm: 'declined' });
    await save({ scm: 'declined' });
    const events = await all();
    expect(events.map((e) => [e.action, e.details?.changed])).toEqual([['project.updated', ['capabilities']]]);
    expect(describeAuditEvent(events[0]!)).toBe('Changed the settings of the project web: capabilities');
  });

  test('an environment’s change names the fields that differ, never its place in the list or a variable’s value', async () => {
    const created = await createEnvironment(db, 10, { key: 'staging', name: 'Staging' });
    if (!created.ok) throw new Error(created.problems.join(' '));
    const before = created.environment;
    const moved = await updateEnvironment(db, 10, before.id, { position: 3 });
    if (!moved.ok) throw new Error(moved.problems.join(' '));
    expect(await environmentUpdatedEvent(db, 10, before, moved.environment)).toBeNull();
    const edited = await updateEnvironment(db, 10, before.id, {
      key: 'staging',
      name: 'Staging',
      description: 'Before release',
      protected: true,
      requiredTags: ['@staging'],
      runVariables: [{ name: 'API_TOKEN', value: 'hunter2' }],
    });
    if (!edited.ok) throw new Error(edited.problems.join(' '));
    const event = (await environmentUpdatedEvent(db, 10, before, edited.environment))!;
    expect(event.details).toEqual({
      project: 'web',
      environment: 'staging',
      changed: ['description', 'runVariables', 'protected', 'requiredTags'],
    });
    expect(JSON.stringify(event)).not.toContain('hunter2');
    expect(describeAuditEvent(entryOf(event))).toBe(
      'Changed the environment staging of web: description, run variables, protected, required tags',
    );
  });

  test('a project’s history holds its settings and environments, not the instance’s credentials or connections', async () => {
    await recordAuditEvent(
      db,
      avery,
      await projectSectionEvent(db, 10, { action: 'project.updated', changed: ['urlPatterns'] }),
    );
    await recordAuditEvent(
      db,
      avery,
      await projectSectionEvent(db, 10, { action: 'project.environment-created', environment: 'qa' }),
    );
    await recordAuditEvent(
      db,
      avery,
      await projectSectionEvent(db, 11, { action: 'project.updated', changed: ['label'] }),
    );
    await recordAuditEvent(
      db,
      avery,
      connectionAuditEvent('connection.created', { id: 3, name: 'Jira', provider: 'jira' }),
    );
    await recordAuditEvent(db, avery, settingsChangedEvent('ci-cost', { cost: 1 }, { cost: 2 })!);
    const { items } = await listProjectAuditEvents(db, 10, {});
    expect(items.map((e) => e.action)).toEqual(['project.environment-created', 'project.updated']);
  });

  test('a settings page names the fields that changed, and nothing when none did', () => {
    expect(
      settingsChangedEvent('auto-heal', { enabled: false, maxOpenPrs: 3 }, { enabled: true, maxOpenPrs: 5 }),
    ).toEqual({
      action: 'settings.changed',
      subject: { type: 'instance' },
      details: { area: 'auto-heal', changed: ['enabled', 'maxOpenPrs'] },
    });
    expect(settingsChangedEvent('default-dashboard', 'overview', 'overview')).toBeNull();
    expect(settingsChangedEvent('default-dashboard', null, 'saved:4')?.details).toEqual({
      area: 'default-dashboard',
      changed: [],
    });
  });

  test('a connection and a channel keep a host and a type, never a token or a webhook address', () => {
    const before = { id: 3, name: 'Jira', provider: 'jira', baseUrl: 'https://acme.atlassian.net/?token=abc' };
    const connection = connectionAuditEvent('connection.created', before);
    expect(connection.details).toEqual({ provider: 'jira', host: 'acme.atlassian.net' });
    expect(describeAuditEvent(entryOf(connection))).toBe('Connected Jira as “Jira”, at acme.atlassian.net');
    expect(connectionUpdatedEvent(before, { ...before })).toBeNull();
    expect(connectionUpdatedEvent(before, { ...before, name: 'Jira Cloud' })?.details).toEqual({
      provider: 'jira',
      host: 'acme.atlassian.net',
      changed: ['name'],
    });
    const channel = channelAuditEvent('channel.created', { id: 5, name: 'Alerts', type: 'slack', userId: null });
    expect(channel.details).toEqual({ type: 'slack', everyone: true });
    expect(describeAuditEvent(entryOf(channel))).toBe('Created the Slack channel “Alerts” for everyone');
  });
});

/** An event as the log lists it, from what a handler records. */
function entryOf(event: {
  action: string;
  subject?: { type: string; id?: number | null; name?: string | null };
  details?: Record<string, unknown>;
}): AuditEventEntry {
  return {
    id: 1,
    action: event.action,
    actorKind: 'user',
    actorUserId: 1,
    actorName: 'avery',
    apiKeyName: null,
    subjectType: event.subject?.type ?? null,
    subjectId: event.subject?.id ?? null,
    subjectName: event.subject?.name ?? null,
    projectId: null,
    projectName: null,
    details: event.details ?? null,
    ip: null,
    createdAt: new Date(0).toISOString(),
  };
}

describe('what the log shows', () => {
  const entry = (fields: Partial<AuditEventEntry>): AuditEventEntry => ({
    id: 1,
    action: 'auth.sign-in',
    actorKind: 'user',
    actorUserId: 1,
    actorName: 'avery',
    apiKeyName: null,
    subjectType: 'user',
    subjectId: 2,
    subjectName: 'robin',
    projectId: null,
    projectName: null,
    details: null,
    ip: null,
    createdAt: new Date(0).toISOString(),
    ...fields,
  });

  test('every action reads as a sentence of its own, even without its details', () => {
    for (const action of AUDIT_ACTIONS) {
      const sentence = describeAuditEvent(entry({ action }));
      expect(sentence).not.toBe(action);
      expect(sentence).not.toMatch(/undefined|null/);
    }
  });

  test('the events of settings, projects, credentials, connections and channels read as sentences', () => {
    const project = { subjectType: 'project', subjectName: 'Web shop' };
    const cases: [Partial<AuditEventEntry>, string][] = [
      [
        { action: 'settings.changed', details: { area: 'ai', changed: ['diagnosis', 'customInstructions'] } },
        'Changed the AI settings: diagnosis, custom instructions',
      ],
      [
        { action: 'settings.changed', details: { area: 'source-control', changed: ['scmCredentials'] } },
        'Changed the source control settings: SCM credentials',
      ],
      [
        { action: 'settings.changed', details: { area: 'capabilities', changed: ['green-samples', 'pr-feedback'] } },
        'Changed the capabilities settings: green samples, PR feedback',
      ],
      [{ action: 'project.created', ...project }, 'Created the project Web shop'],
      [
        {
          action: 'project.updated',
          ...project,
          details: { changed: ['ciRerun', 'defaultEnvironmentId', 'openApiUrl'] },
        },
        'Changed the settings of the project Web shop: CI actions, default environment, OpenAPI URL',
      ],
      [{ action: 'project.deleted', ...project }, 'Deleted the project Web shop'],
      [
        { action: 'project.environment-created', ...project, details: { environment: 'staging' } },
        'Created the environment staging of Web shop',
      ],
      [
        { action: 'project.environment-deleted', ...project, details: { environment: 'staging' } },
        'Deleted the environment staging of Web shop',
      ],
      [{ action: 'credential.deleted', subjectName: 'Jenkins' }, 'Deleted the credential “Jenkins”'],
      [
        { action: 'credential.token-saved', subjectName: 'GitLab', details: { owner: 'robin' } },
        'Saved robin’s own token for the credential “GitLab”',
      ],
      [
        { action: 'credential.tokens-removed', subjectName: 'GitLab', details: { owner: 'robin' } },
        'Removed robin’s own token for the credential “GitLab”',
      ],
      [
        { action: 'credential.tokens-removed', subjectName: 'GitLab', details: { count: 3 } },
        'Removed everyone’s own tokens for the credential “GitLab”',
      ],
      [
        { action: 'connection.updated', subjectName: 'Jira', details: { changed: ['baseUrl', 'credentialId'] } },
        'Changed the connection “Jira”: base URL, credential',
      ],
      [
        { action: 'connection.deleted', subjectName: 'Jira', details: { credentialDeleted: true } },
        'Removed the connection “Jira” and its credential',
      ],
      [
        { action: 'connection.webhook-token-set', subjectName: 'Jira' },
        'Set a new webhook token for the connection “Jira”',
      ],
      [
        { action: 'connection.webhook-token-cleared', subjectName: 'Jira' },
        'Removed the webhook token of the connection “Jira”',
      ],
      [
        { action: 'channel.deleted', subjectName: 'Alerts', details: { type: 'slack', credentialDeleted: true } },
        'Deleted the channel “Alerts” and its credential',
      ],
    ];
    for (const [fields, sentence] of cases) expect(describeAuditEvent(entry(fields))).toBe(sentence);
  });

  test('a field’s key reads as words', () => {
    expect(
      [
        'defaultBranch',
        'maxOpenPrs',
        'green-samples',
        'defaultEnvironmentId',
        'externalIdUrl',
        'recommendedFloorMs',
        'ciRerun',
        'scmCredentials',
      ].map(fieldWords),
    ).toEqual([
      'default branch',
      'max open PRs',
      'green samples',
      'default environment',
      'external ID URL',
      'recommended floor',
      'CI actions',
      'SCM credentials',
    ]);
  });

  test('the API’s filters offer the kinds and subjects the log knows', () => {
    const route = readFileSync(fileURLToPath(new URL('../../server/api/audit-events.get.ts', import.meta.url)), 'utf8');
    const enums = [...route.matchAll(/enum: \[([^\]]*)\]/g)].map((m) =>
      [...m[1]!.matchAll(/'([^']+)'/g)].map((v) => v[1]),
    );
    expect(enums).toEqual([[...AUDIT_CATEGORIES], [...AUDIT_SUBJECT_TYPES]]);
  });

  test('a role change names the subject, both roles and the project', () => {
    expect(
      describeAuditEvent(
        entry({ action: 'access.changed', projectName: 'web', details: { from: 'viewer', to: 'maintainer' } }),
      ),
    ).toBe('Changed robin from Viewer to Maintainer on web');
    expect(
      describeAuditEvent(
        entry({
          action: 'access.changed',
          subjectType: 'group',
          subjectName: 'QA',
          details: { from: null, to: 'viewer', allProjects: true },
        }),
      ),
    ).toBe('Gave the group QA Viewer on all projects');
  });

  test('names the actor, the key they used, the operator and anonymous callers', () => {
    expect(auditActorLabel(entry({ apiKeyName: 'CI' }))).toBe('avery (API key “CI”)');
    expect(auditActorLabel(entry({ actorKind: 'operator', actorName: null }))).toBe('The operator');
    expect(auditActorLabel(entry({ actorKind: 'anonymous', actorName: null }))).toBe('Someone not signed in');
    expect(auditActorLabel(entry({ actorName: null }))).toBe('A deleted user');
  });

  test('the docs list every kind of event the filter offers, by its label', () => {
    const page = readFileSync(fileURLToPath(new URL('../../../docs/operate/audit-log.md', import.meta.url)), 'utf8');
    const kinds = [...page.matchAll(/^\| ([^|]+?) +\| [^|]+ \|$/gm)]
      .map((m) => m[1]!.trim())
      .filter((kind) => kind !== 'Kind' && !kind.startsWith('---'));
    expect(kinds).toEqual(AUDIT_CATEGORIES.map((category) => AUDIT_CATEGORY_LABELS[category]));
  });

  test('reads the filters of a query string, dropping what it does not know', () => {
    expect(
      parseAuditEventsFilter({ category: 'auth', action: 'nope', projectId: '12abc', before: '40', limit: '5000' }),
    ).toEqual({
      category: 'auth',
      action: undefined,
      actorUserId: undefined,
      subjectType: undefined,
      subjectId: undefined,
      projectId: undefined,
      from: undefined,
      to: undefined,
      before: 40,
      limit: 1000,
    });
    // An id past PostgreSQL's serial range, and a subject id without its type, are dropped.
    expect(parseAuditEventsFilter({ before: '3000000000', subjectId: '4' })).toMatchObject({
      before: undefined,
      subjectId: undefined,
    });
  });
});
