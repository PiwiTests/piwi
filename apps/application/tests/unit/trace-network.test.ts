import { describe, expect, it } from 'vitest';
import type { TraceModelAction, TraceNetworkEntry } from '~~/types/api';
import { traceActionRows } from '~/utils/trace-action-list';
import {
  matchesNetworkText,
  networkTypeOf,
  requestActions,
  requestAsCurl,
  requestAsFetch,
  requestAsPlaywright,
  requestsAsHar,
  requestsStartedBy,
  sortRequests,
} from '~/utils/trace-network';

function entry(index: number, extra: Partial<TraceNetworkEntry> = {}): TraceNetworkEntry {
  return {
    index,
    method: 'GET',
    url: `https://shop.test/r${index}`,
    status: 200,
    requestHeaders: [],
    responseHeaders: [],
    start: index * 10,
    duration: 5,
    duringFailure: false,
    failed: false,
    ...extra,
  };
}

function action(id: string, start: number, end: number, extra: Partial<TraceModelAction> = {}): TraceModelAction {
  return {
    id,
    kind: 'api',
    title: id,
    start,
    end,
    has: { log: false, stack: false, dom: [], aria: [], screen: [] },
    ...extra,
  };
}

describe('networkTypeOf', () => {
  it('files a request by its resource type, else by its content type', () => {
    expect(networkTypeOf({ resourceType: 'xhr' })).toBe('fetch');
    expect(networkTypeOf({ resourceType: 'websocket' })).toBe('ws');
    expect(networkTypeOf({ resourceType: 'document' })).toBe('html');
    expect(networkTypeOf({ mimeType: 'font/woff2' })).toBe('font');
    expect(networkTypeOf({ api: true, mimeType: 'text/plain' })).toBe('fetch');
    expect(networkTypeOf({ resourceType: 'media', mimeType: 'video/mp4' })).toBeNull();
  });
});

describe('matchesNetworkText', () => {
  it('reads the method, address, status and content type, ignoring case and accents', () => {
    const request = entry(1, { url: 'https://shop.test/résumé', status: 404, mimeType: 'application/json' });
    expect(matchesNetworkText(request, 'RESUME')).toBe(true);
    expect(matchesNetworkText(request, '404')).toBe(true);
    expect(matchesNetworkText(request, 'json')).toBe(true);
    expect(matchesNetworkText(request, 'cart')).toBe(false);
    expect(matchesNetworkText(request, '  ')).toBe(true);
  });
});

describe('sortRequests', () => {
  it('sorts by a column either way, the list order breaking ties', () => {
    const list = [
      entry(0, { duration: 30, status: 500 }),
      entry(1, { duration: 10, status: 200 }),
      entry(2, { duration: 30, status: 200 }),
    ];
    expect(sortRequests(list, 'duration', false).map((e) => e.index)).toEqual([1, 0, 2]);
    expect(sortRequests(list, 'duration', true).map((e) => e.index)).toEqual([0, 2, 1]);
    expect(sortRequests(list, 'status', true).map((e) => e.index)).toEqual([0, 1, 2]);
    expect(sortRequests(list, 'name', true).map((e) => e.index)).toEqual([2, 1, 0]);
  });
});

describe('requestActions and requestsStartedBy', () => {
  // A step on page@1 running a click, an API call outside any page, then a step on page@2.
  const rows = traceActionRows([
    action('step@1', 1000, 1400, { kind: 'step', pageId: 'page@1' }),
    action('click@1', 1100, 1300, { parentId: 'step@1', pageId: 'page@1' }),
    action('api@1', 1500, 1600),
    action('step@2', 1700, 1800, { kind: 'step', pageId: 'page@2' }),
  ]);
  const requests = [
    entry(0, { start: 150, pageId: 'page@1' }),
    entry(1, { start: 550, api: true }),
    entry(2, { start: 350, pageId: 'page@1' }),
    entry(3, { start: 750, pageId: 'page@2' }),
    entry(4, { start: 900, pageId: 'page@1' }),
  ];

  it('finds the innermost action of the same page running when each request started, else the last before it', () => {
    const actions = requestActions(requests, rows, 1000);
    expect(actions.get(0)).toEqual({ id: 'click@1', title: 'click@1', during: true });
    expect(actions.get(1)).toEqual({ id: 'api@1', title: 'api@1', during: true });
    expect(actions.get(2)).toEqual({ id: 'step@1', title: 'step@1', during: true });
    expect(actions.get(3)).toEqual({ id: 'step@2', title: 'step@2', during: true });
    expect(actions.get(4)).toEqual({ id: 'click@1', title: 'click@1', during: false });
  });

  it('finds none without the clock the actions share', () => {
    expect(requestActions(requests, rows, undefined).size).toBe(0);
  });

  it('counts the requests an action started, under it or under an action it ran', () => {
    const actions = requestActions(requests, rows, 1000);
    expect([...requestsStartedBy(actions, rows, 'step@1')]).toEqual([0, 2, 4]);
    expect([...requestsStartedBy(actions, rows, 'click@1')]).toEqual([0, 4]);
    expect([...requestsStartedBy(actions, rows, 'step@2')]).toEqual([3]);
  });
});

describe('a request written out', () => {
  const post = entry(0, {
    method: 'POST',
    url: 'https://shop.test/api/pay?token=<hidden>',
    requestHeaders: [
      { name: ':authority', value: 'shop.test' },
      { name: 'Authorization', value: '[masked]' },
      { name: 'content-type', value: 'application/json' },
      { name: 'content-length', value: '12' },
      { name: 'Accept-Encoding', value: 'gzip, br' },
    ],
    requestPostData: `{"note":"it's paid"}`,
  });

  it('as a cURL command, quoting what the shell would read', () => {
    expect(requestAsCurl(post)).toBe(
      [
        "curl 'https://shop.test/api/pay?token=<hidden>'",
        "-X 'POST'",
        "-H 'Authorization: [masked]'",
        "-H 'content-type: application/json'",
        `--data-raw '{"note":"it'\\''s paid"}'`,
        '--compressed',
      ].join(' \\\n  '),
    );
    expect(requestAsCurl(entry(1))).toBe("curl 'https://shop.test/r1'");
  });

  it('quotes a method the page made up, so pasting the command runs nothing else', () => {
    expect(requestAsCurl(entry(1, { method: '`id`|x' }))).toContain("-X '`id`|x'");
  });

  it('keeps a GET with a body a GET in cURL and Playwright; fetch sends none', () => {
    const get = entry(1, { requestPostData: '{"q":1}' });
    expect(requestAsCurl(get)).toContain("-X 'GET'");
    expect(requestAsPlaywright(get)).toContain('data: ');
    expect(requestAsFetch(get)).not.toContain('body');
  });

  it('as a fetch call and a Playwright call', () => {
    expect(requestAsFetch(post)).toContain('await fetch("https://shop.test/api/pay?token=<hidden>", {');
    expect(requestAsFetch(post)).toContain(`body: ${JSON.stringify(post.requestPostData)},`);
    expect(requestAsFetch(post)).not.toContain('content-length');
    expect(requestAsPlaywright(post)).toContain('await page.request.fetch(');
    expect(requestAsPlaywright(post)).toContain('data: ');
    expect(requestAsPlaywright({ ...post, api: true })).toContain('await request.fetch(');
    expect(requestAsFetch(entry(1))).toBe('await fetch("https://shop.test/r1");');
  });

  it('as a HAR log, placing a request without a recorded start by the list’s origin', () => {
    const har = JSON.parse(requestsAsHar([post, entry(1, { startedDateTime: '2026-07-11T15:51:00.000Z' })], 0));
    expect(har.log.version).toBe('1.2');
    expect(har.log.entries).toHaveLength(2);
    expect(har.log.entries[0].startedDateTime).toBe(new Date(0).toISOString());
    expect(har.log.entries[0].request.postData).toEqual({ mimeType: 'application/json', text: post.requestPostData });
    expect(har.log.entries[0].request.headers).toContainEqual({ name: 'Authorization', value: '[masked]' });
    expect(har.log.entries[1].startedDateTime).toBe('2026-07-11T15:51:00.000Z');
  });

  it('lists the pages its requests name, and places a request without a start by one that has it', () => {
    const har = JSON.parse(
      requestsAsHar([
        entry(0, { pageId: 'page@1', start: 0, startedDateTime: '2026-07-11T15:51:00.000Z' }),
        entry(1, { pageId: 'page@1', start: 250 }),
      ]),
    );
    expect(har.log.pages).toEqual([
      { startedDateTime: '2026-07-11T15:51:00.000Z', id: 'page@1', title: '', pageTimings: {} },
    ]);
    expect(har.log.entries[1].startedDateTime).toBe('2026-07-11T15:51:00.250Z');
  });
});
