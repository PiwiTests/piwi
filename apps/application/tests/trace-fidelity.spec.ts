import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import pixelmatch from 'pixelmatch';
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { retryPost } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * Piwi's DOM view renders a trace's pages as Playwright's own trace viewer does, the one the dashboard serves at
 * `/trace-viewer/`: each moment of each fixture's actions is opened in both, at the snapshot's viewport and its page's
 * scroll, and the two screenshots differ in at most `MAX_DIFF` of their pixels. What each draws over the page is
 * removed first: the viewer's highlight of the action's target, and Piwi's target box, pointer and the hover it styles.
 * Piwi keeps a page's top layer in the order the page opened it (a popover over the modal dialog opened before it),
 * which the viewer does not: that moment of the live-state traces is the largest difference left.
 */
const FIXTURES = [
  'trace-live-state-1.60.zip',
  'trace-live-state-1.63.zip',
  'trace-iframe-1.65.zip',
  'trace-canvas-1.65.zip',
  'trace-evidence-1.65.zip',
];

/** The share of pixels the two renders may differ in, past pixelmatch's color threshold. */
const MAX_DIFF = 0.002;

interface Moment {
  id: string;
  phase: 'before' | 'action' | 'after';
}

type Viewport = { width: number; height: number };

async function uploadTrace(request: APIRequestContext, fixture: string): Promise<number> {
  const testCase = { title: `renders ${fixture} faithfully`, location: `tests/${fixture}.spec.ts:1:1`, retries: 0 };
  const start = await retryPost(request, '/api/test-runs/start', {
    data: { projectName: PROJECT.TRACE_FIDELITY, startTime: new Date().toISOString() },
  });
  const { runId, streamToken } = await start.json();
  await retryPost(request, `/api/test-runs/${runId}/events`, {
    data: {
      streamToken,
      testCases: [{ type: 'complete', ...testCase, status: 'failed', duration: 900, error: 'Error: recorded' }],
    },
  });
  const bytes = readFileSync(fileURLToPath(new URL(`./fixtures/${fixture}`, import.meta.url)));
  const form = new FormData();
  form.set('streamToken', streamToken);
  form.set('testCase', JSON.stringify(testCase));
  form.set('trace_hash', createHash('sha256').update(bytes).digest('hex'));
  form.append('trace', new Blob([bytes], { type: 'application/zip' }), 'trace.zip');
  const upload = await request.post(`/api/test-runs/${runId}/case-files`, { multipart: form });
  expect(upload.ok()).toBeTruthy();
  return (await upload.json()).executionId;
}

/** The viewer's page of a moment, with its highlight of the action's target removed in every frame. */
async function viewerShot(context: BrowserContext, traceUrl: string, moment: Moment, viewport: Viewport) {
  const query = new URLSearchParams({ trace: traceUrl, phase: moment.phase, shouldPopulateCanvasFromScreenshot: '1' });
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  await page.goto(`/trace-viewer/snapshot/${encodeURIComponent(moment.id)}?${query}`);
  await page.waitForLoadState('load');
  for (const frame of page.frames()) {
    await frame.evaluate(() => {
      for (const el of document.querySelectorAll<HTMLElement>('*')) {
        if (el.style?.outlineColor === 'rgb(0, 106, 177)') el.style.outline = el.style.backgroundColor = '';
      }
    });
  }
  return shot(page);
}

/** Piwi's page of a moment, without its marks, scrolled as the page was. */
async function piwiShot(context: BrowserContext, execution: number, moment: Moment, viewport: Viewport) {
  const query = new URLSearchParams({ mode: 'readonly', callId: moment.id, phase: moment.phase, exact: '1' });
  const page = await context.newPage();
  await page.setViewportSize(viewport);
  await page.goto(`/api/test-run-cases/${execution}/dom-snapshot-frame?${query}`);
  await page.waitForLoadState('load');
  // A moment Piwi renders nothing of is served an empty document, which a sparse page could pass for.
  expect(await page.title(), `Piwi renders ${moment.phase} ${moment.id}`).not.toBe('No snapshot');
  for (const frame of page.frames()) {
    await frame.evaluate(() => {
      for (const mark of document.querySelectorAll('#__piwi_pointer, [data-piwi-target-mark]')) mark.remove();
      for (const el of document.querySelectorAll('[data-piwi-hover]')) el.removeAttribute('data-piwi-hover');
    });
  }
  // The dashboard scrolls the frame to the page's own offset (`piwiScrollTo`); a page alone scrolls itself.
  await page.evaluate(() => {
    const at = (el: Element | null, side: 'top' | 'left') => Number(el?.getAttribute(`data-piwi-scroll-${side}`)) || 0;
    const html = document.documentElement;
    window.scrollTo(at(html, 'left') || at(document.body, 'left'), at(html, 'top') || at(document.body, 'top'));
  });
  return shot(page);
}

/**
 * The page once its canvases are drawn: both draw each one when the screencast image has loaded, over a checkerboard,
 * so a canvas is drawn once its first pixel is painted. A canvas left blank is waited on for a while, then shot as it
 * is, for the comparison to tell.
 */
async function shot(page: Page): Promise<Buffer> {
  for (const frame of page.frames()) {
    const drawn = () =>
      [...document.querySelectorAll('canvas')].every((canvas) => {
        const context = canvas.getContext('2d');
        return !context || !canvas.width || !canvas.height || context.getImageData(0, 0, 1, 1).data[3]! > 0;
      });
    await frame.waitForFunction(drawn, undefined, { timeout: 5_000 }).catch(() => {});
  }
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const png = await page.screenshot();
  await page.close();
  return png;
}

/** The share of pixels two screenshots of one size differ in. */
async function difference(a: Buffer, b: Buffer): Promise<number> {
  const [left, right] = await Promise.all(
    [a, b].map((png) => sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })),
  );
  const { width, height } = left!.info;
  expect({ width: right!.info.width, height: right!.info.height }).toEqual({ width, height });
  return pixelmatch(left!.data, right!.data, undefined, width, height, { threshold: 0.1 }) / (width * height);
}

test.describe('fidelity to the trace viewer', () => {
  for (const fixture of FIXTURES) {
    test(`renders every moment of ${fixture} as the trace viewer does`, async ({ browser, request, baseURL }) => {
      test.setTimeout(180_000);
      const execution = await uploadTrace(request, fixture);
      const [trace] = (await (await request.get(`/api/test-run-cases/${execution}/traces`)).json()).items;
      const traceUrl = `${baseURL}/api/files/${trace.filePath}`;
      const { model } = await (await request.get(`/api/test-run-cases/${execution}/trace-model`)).json();
      const moments: Moment[] = model.actions.flatMap((a: { id: string; has: { dom: Moment['phase'][] } }) =>
        a.has.dom.map((phase) => ({ id: a.id, phase })),
      );
      expect(moments.length).toBeGreaterThan(0);

      // The viewer reads the trace through its service worker, which its own page installs; it also says each
      // snapshot's viewport.
      const viewer = await browser.newContext({ baseURL });
      const piwi = await browser.newContext({ baseURL });
      const home = await viewer.newPage();
      await home.goto('/trace-viewer/index.html');
      await home.waitForFunction(() => navigator.serviceWorker.controller !== null);
      const viewportOf = async (moment: Moment): Promise<Viewport> => {
        const query = new URLSearchParams({ trace: traceUrl, phase: moment.phase });
        const url = `/trace-viewer/snapshotInfo/${encodeURIComponent(moment.id)}?${query}`;
        return (await home.evaluate(async (u) => (await fetch(u)).json(), url)).viewport;
      };

      const differences: string[] = [];
      for (const moment of moments) {
        const viewport = await viewportOf(moment);
        const ours = await piwiShot(piwi, execution, moment, viewport);
        const theirs = await viewerShot(viewer, traceUrl, moment, viewport);
        const share = await difference(ours, theirs);
        if (share > MAX_DIFF) differences.push(`${moment.phase} ${moment.id}: ${(share * 100).toFixed(2)}% of pixels`);
      }
      await viewer.close();
      await piwi.close();
      expect(differences, `${fixture}: moments rendered unlike the trace viewer`).toEqual([]);
    });
  }
});
