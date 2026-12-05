import { describe, test, expect } from 'vitest';
import { parseAnalyticsScope } from '#shared/analytics/scope';
import { cachedDashboardWidget, dropProjectWidgets } from '../../server/utils/dashboard-widget-cache';

function request(widgetKey: string, query: Record<string, string>, run: () => Promise<unknown>) {
  return { version: 'v1', widgetKey, scope: parseAnalyticsScope(query), run };
}

describe('the saved dashboards widget cache', () => {
  test('viewers asking at once share one computation', async () => {
    let runs = 0;
    let release!: (value: unknown) => void;
    const run = () => {
      runs++;
      return new Promise((resolve) => (release = resolve));
    };
    const answers = Promise.all(
      [1, 2, 3].map(() => cachedDashboardWidget(request('shared', { days: '30' }, run), 'all')),
    );
    release({ value: 42 });
    expect(await answers).toEqual([{ value: 42 }, { value: 42 }, { value: 42 }]);
    expect(runs).toBe(1);
  });

  test('a rolling period is one answer whatever the viewer’s time zone; a calendar one is not', async () => {
    let runs = 0;
    const run = async () => ++runs;
    await cachedDashboardWidget(request('rolling', { days: '30', tz: 'Europe/Paris' }, run), 'all');
    await cachedDashboardWidget(request('rolling', { days: '30', tz: 'Asia/Tokyo', locale: 'ja' }, run), 'all');
    expect(runs).toBe(1);
    await cachedDashboardWidget(request('calendar', { period: 'this-month', tz: 'Europe/Paris' }, run), 'all');
    await cachedDashboardWidget(request('calendar', { period: 'this-month', tz: 'Asia/Tokyo' }, run), 'all');
    expect(runs).toBe(3);
  });

  test('an answer a finished run made stale while it was computed is not kept', async () => {
    let runs = 0;
    let release!: (value: unknown) => void;
    const run = () => {
      runs++;
      return new Promise((resolve) => (release = resolve));
    };
    const first = cachedDashboardWidget(request('stale', { days: '7', projects: '5' }, run), 'all');
    dropProjectWidgets(5);
    release('old');
    expect(await first).toBe('old');
    const second = cachedDashboardWidget(request('stale', { days: '7', projects: '5' }, run), 'all');
    release('new');
    expect(await second).toBe('new');
    expect(runs).toBe(2);
  });
});
