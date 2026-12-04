import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { test, expect } from './fixtures';
import { retryPost } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * The DOM view of a page holding an iframe shows the frame's own document, as the trace recorded it: Playwright
 * snapshots each frame on its own, and the served frame writes the child as a sandboxed `srcdoc` of its own. Driven by
 * a real trace (`scripts/record-iframe-trace.mjs`).
 */
const TRACE = readFileSync(fileURLToPath(new URL('./fixtures/trace-iframe-1.65.zip', import.meta.url)));

test.describe('DOM snapshot child frames', () => {
  let executionId: number;

  test.beforeAll(async ({ request }) => {
    const testCase = { title: 'a page with an iframe', location: 'tests/iframe.spec.ts:3:1', retries: 0 };
    const start = await retryPost(request, '/api/test-runs/start', {
      data: { projectName: PROJECT.DOM_SNAPSHOT_FRAMES, startTime: new Date().toISOString() },
    });
    const { runId, streamToken } = await start.json();
    await retryPost(request, `/api/test-runs/${runId}/events`, {
      data: {
        streamToken,
        testCases: [
          {
            type: 'complete',
            ...testCase,
            status: 'failed',
            duration: 900,
            error: "TimeoutError: page.click: Timeout 300ms exceeded.\n  - waiting for locator('#missing')",
          },
        ],
      },
    });
    const form = new FormData();
    form.set('streamToken', streamToken);
    form.set('testCase', JSON.stringify(testCase));
    form.set('trace_hash', createHash('sha256').update(TRACE).digest('hex'));
    form.append('trace', new Blob([TRACE], { type: 'application/zip' }), 'trace.zip');
    const upload = await request.post(`/api/test-runs/${runId}/case-files`, { multipart: form });
    expect(upload.ok()).toBeTruthy();
    executionId = (await upload.json()).executionId;
  });

  test("the frame shows the iframe's document, its style and the value the test typed, and runs none of its script", async ({
    page,
  }) => {
    await page.goto(`/api/test-run-cases/${executionId}/dom-snapshot-frame?mode=readonly`);
    await expect(page.locator('h1')).toHaveText('Outer page');

    const child = page.locator('iframe#child');
    await expect(child).toHaveAttribute('sandbox', 'allow-scripts');
    const inside = page.frameLocator('iframe#child');
    await expect(inside.locator('#inside')).toHaveText('inside the frame');
    await expect(inside.locator('#inside')).toHaveCSS('color', 'rgb(0, 128, 0)');
    await expect(inside.locator('#field')).toHaveValue('typed in the frame');
    // What the frame's own script did to the page is recorded state; none of its code reaches the frame, which carries
    // the policy a served frame has.
    const frameHtml = await inside.locator('html').evaluate((el) => el.outerHTML);
    expect(frameHtml).not.toContain('dataset.ran');
    expect(frameHtml).toContain('Content-Security-Policy');
  });

  test('the picker frame shows the iframe too', async ({ page }) => {
    await page.goto(`/api/test-run-cases/${executionId}/dom-snapshot-frame?mode=pick`);
    await expect(page.frameLocator('iframe#child').locator('#inside')).toHaveText('inside the frame');
  });

  test('the picker outlines the iframe the pointer is in, says a click picks it, and picks it', async ({ page }) => {
    await page.goto(`/api/test-run-cases/${executionId}/dom-snapshot-frame?mode=pick`);
    const picked = page.evaluate(
      () =>
        new Promise<{ tagName?: string; attributes?: { id?: string } }>((resolve) =>
          addEventListener('message', (event) => {
            if (event.data?.type === 'elementPicked') resolve(event.data.attrs);
          }),
        ),
    );
    const inside = page.frameLocator('iframe#child').locator('#inside');
    await inside.hover();
    await expect(page.locator('[data-piwi-frame-note]')).toHaveText('Inside a frame: a click picks the frame itself.');
    await expect(page.locator('#__piwi_picker_highlight')).toBeVisible();
    await inside.click();
    expect(await picked).toMatchObject({ tagName: 'iframe', attributes: { id: 'child' } });
    // The picking ended: the note goes, and the frame's pointer outlines nothing more.
    await expect(page.locator('[data-piwi-frame-note]')).toHaveCount(0);
    await inside.hover({ position: { x: 2, y: 2 } });
    await expect(page.locator('[data-piwi-frame-note]')).toHaveCount(0);
  });

  for (const mode of ['readonly', 'pick']) {
    test(`a link clicked in the iframe leaves its page in place (${mode})`, async ({ page }) => {
      await page.goto(`/api/test-run-cases/${executionId}/dom-snapshot-frame?mode=${mode}`);
      const inside = page.frameLocator('iframe#child');
      await inside.locator('#away').click();
      await expect(inside.locator('#inside')).toHaveText('inside the frame');
      await expect(inside.locator('#field')).toHaveValue('typed in the frame');
    });
  }
});
