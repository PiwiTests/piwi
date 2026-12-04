import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildExport } from '../../shared/export/build';
import { serverTracePage } from '../../server/utils/export-assets';
import { MAX_PAGE_CHARS } from '../../server/utils/trace-page';
import { parseZipSync } from '../utils/zip';
import type { ExportAsset, ExportBundle } from '../../shared/export/types';

/**
 * A ZIP export carries the trace view of each trace beside its archive, as one HTML file that runs no script of its
 * own (`renderTracePage`), on the trace a 1.65 run wrote (`trace-evidence-1.65.zip`).
 */
const TRACE = new Uint8Array(readFileSync(new URL('../fixtures/trace-evidence-1.65.zip', import.meta.url)));
const options = { title: 'evidence — the order cannot be paid', archiveName: 'trace.zip' };

const trace: ExportAsset = {
  storagePath: 'project-1/blobs/trace.zip',
  zipPath: 'evidence/pay-1/traces/trace.zip',
  kind: 'trace',
  name: 'trace.zip',
  contentType: 'application/zip',
  size: TRACE.length,
};

function bundle(): ExportBundle {
  return {
    kind: 'execution',
    generatedAt: '2026-01-01T00:00:00.000Z',
    piwiVersion: '0.80.0',
    sourceUrl: null,
    title: options.title,
    project: { id: 1, name: 'web', label: 'Web' },
    cluster: null,
    cases: [
      {
        executionId: 1,
        testCaseId: 7,
        title: options.title,
        filePath: 'tests/evidence.spec.mjs',
        location: 'tests/evidence.spec.mjs:20:1',
        status: 'failed',
        slug: 'pay-1',
        detail: { error: 'boom' },
        traces: [],
        diagnosis: null,
        assets: [trace],
      },
    ],
    truncatedCases: [],
    omitted: [],
  };
}

describe('serverTracePage', () => {
  it("lists the trace's actions with their calls, the failing one open, and its pages in sandboxed frames", async () => {
    const page = (await serverTracePage(TRACE, options))!;
    expect(page).toContain('<title>Trace · evidence — the order cannot be paid</title>');
    expect(page).toContain(`Expect &quot;toBeEnabled&quot; getByRole(&#39;button&#39;, { name: &#39;Pay now&#39; })`);
    expect(page).toMatch(/<details open>\s*<summary>/);
    expect(page).toContain('Call log');
    expect(page).toMatch(/<iframe\s+sandbox="allow-scripts"\s+title="[^"]+"\s+srcdoc="/);
    // The page runs no script of its own: the frames' scripts alone, by the nonce the policy names.
    const nonce = /script-src &#39;nonce-([^&]+)&#39;/.exec(page)?.[1];
    expect(nonce).toBeTruthy();
    expect(page.replace(/srcdoc="[^"]*"/g, '')).not.toContain('<script');
    // What the test typed is hidden from the calls, as in the trace view; a page shows its fields as the view does.
    expect(page.replace(/srcdoc="[^"]*"/g, '')).not.toContain('a@b.test');
  });

  it('leaves pages out past what one file carries, the failing actions first', async () => {
    const { renderTracePage } = await import('../../server/utils/trace-page');
    const { openTraceArchive } = await import('../../server/utils/trace-archive');
    const { openZipBlob } = await import('../../app/utils/trace-zip');
    const archive = await openTraceArchive(await openZipBlob(new Blob([TRACE])));
    const page = (await renderTracePage(archive, { ...options, maxPageChars: 1 }))!;
    expect(page).not.toContain('srcdoc=');
    expect(page).toContain('the page is left out, past what one file carries');
    expect(MAX_PAGE_CHARS).toBeGreaterThan(1_000_000);
  });

  it('answers null for an archive that is no Playwright trace', async () => {
    expect(await serverTracePage(new Uint8Array([1, 2, 3]), options)).toBeNull();
  });
});

describe('a ZIP export', () => {
  it("carries each trace's trace view beside its archive, linked from the report", async () => {
    const reader = { read: async () => TRACE };
    const budget = { maxInlineBytes: 1024, maxTotalBytes: 64 * 1024 * 1024 };
    const built = await buildExport(bundle(), 'zip', 1, {
      reader,
      budget,
      tracePage: (bytes, asset, exportCase) =>
        serverTracePage(bytes, { title: exportCase.title, archiveName: asset.name }),
    });
    const entries = parseZipSync(Buffer.from(built.bytes));
    const file = (name: string) => entries.find((e) => e.name === name)?.data.toString('utf8');
    expect(file('evidence/pay-1/traces/trace.html')).toContain('<ol class="actions">');
    expect(file('report.html')).toContain('<a href="evidence/pay-1/traces/trace.html">trace view</a>');
    expect(file('README.txt')).toContain('has its trace view beside it');
  });

  it('leaves a trace view out when it does not fit the total budget, and says so', async () => {
    const built = await buildExport(bundle(), 'zip', 1, {
      reader: { read: async () => TRACE },
      budget: { maxInlineBytes: 1024, maxTotalBytes: TRACE.length + 1000 },
      tracePage: (bytes, asset, exportCase) =>
        serverTracePage(bytes, { title: exportCase.title, archiveName: asset.name }),
    });
    const entries = parseZipSync(Buffer.from(built.bytes));
    expect(entries.some((e) => e.name === 'evidence/pay-1/traces/trace.zip')).toBe(true);
    expect(entries.some((e) => e.name === 'evidence/pay-1/traces/trace.html')).toBe(false);
    const data = JSON.parse(entries.find((e) => e.name === 'data.json')!.data.toString('utf8'));
    expect(data.omitted).toEqual([expect.objectContaining({ name: 'trace.html', reason: 'budget-exhausted' })]);
  });
});
