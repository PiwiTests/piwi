import { describe, it, expect } from 'vitest';
import { failsOn, normalizePeriod, parseReportArgs, reportQuery, verdictTone } from '../src/cli/quality-report.js';

const env = { PIWI_DASHBOARD_URL: 'https://dash.example/', PIWI_API_KEY: 'k' };

describe('parseReportArgs', () => {
  it('defaults to the executive report as Markdown over the last 30 days', () => {
    const args = parseReportArgs([], env);
    expect(args).toMatchObject({
      serverUrl: 'https://dash.example',
      apiKey: 'k',
      dashboard: 'executive',
      format: 'md',
      period: 'last-30d',
      projects: [],
      failOn: null,
    });
  });

  it('reads the scope, the format and the output', () => {
    const args = parseReportArgs(
      [
        '--project',
        'checkout,7',
        '--period',
        '7d',
        '--format',
        'pdf',
        '--output',
        'r.pdf',
        '--lang',
        'fr',
        '--branch=main',
      ],
      env,
    );
    expect(args).toMatchObject({
      projects: ['checkout', '7'],
      period: 'last-7d',
      format: 'pdf',
      output: 'r.pdf',
      lang: 'fr',
      branches: 'main',
    });
  });

  it('refuses what it cannot send', () => {
    expect(() => parseReportArgs([], { PIWI_DESKTOP_CONFIG: '/nonexistent/desktop.json' })).toThrow(/dashboard URL/);
    expect(() => parseReportArgs(['--format', 'docx'], env)).toThrow(/--format/);
    expect(() => parseReportArgs(['--dashboard', 'my dashboard'], env)).toThrow(/--dashboard/);
    expect(() => parseReportArgs(['--format', 'pdf'], env)).toThrow(/--output/);
    expect(() => parseReportArgs(['--fail-on', 'good'], env)).toThrow(/--fail-on/);
    expect(() => parseReportArgs(['--lang', 'not a code'], env)).toThrow(/--lang/);
  });

  it('sends any dashboard name or saved dashboard id, and the dashboard refuses one it does not know', () => {
    expect(parseReportArgs(['--dashboard', 'gaps-digest'], env).dashboard).toBe('gaps-digest');
    expect(parseReportArgs(['--dashboard', '12'], env).dashboard).toBe('12');
  });

  it('sends any language code, and the dashboard says which it writes', () => {
    expect(parseReportArgs(['--lang', 'de'], env).lang).toBe('de');
    expect(parseReportArgs(['--lang', 'pt-BR'], env).lang).toBe('pt-BR');
  });
});

describe('reportQuery', () => {
  it('maps the arguments to the preview endpoint keys', () => {
    const args = parseReportArgs(
      ['--period', 'last-month', '--selection', 'smoke', '--compare', 'year', '--owner', 'payments'],
      env,
    );
    expect(Object.fromEntries(reportQuery(args, [3, 4], 'json'))).toEqual({
      dashboard: 'executive',
      format: 'json',
      period: 'last-month',
      projects: '3,4',
      compare: 'year',
      sel: 'smoke',
      owner: 'payments',
    });
  });
});

describe('normalizePeriod and failsOn', () => {
  it('expands day shorthands only', () => {
    expect(normalizePeriod('90d')).toBe('last-90d');
    expect(normalizePeriod('this-quarter')).toBe('this-quarter');
  });

  it('reads the verdict from the bundle, or from the header of a download', () => {
    const json = new TextEncoder().encode(JSON.stringify({ verdict: { tone: 'mixed' } }));
    expect(verdictTone(new Response(null), json, 'json')).toBe('mixed');
    const pdf = new Response(null, { headers: { 'X-Piwi-Verdict': 'bad' } });
    expect(verdictTone(pdf, new Uint8Array(), 'pdf')).toBe('bad');
    expect(verdictTone(new Response(null), new Uint8Array(), 'md')).toBeNull();
  });

  it('fails on bad, or on mixed and bad', () => {
    expect(failsOn('bad', 'bad')).toBe(true);
    expect(failsOn('mixed', 'bad')).toBe(false);
    expect(failsOn('mixed', 'mixed')).toBe(true);
    expect(failsOn('good', 'mixed')).toBe(false);
    expect(failsOn('bad', null)).toBe(false);
  });
});
