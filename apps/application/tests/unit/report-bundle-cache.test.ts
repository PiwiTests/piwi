import { describe, expect, test, vi } from 'vitest';
import { parseAnalyticsScope } from '#shared/analytics/scope';

const collect = vi.hoisted(() => ({ calls: 0 }));
vi.mock('#shared/reports/collect', () => ({
  collectReportBundle: async () => ({ title: `report ${++collect.calls}`, limits: [] as string[] }),
}));

const { cachedReportBundle, dropProjectReportBundles } = await import('../../server/utils/reports/bundle-cache');

const options = (projects: string) => ({
  dashboard: 'overview' as const,
  scope: parseAnalyticsScope({ period: 'last-30d', projects }),
  access: 'all' as const,
  language: 'en' as const,
});

describe('the report bundle cache', () => {
  test('a preview, its downloads and its snapshot compute the report once, each with its own copy', async () => {
    const preview = await cachedReportBundle({} as any, options('1'));
    const download = await cachedReportBundle({} as any, options('1'));
    expect(collect.calls).toBe(1);
    expect(download).toEqual(preview);
    (download as any).limits.push('changed by one caller');
    expect(((await cachedReportBundle({} as any, options('1'))) as any).limits).toEqual([]);
  });

  test('another scope is another report, and a finished run drops the reports that read its project', async () => {
    const before = collect.calls;
    await cachedReportBundle({} as any, options('2'));
    expect(collect.calls).toBe(before + 1);
    dropProjectReportBundles(3);
    await cachedReportBundle({} as any, options('2'));
    expect(collect.calls).toBe(before + 1);
    dropProjectReportBundles(2);
    await cachedReportBundle({} as any, options('2'));
    expect(collect.calls).toBe(before + 2);
  });
});
