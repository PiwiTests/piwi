import type { APIRequestContext } from '@playwright/test';
import { test, expect } from './fixtures';
import { waitForHydration } from './utils';

// Settings → Audit log end to end: a group created, given a member and deleted through the API shows in the log as
// sentences, a channel's events keep its type and never its address, the kind filter keeps them, and Export saves a
// workbook. Auth is off on this server, so the events are made by someone not signed in.

const GROUP = 'audit-log-spec-group';
const CHANNEL = 'audit-log-spec-channel';
const MEMBER = { username: 'audit-log-spec-member', password: 'auditlogpassword123', role: 'member' };

async function cleanUp(request: APIRequestContext) {
  const { groups } = (await (await request.get('/api/groups')).json()) as { groups: { id: number; name: string }[] };
  for (const group of groups) if (group.name === GROUP) await request.delete(`/api/groups/${group.id}`);
  const { items } = (await (await request.get('/api/users')).json()) as { items: { id: number; username: string }[] };
  for (const user of items) if (user.username === MEMBER.username) await request.delete(`/api/users/${user.id}`);
  const channels = (await (await request.get('/api/channels')).json()) as { items: { id: number; name: string }[] };
  for (const channel of channels.items)
    if (channel.name === CHANNEL) await request.delete(`/api/channels/${channel.id}`);
}

test.describe.serial('Audit log', () => {
  let groupId: number;

  test.beforeAll(async ({ request }) => {
    await cleanUp(request);
    const user = await request.post('/api/users', { data: MEMBER });
    expect(user.ok()).toBeTruthy();
    const memberId = ((await user.json()) as { user: { id: number } }).user.id;
    const created = await request.post('/api/groups', { data: { name: GROUP } });
    expect(created.ok()).toBeTruthy();
    groupId = ((await created.json()) as { group: { id: number } }).group.id;
    expect((await request.put(`/api/groups/${groupId}/members`, { data: { userIds: [memberId] } })).ok()).toBeTruthy();
    expect((await request.delete(`/api/groups/${groupId}`)).ok()).toBeTruthy();
  });

  test.afterAll(async ({ request }) => cleanUp(request));

  test('the API answers the group’s events, newest first, by kind', async ({ request }) => {
    const answer = await request.get('/api/audit-events', {
      params: { category: 'group', subjectType: 'group', subjectId: groupId },
    });
    expect(answer.ok()).toBeTruthy();
    const { items } = (await answer.json()) as { items: { action: string; subjectName: string; actorKind: string }[] };
    expect(items.map((item) => [item.action, item.subjectName])).toEqual([
      ['group.deleted', GROUP],
      ['group.members-changed', GROUP],
      ['group.created', GROUP],
    ]);
    expect(items.every((item) => item.actorKind === 'anonymous')).toBe(true);
  });

  test('a channel created and deleted is in the log by its type, never by its webhook address', async ({ request }) => {
    const created = await request.post('/api/channels', {
      data: { name: CHANNEL, type: 'webhook', config: { url: 'https://hooks.example.com/piwi?token=hidden' } },
    });
    expect(created.ok()).toBeTruthy();
    const id = ((await created.json()) as { channel: { id: number } }).channel.id;
    expect((await request.delete(`/api/channels/${id}`)).ok()).toBeTruthy();
    const answer = await request.get('/api/audit-events', { params: { subjectType: 'channel', subjectId: id } });
    const { items } = (await answer.json()) as { items: { action: string; details: Record<string, unknown> }[] };
    expect(items.map((item) => [item.action, item.details])).toEqual([
      ['channel.deleted', { type: 'webhook', everyone: true }],
      ['channel.created', { type: 'webhook', everyone: true }],
    ]);
    expect(JSON.stringify(items)).not.toContain('hooks.example.com');
  });

  test('the page shows the events as sentences, filters them and exports them', async ({ page }) => {
    await page.goto('/settings/audit-log');
    await waitForHydration(page);
    const log = page.getByTestId('audit-event-list');
    // The log outlives a run: the newest event of each kind is this run's.
    await expect(
      log
        .getByTestId('audit-event')
        .filter({ hasText: `Deleted the group ${GROUP}` })
        .first(),
    ).toBeVisible();
    await expect(
      log
        .getByTestId('audit-event')
        .filter({ hasText: `Changed the members of the group ${GROUP}: added ${MEMBER.username}` })
        .first(),
    ).toBeVisible();

    await log.getByRole('combobox', { name: 'Filter the log by kind of event' }).click();
    await page.getByRole('option', { name: 'Users' }).click();
    await expect(
      log
        .getByTestId('audit-event')
        .filter({ hasText: `Created ${MEMBER.username} as Member` })
        .first(),
    ).toBeVisible();
    await expect(log.getByTestId('audit-event').filter({ hasText: GROUP })).toHaveCount(0);

    const download = page.waitForEvent('download');
    await log.getByRole('button', { name: 'Export' }).click();
    expect((await download).suggestedFilename()).toBe('piwi-audit-log.xlsx');
  });
});
