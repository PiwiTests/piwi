import { afterEach, describe, expect, test, vi } from 'vitest';
import { fetchBatchedDashboardWidget } from '../../app/utils/dashboard-widget-batch';

function ndjson(lines: unknown[], status = 200): Response {
  return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(''), {
    status,
    headers: { 'content-type': 'application/x-ndjson' },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('the widgets of a dashboard asked for in one tick', () => {
  test('share one request and each get their line', async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      ndjson([
        { key: 'b', data: { n: 2 } },
        { key: 'a', error: { statusCode: 404, message: 'Widget not found in this dashboard' } },
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const a = fetchBatchedDashboardWidget('/demo/', 'd1', 'a', { period: 'last-30d' });
    const b = fetchBatchedDashboardWidget('/demo/', 'd1', 'b', { period: 'last-30d' });
    const b2 = fetchBatchedDashboardWidget('/demo/', 'd1', 'b', { period: 'last-30d' });
    await expect(b).resolves.toEqual({ n: 2 });
    await expect(b2).resolves.toEqual({ n: 2 });
    await expect(a).rejects.toMatchObject({ statusCode: 404, data: { message: 'Widget not found in this dashboard' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('/demo/api/dashboards/d1/widgets?period=last-30d&keys=a%2Cb');
  });

  test('another scope is another request', async () => {
    const fetchMock = vi.fn(async (url: string) => ndjson([{ key: 'a', data: { url } }]));
    vi.stubGlobal('fetch', fetchMock);
    await Promise.all([
      fetchBatchedDashboardWidget('/', 'd1', 'a', { period: 'last-7d' }),
      fetchBatchedDashboardWidget('/', 'd1', 'a', { period: 'last-30d' }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a refused request, or a widget left unanswered, fails with a message', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ message: 'Dashboard not found' }, { status: 404 }));
    await expect(fetchBatchedDashboardWidget('/', 'gone', 'a', {})).rejects.toMatchObject({
      statusCode: 404,
      message: 'Dashboard not found',
    });

    vi.stubGlobal('fetch', async () => ndjson([{ key: 'a', data: 1 }]));
    const a = fetchBatchedDashboardWidget('/', 'd1', 'a', {});
    const b = fetchBatchedDashboardWidget('/', 'd1', 'b', {});
    await expect(a).resolves.toBe(1);
    await expect(b).rejects.toMatchObject({ statusCode: 500 });
  });
});
