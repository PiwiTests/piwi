import { afterEach, describe, expect, test, vi } from 'vitest';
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

describe('a long thread', () => {
  const chatter = { id: 1, body: 'chatter', author: { id: 8 } };

  /** Post the summary over note pages, null for one GitLab fails to answer; each request made. */
  async function postOver(pages: Array<unknown[] | null>, recorded?: string[]): Promise<string[]> {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const page = Number(url.searchParams.get('page'));
      calls.push(`${init?.method ?? 'GET'} ${url.pathname.split('/').at(-1)}${page ? ` ${page}` : ''}`);
      if (url.pathname.endsWith('/user')) return Response.json({ id: 7 });
      if (init?.method) return Response.json({ id: 1 });
      expect(url.searchParams.get('sort')).toBe('asc');
      const notes = pages[page - 1];
      return notes
        ? Response.json(notes, { headers: { 'x-next-page': page < pages.length ? String(page + 1) : '' } })
        : new Response('', { status: 502 });
    });
    await new GitLabProvider('gitlab.com', 'acme/shop', 'tok').postPullRequestComment(5, MARKER, `${MARKER}\nbody`, {
      recorded,
    });
    return calls;
  }

  test('is read to its last page, past a page short of the notes the token cannot see', async () => {
    expect(await postOver([[chatter], [{ id: 31, body: MARKER, author: { id: 7 } }]])).toEqual([
      'GET notes 1',
      'GET notes 2',
      'GET user',
      'PUT 31',
    ]);
  });

  test('gets no second note when a page could not be read, and an edit when the note was found', async () => {
    expect(await postOver([null])).toEqual(['GET notes 1']);
    expect(await postOver([[chatter], null])).toEqual(['GET notes 1', 'GET notes 2']);
    expect(await postOver([[{ id: 32, body: MARKER }], null], ['32'])).toEqual([
      'GET notes 1',
      'GET notes 2',
      'PUT 32',
    ]);
  });

  test('gets no second note when it runs past the pages read', async () => {
    const calls = await postOver(Array.from({ length: 11 }, () => [chatter]));
    expect(calls).toEqual(Array.from({ length: 10 }, (_, i) => `GET notes ${i + 1}`));
  });
});
