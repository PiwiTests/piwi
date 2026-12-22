import { afterEach, expect, test, vi } from 'vitest';
import { GitLabProvider } from '../../server/utils/scm/GitLabProvider';

/** Which merge request note the run summary edits on GitLab: Piwi's own, never one that only carries its marker. */

const MARKER = '<!-- piwi-dashboard:run-summary project=3 -->';
const NOTES = 'https://gitlab.com/api/v4/projects/acme%2Fshop/merge_requests/5/notes';

afterEach(() => vi.unstubAllGlobals());

/** Post the summary over `notes` with a token of the account 7; the request that wrote it. */
async function post(notes: unknown[], recorded?: string[]): Promise<string> {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const body = String(url).endsWith('/user') ? { id: 7 } : init?.method ? { id: 1 } : notes;
    return new Response(JSON.stringify(body));
  });
  await new GitLabProvider('gitlab.com', 'acme/shop', 'tok').postPullRequestComment(5, MARKER, `${MARKER}\nbody`, {
    recorded,
  });
  return calls.at(-1)!;
}

test('edits the note its own account wrote, past one by somebody else', async () => {
  const forged = { id: 20, body: MARKER, author: { id: 8 } };
  expect(await post([forged, { id: 21, body: MARKER, author: { id: 7 } }])).toBe(`PUT ${NOTES}/21`);
  expect(await post([forged])).toBe(`POST ${NOTES}`);
  expect(await post([{ id: 22, body: MARKER, system: true, author: { id: 7 } }])).toBe(`POST ${NOTES}`);
});

test('edits the note recorded as its own, whichever account wrote it', async () => {
  expect(await post([{ id: 23, body: MARKER, author: { id: 9 } }], ['23'])).toBe(`PUT ${NOTES}/23`);
});
