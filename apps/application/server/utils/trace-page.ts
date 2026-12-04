/**
 * The trace view of a trace as one HTML file, for an offline export: it opens with no network and no Piwi server, and
 * runs no script of its own. Every action in the order it ran, under the step it ran in, each with its call as the
 * trace view's Call and Log tabs show it (arguments, error, assertion, return value, call log), and the page before, at
 * the input of and after it, each rendered from the trace as the trace view renders it (`archivePage`) in a sandboxed
 * inline frame that carries its own policy. Pages go in up to `MAX_PAGE_CHARS`, the failing actions' first; a page past
 * it is named as left out. Everything is built by the trace view's builders, so the file hides what the view hides.
 */
import { piwiCreditHtml } from '#shared/brand';
import { escapeHtml } from '#shared/markdown-to-html';
import { html, joinHtml, raw, toHtmlString, type RawHtml } from '#shared/export/html';
import type { TraceActionResponse, TraceModel, TraceModelAction, TraceSnapshotPhase } from '~~/types/api';
import { archivePage, type TraceArchive } from './trace-archive';
import type { TraceSourceReader } from './trace-insights';
import { buildTraceActionDetails } from './trace-model';
import { snapshotFrameHtml, snapshotFrameInlineHtml, snapshotFrameNonce } from './snapshot-frame-html';

/** The most characters of rendered pages one file carries, the failing actions' first, as the file holds them. */
export const MAX_PAGE_CHARS = 24_000_000;

/** The most lines of an action's call log the file shows; the archive holds them all. */
export const MAX_PAGE_LOG_LINES = 40;

const NO_SOURCE: TraceSourceReader = async () => null;

const PHASES: ReadonlyArray<{ key: TraceSnapshotPhase; label: string }> = [
  { key: 'before', label: 'Before' },
  { key: 'action', label: 'Action' },
  { key: 'after', label: 'After' },
];

/** What the file says about the trace it shows. */
export interface TracePageOptions {
  /** The test, as the report names it. */
  title: string;
  /** The archive's file name beside the page, which Playwright's trace viewer opens. */
  archiveName: string;
  /** The most characters of pages it carries; `MAX_PAGE_CHARS` by default. */
  maxPageChars?: number;
}

function depthOf(action: TraceModelAction, byId: Map<string, TraceModelAction>): number {
  let depth = 0;
  for (let parent = action.parentId; parent && depth < 32; parent = byId.get(parent)?.parentId) depth += 1;
  return depth;
}

function duration(action: TraceModelAction): string {
  if (action.end === undefined) return 'did not end';
  const ms = Math.max(0, action.end - action.start);
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

function offset(model: TraceModel, at: number): string {
  return `t+${((at - model.start) / 1000).toFixed(2)}s`;
}

function callHtml(details: TraceActionResponse): RawHtml {
  if (details.status !== 'ok') return raw('');
  const rows: RawHtml[] = [];
  const row = (label: string, value: string | undefined) =>
    value
      ? rows.push(
          html`<dt>${label}</dt>
            <dd><pre>${value}</pre></dd>`,
        )
      : undefined;
  const params = details.params && Object.keys(details.params).length ? JSON.stringify(details.params, null, 2) : '';
  row('Arguments', params);
  const assertion = details.assertion;
  if (assertion) {
    row('Matcher', `${assertion.negated ? 'not.' : ''}${assertion.matcher ?? ''}`);
    row('Locator', assertion.locator);
    row('Expected', assertion.expected);
    row('Received', assertion.received);
  }
  // The error's own call log is the Call log row's.
  const callLogAt = details.log?.length ? (details.error?.indexOf('\nCall log:') ?? -1) : -1;
  row('Error', callLogAt > 0 ? details.error!.slice(0, callLogAt).trimEnd() : details.error);
  if (details.returned) for (const [name, value] of Object.entries(details.returned)) row(`Returned ${name}`, value);
  const log = details.log ?? [];
  const more = log.length - MAX_PAGE_LOG_LINES;
  row('Call log', [...log.slice(0, MAX_PAGE_LOG_LINES), ...(more > 0 ? [`… ${more} more lines`] : [])].join('\n'));
  return rows.length ? html`<dl>${joinHtml(rows)}</dl>` : raw('');
}

/**
 * The trace view of `archive` as one HTML file; null for an archive that holds no Playwright trace. `options.title`
 * names the test, and `options.archiveName` the trace's archive beside it.
 */
export async function renderTracePage(archive: TraceArchive, options: TracePageOptions): Promise<string | null> {
  const model = archive.model();
  if (!archive.parsed || !model) return null;
  const parsed = archive.parsed;
  const byId = new Map(model.actions.map((action) => [action.id, action]));
  const nonce = snapshotFrameNonce();

  // The failing actions' pages first, then each action's in order, while the budget lasts.
  let room = options.maxPageChars ?? MAX_PAGE_CHARS;
  const pages = new Map<string, string | 'left-out'>();
  const ordered = [...model.actions].sort((a, b) => Number(!!b.error) - Number(!!a.error));
  for (const action of ordered) {
    for (const phase of PHASES) {
      if (!action.has.dom.includes(phase.key)) continue;
      const key = `${action.id}#${phase.key}`;
      if (room <= 0) {
        pages.set(key, 'left-out');
        continue;
      }
      const page = await archivePage(archive, { callId: action.id, phase: phase.key, exact: true });
      if (page.status !== 'ok' || !page.html) continue;
      // Escaped as the `srcdoc` attribute holds it, the size it takes in the file.
      const doc = escapeHtml(snapshotFrameInlineHtml(snapshotFrameHtml(page.html, 'readonly', nonce), nonce));
      if (doc.length > room) {
        pages.set(key, 'left-out');
        continue;
      }
      room -= doc.length;
      pages.set(key, doc);
    }
  }

  const items: RawHtml[] = [];
  for (const action of model.actions) {
    // The file shows no stack or source: the archive beside it holds them.
    const details = await buildTraceActionDetails(parsed, model, action.id, { stacks: null, readSource: NO_SOURCE });
    const moments = PHASES.map((phase) => {
      const page = pages.get(`${action.id}#${phase.key}`);
      if (!page) return null;
      const url = action.urls?.[phase.key];
      return page === 'left-out'
        ? html`<p class="meta">${phase.label}: the page is left out, past what one file carries.</p>`
        : html`<details class="moment">
            <summary>${phase.label}${url ? html` <span class="meta">${url}</span>` : ''}</summary>
            <iframe
              sandbox="allow-scripts"
              title="${`The page ${phase.label.toLowerCase()} ${action.title}`}"
              srcdoc="${raw(page)}"
            ></iframe>
          </details>`;
    }).filter((moment): moment is RawHtml => !!moment);
    const failed = !!action.error;
    items.push(
      html`<li style="${`--depth:${depthOf(action, byId)}`}" class="${failed ? 'failed' : ''}">
        <details ${raw(failed ? 'open' : '')}>
          <summary>
            <span class="title">${action.title}</span>
            <span class="meta">${offset(model, action.start)} · ${duration(action)}</span>
            ${action.error ? html`<span class="error">${action.error}</span>` : ''}
          </summary>
          ${callHtml(details)} ${joinHtml(moments)}
        </details>
      </li>`,
    );
  }

  const policy = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    'img-src data:',
    'font-src data:',
    `script-src 'nonce-${nonce}'`,
  ].join('; ');
  const document = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta http-equiv="Content-Security-Policy" content="${policy}" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${`Trace · ${options.title}`}</title>
        <style>
          ${raw(STYLE)}
        </style>
      </head>
      <body>
        <h1>${options.title}</h1>
        <p class="meta">
          The trace's actions in the order they ran, each with its call and its page before, at its input and after it.
          Open <code>${options.archiveName}</code> in Playwright's trace viewer for its screencast and requests.
        </p>
        <ol class="actions">
          ${joinHtml(items, '\n')}
        </ol>
        ${
          model.counts.actions > model.actions.length
            ? html`<p class="meta">
                The trace holds ${model.counts.actions} actions: the first ${model.actions.length} are shown here.
              </p>`
            : ''
        }
        ${raw(piwiCreditHtml('Generated by Piwi'))}
      </body>
    </html>`;
  return toHtmlString(document);
}

const STYLE = `
:root { color-scheme: light dark; --muted: #6b7280; --line: rgba(127,127,127,.25); --error: #dc2626; }
body { margin: 0 auto; max-width: 1200px; padding: 24px 16px; font: 14px/1.5 system-ui, sans-serif; }
h1 { font-size: 20px; margin: 0 0 4px; }
.meta { color: var(--muted); font-size: 12px; }
ol.actions { list-style: none; padding: 0; margin: 16px 0 0; }
ol.actions > li { border-top: 1px solid var(--line); padding: 4px 0 4px calc(var(--depth) * 16px); }
summary { cursor: pointer; display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.title { font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
.failed > details > summary .title, .error { color: var(--error); }
.error { flex-basis: 100%; font-size: 12px; overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0; }
dt { color: var(--muted); font-size: 12px; }
dd { margin: 0; min-width: 0; }
pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.45 ui-monospace, monospace; }
details.moment { margin: 6px 0; }
iframe { display: block; width: 100%; height: 560px; border: 1px solid var(--line); border-radius: 6px; background: #fff; }
`;
