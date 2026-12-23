/**
 * `piwi report` — print a quality report from the dashboard.
 *
 * Calls `GET /api/reports/preview` with the API key and writes the result to
 * stdout or a file, so a team that already has a CI scheduler can post the
 * Markdown to a channel every week, or attach the PDF to a release.
 *
 * Exit codes follow `piwi gate`:
 *   0  the report was written
 *   1  the report was written and its verdict is at or below `--fail-on`
 *   2  no report (bad arguments, unreachable dashboard)
 */
import * as fs from 'node:fs';
import {
  CONNECTION_OPTIONS,
  NO_DASHBOARD,
  connectionFlags,
  readCliArgs,
  wantsHelp,
} from '../internal/support/cli-args.js';
import { resolveCliConnection } from '../internal/support/connection.js';
import { dashboardBytes } from '../internal/support/dashboard-request.js';
import { resolveProjectId } from '../internal/support/selection-client.js';
import { printableJson, writeData } from '../internal/support/terminal.js';

const EXIT_OK = 0;
const EXIT_VERDICT = 1;
const EXIT_ERROR = 2;

/** How long the dashboard may take to write a report: a PDF of many projects takes minutes. */
const REPORT_TIMEOUT_MS = 300_000;

const FORMATS = ['md', 'json', 'html', 'pdf', 'xlsx'] as const;
type Tone = 'good' | 'mixed' | 'bad';

const USAGE = `
piwi report — print a quality report from the dashboard

Usage:
  npx @piwitests/reporter report [options]

Connection:
  --server-url <url>     Dashboard URL                 (env PIWI_DASHBOARD_URL, .env, the desktop app)
  --api-key <key>        API key                       (env PIWI_API_KEY, .env)

What to report:
  --project <names|ids>  Comma-separated projects (default: every project you can see)
  --period <period>      7d, 30d (default), last-month, this-quarter, 2026-08-01..2026-08-31, …
  --compare <mode>       previous (default), year, none
  --dashboard <name|id>  executive (default), engineering, overview, team, gaps-digest, or a saved dashboard's id
  --branch <names>       Comma-separated branches (default: each project's default branch)
  --environment <names>  Comma-separated environments
  --selection <key>      Only the tests of this selection
  --owner <team>         Only the tests this team owns (the team dashboard needs it)
  --lang <code>          Report language, such as en or fr (default: the dashboard's default)

Output:
  --format <fmt>         md (default), json, html, pdf, xlsx
  --output <file>        Write to a file instead of stdout (required for pdf and xlsx)
  --fail-on <tone>       Exit 1 when the verdict is bad, or mixed or bad (--fail-on mixed)
  -h, --help             Show this help

Exit codes: 0 written, 1 written and the verdict is at or below --fail-on, 2 no report.
`.trim();

export interface ReportArgs {
  serverUrl: string;
  apiKey: string | null;
  projects: string[];
  period: string;
  compare: string | null;
  /** A built-in dashboard's name or a saved dashboard's id; the dashboard refuses one it does not know. */
  dashboard: string;
  branches: string | null;
  environments: string | null;
  selection: string | null;
  owner: string | null;
  /** A language code; the dashboard says which languages it writes. */
  lang: string | null;
  format: (typeof FORMATS)[number];
  output: string | null;
  failOn: Tone | null;
}

const VALUE_OPTIONS = [
  ...CONNECTION_OPTIONS,
  '--project',
  '--period',
  '--compare',
  '--dashboard',
  '--branch',
  '--environment',
  '--selection',
  '--owner',
  '--lang',
  '--format',
  '--output',
  '--fail-on',
];

/** `7d` and `30d` are shorthands for the rolling periods; anything else is passed through. */
export function normalizePeriod(raw: string): string {
  const days = raw.trim().match(/^(\d+)d$/);
  return days ? `last-${days[1]}d` : raw.trim();
}

/** Parse the arguments; the connection falls back to the `.env` of `dirs`, then the desktop app. */
export function parseReportArgs(argv: string[], env: NodeJS.ProcessEnv, dirs: string[] = []): ReportArgs {
  const args = readCliArgs(argv, { values: VALUE_OPTIONS });
  const { serverUrl, apiKey } = connectionFlags(args);
  const connection = resolveCliConnection({ serverUrl, apiKey }, env, dirs, 'piwi report');
  if (!connection) throw new Error(NO_DASHBOARD);

  const format = (args.value('--format') ?? 'md').toLowerCase();
  if (!(FORMATS as readonly string[]).includes(format)) {
    throw new Error(`--format must be one of ${FORMATS.join(', ')}, got "${format}"`);
  }
  const dashboard = args.value('--dashboard') ?? 'executive';
  if (!/^([a-z][a-z0-9-]*|\d+)$/.test(dashboard)) {
    throw new Error(
      `--dashboard must be a dashboard name such as executive, or a saved dashboard's id, got "${dashboard}"`,
    );
  }
  const lang = args.value('--lang') ?? null;
  // The dashboard knows its languages and refuses the others; only the shape is checked here.
  if (lang !== null && !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(lang)) {
    throw new Error(`--lang must be a language code such as en or fr, got "${lang}"`);
  }
  const failOn = args.value('--fail-on') ?? null;
  if (failOn !== null && failOn !== 'bad' && failOn !== 'mixed') {
    throw new Error(`--fail-on must be bad or mixed, got "${failOn}"`);
  }
  const output = args.value('--output') ?? null;
  if ((format === 'pdf' || format === 'xlsx') && !output) throw new Error(`A ${format} file needs --output <file>`);

  return {
    serverUrl: connection.serverUrl,
    apiKey: connection.apiKey,
    projects: (args.value('--project') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean),
    period: normalizePeriod(args.value('--period') ?? '30d'),
    compare: args.value('--compare') ?? null,
    dashboard,
    branches: args.value('--branch') ?? null,
    environments: args.value('--environment') ?? null,
    selection: args.value('--selection') ?? null,
    owner: args.value('--owner') ?? null,
    lang,
    format: format as ReportArgs['format'],
    output,
    failOn,
  };
}

/** The preview request's query for these arguments, with project names already resolved to ids. */
export function reportQuery(args: ReportArgs, projectIds: number[], format: string): URLSearchParams {
  const q = new URLSearchParams({ dashboard: args.dashboard, format, period: args.period });
  if (projectIds.length > 0) q.set('projects', projectIds.join(','));
  if (args.compare) q.set('compare', args.compare);
  if (args.branches) q.set('branches', args.branches);
  if (args.environments) q.set('environments', args.environments);
  if (args.selection) q.set('sel', args.selection);
  if (args.owner) q.set('owner', args.owner);
  if (args.lang) q.set('lang', args.lang);
  return q;
}

/** Whether a verdict tone trips `--fail-on`. */
export function failsOn(tone: Tone, failOn: Tone | null): boolean {
  if (!failOn) return false;
  return failOn === 'mixed' ? tone !== 'good' : tone === 'bad';
}

/** The verdict's tone of a report: from the JSON bundle, else from the download's `X-Piwi-Verdict` header. */
export function verdictTone(headers: Headers, bytes: Uint8Array, format: string): Tone | null {
  const tone =
    format === 'json'
      ? (JSON.parse(new TextDecoder().decode(bytes)) as { verdict?: { tone?: string } }).verdict?.tone
      : headers.get('X-Piwi-Verdict');
  return tone === 'good' || tone === 'mixed' || tone === 'bad' ? tone : null;
}

export async function runQualityReport(argv: string[]): Promise<number> {
  if (wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }
  try {
    const args = parseReportArgs(argv, process.env, [process.cwd()]);
    const projectIds: number[] = [];
    for (const project of args.projects) {
      projectIds.push(await resolveProjectId(args, project));
    }

    const query = reportQuery(args, projectIds, args.format);
    const { bytes, headers } = await dashboardBytes(args, `/api/reports/preview?${query}`, {
      timeoutMs: REPORT_TIMEOUT_MS,
    });
    if (args.output) fs.writeFileSync(args.output, bytes);
    else {
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      writeData(args.format === 'json' ? printableJson(text) : text);
    }

    if (!args.failOn) return EXIT_OK;
    const tone = verdictTone(headers, bytes, args.format);
    if (!tone) throw new Error('the dashboard did not say the verdict; --fail-on needs a newer dashboard');
    if (failsOn(tone, args.failOn)) {
      console.error(`piwi report: the verdict is ${tone}`);
      return EXIT_VERDICT;
    }
    return EXIT_OK;
  } catch (e) {
    console.error(`piwi report: ${(e as Error).message}`);
    return EXIT_ERROR;
  }
}
