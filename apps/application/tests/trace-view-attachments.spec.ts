import sharp from 'sharp';
import { test, expect } from './fixtures';
import { waitForHydration } from './utils';
import { PROJECT } from '#shared/test-project-names';
import { buildZip } from '../server/utils/trace-zip';

/**
 * The trace view's attachments: a screenshot assertion that attached its expected, actual and diff images, and a step
 * that attached a note. The list marks each action that attached a file; the Attachments tab shows a note in place
 * and compares the images.
 */
const SCREENSHOT = 'Expect "toHaveScreenshot(cart.png)"';
const events = [
  {
    version: 10,
    type: 'context-options',
    origin: 'testRunner',
    browserName: '',
    playwrightVersion: '1.65.1',
    options: {},
    platform: 'linux',
    wallTime: 1796241128889,
    monotonicTime: 1000,
    sdkLanguage: 'javascript',
  },
  { type: 'before', callId: 't@1', startTime: 1100, class: 'Test', method: 'expect', title: SCREENSHOT, params: {} },
  ...['expected', 'actual', 'diff'].flatMap((part, i) => [
    {
      type: 'before',
      callId: `t@${2 + i}`,
      parentId: 't@1',
      startTime: 1200 + i,
      class: 'Test',
      method: 'test.attach',
      title: `Attach "cart-${part}.png"`,
      params: {},
    },
    {
      type: 'after',
      callId: `t@${2 + i}`,
      endTime: 1200.5 + i,
      attachments: [{ name: `cart-${part}.png`, contentType: 'image/png' }],
    },
  ]),
  { type: 'after', callId: 't@1', endTime: 1300, error: { name: '', message: 'Error: Screenshot comparison failed' } },
  {
    type: 'before',
    callId: 't@5',
    startTime: 1400,
    class: 'Test',
    method: 'test.attach',
    title: 'Attach "notes"',
    params: {},
  },
  { type: 'after', callId: 't@5', endTime: 1401, attachments: [{ name: 'notes', contentType: 'text/plain' }] },
];

test.describe('Trace view — attachments', () => {
  let executionId: number;

  test.beforeAll(async ({ request }) => {
    const image = (background: string) =>
      sharp({ create: { width: 80, height: 40, channels: 3, background } })
        .png()
        .toBuffer();
    const files: Array<{ name: string; contentType: string; data: Buffer }> = [
      { name: 'cart-expected.png', contentType: 'image/png', data: await image('#2563eb') },
      { name: 'cart-actual.png', contentType: 'image/png', data: await image('#16a34a') },
      { name: 'cart-diff.png', contentType: 'image/png', data: await image('#dc2626') },
      { name: 'notes', contentType: 'text/plain', data: Buffer.from('cart total: 41.00\n') },
    ];
    const startTime = Date.now();
    const form = new FormData();
    form.set('projectName', PROJECT.TRACE_VIEW_ATTACHMENTS);
    form.set(
      'testRun',
      JSON.stringify({
        status: 'failed',
        startTime: new Date(startTime).toISOString(),
        duration: 1000,
        totalTests: 1,
        passedTests: 0,
        failedTests: 1,
        skippedTests: 0,
      }),
    );
    form.set(
      'testCases',
      JSON.stringify([
        {
          title: 'the cart looks as it did',
          location: 'tests/cart.spec.ts:3:1',
          status: 'failed',
          duration: 300,
          retries: 0,
          error: 'Error: Screenshot comparison failed',
        },
      ]),
    );
    const trace = buildZip([
      { name: 'test.trace', data: Buffer.from(events.map((e) => JSON.stringify(e)).join('\n')) },
    ]);
    form.set('trace_0', new Blob([new Uint8Array(trace)], { type: 'application/zip' }), 'trace.zip');
    form.set(
      'attach_meta_0',
      JSON.stringify(files.map(({ name, contentType }) => ({ name, contentType, originalName: name }))),
    );
    for (const file of files)
      form.append('attach_file_0', new Blob([new Uint8Array(file.data)], { type: file.contentType }), file.name);
    const res = await request.post('/api/test-runs/upload', { multipart: form });
    expect(res.ok()).toBe(true);
    const { runId } = (await res.json()) as { runId: number };
    const run = await (await request.get(`/api/test-runs/${runId}`)).json();
    executionId = (run.testCases as Array<{ executionId: number }>)[0]!.executionId;
  });

  test('the list marks what attached; the Attachments tab compares the images and shows the note', async ({ page }) => {
    await page.goto(`/test-run-cases/${executionId}/trace?tab=attachments`);
    await waitForHydration(page);
    const row = (title: string) => page.getByRole('treeitem').filter({ hasText: title });
    await expect(row(SCREENSHOT)).toBeVisible();
    await expect(row('Attach "cart-diff.png"').getByTestId('trace-action-attached')).toHaveAttribute(
      'title',
      'Attached 1 file',
    );
    await expect(row(SCREENSHOT).getByTestId('trace-action-attached')).toHaveCount(0);

    // The assertion shows what the steps under it attached, compared.
    await row(SCREENSHOT).click();
    const details = page.locator('[data-shot="trace-action-details"]');
    const comparison = details.getByTestId('trace-image-comparison');
    await expect(comparison).toContainText('cart');
    await expect(comparison.getByRole('img', { name: 'cart: where the actual image differs' })).toBeVisible();
    await comparison.getByRole('button', { name: 'Side by side' }).click();
    await expect(comparison.getByRole('img', { name: 'cart: expected' })).toBeVisible();
    await expect(comparison.getByRole('img', { name: 'cart: actual' })).toBeVisible();
    await comparison.getByRole('button', { name: 'cart: actual' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await comparison.getByRole('button', { name: 'Slider' }).click();
    const slider = comparison.getByRole('slider');
    await slider.fill('20');
    await expect(comparison.getByRole('img', { name: 'cart: expected' })).toHaveAttribute(
      'style',
      /inset\(0(px)? 80% 0(px)? 0(px)?\)/,
    );

    // Blink shows the two in turn in one place; Pause holds the one showing, an image's name shows that one.
    await comparison.getByRole('button', { name: 'Blink' }).click();
    const blink = comparison.getByTestId('image-blink');
    const expectedImage = comparison.getByRole('img', { name: 'cart: expected' });
    const actualImage = comparison.getByRole('img', { name: 'cart: actual' });
    await expect(actualImage).toBeVisible();
    await expect(expectedImage).toBeVisible();
    await blink.getByRole('button', { name: 'Pause' }).click();
    await expect(blink).toContainText('Paused');
    await blink.getByRole('button', { name: 'Actual', exact: true }).click();
    await expect(blink.getByRole('button', { name: 'Actual', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(actualImage).toBeVisible();
    await expect(expectedImage).toHaveCount(0);
    await blink.getByRole('button', { name: 'Expected', exact: true }).click();
    await expect(expectedImage).toBeVisible();
    await expect(actualImage).toHaveCount(0);

    // With reduced motion it starts paused, on the expected image.
    await comparison.getByRole('button', { name: 'Slider' }).click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await comparison.getByRole('button', { name: 'Blink' }).click();
    await expect(blink).toContainText('Paused');
    await expect(blink.getByRole('button', { name: 'Expected', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(blink.getByRole('button', { name: 'Resume' })).toBeVisible();

    // A note shows in place.
    await row('Attach "notes"').click();
    await expect(details.getByLabel('notes')).toContainText('cart total: 41.00');
    await expect(details.getByRole('link', { name: 'Open' })).toBeVisible();
  });
});
