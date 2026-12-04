import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { serverTracePage } from '../../server/utils/export-assets';

/**
 * The pages of an exported trace view load nothing from the network, whatever the recorded page held: every page goes
 * through the snapshot frame's stripping (`stripNetworkReferences`), here on a page that tries to leave.
 */
vi.mock('../../server/utils/trace-archive', async (actual) => ({
  ...(await actual<typeof import('../../server/utils/trace-archive')>()),
  archivePage: async () => ({
    status: 'ok',
    html:
      '<html><head><meta http-equiv="refresh" content="0;url=https://leave.example/">' +
      '<link rel="stylesheet" href="https://leave.example/a.css"></head>' +
      '<body><img src="https://leave.example/b.png"><p>stay</p></body></html>',
  }),
}));

const TRACE = new Uint8Array(readFileSync(new URL('../fixtures/trace-evidence-1.65.zip', import.meta.url)));

describe('an exported trace view', () => {
  it("strips the network references of each page it carries, a refresh's among them", async () => {
    const page = (await serverTracePage(TRACE, { title: 'evidence', archiveName: 'trace.zip' }))!;
    const frames = [...page.matchAll(/srcdoc="([^"]*)"/g)].map((m) => m[1]!);
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(frame).toContain('stay');
      expect(frame).not.toContain('leave.example');
      expect(frame).not.toMatch(/http-equiv=&quot;refresh/i);
    }
  });
});
