import { test, expect } from '@playwright/test';
import { pauseAnswered, showPauseBar, takePauseState, type PauseBarArg } from '../../src/overlay-pause.js';

const ARG: PauseBarArg = {
  place: 'login.spec.ts:42',
  attempt: 2,
  action: 'click',
  locator: "getByRole('button', { name: 'Pay' })",
};

test.describe('showPauseBar', () => {
  test('says where the test is paused and answers each button', async ({ page }) => {
    await page.setContent('<!doctype html><html><body><button>Pay</button></body></html>');
    for (const [label, choice] of [
      ['Resume', 'resume'],
      ['Step', 'step'],
      ['Pick a locator', 'pick'],
      ['Finish', 'finish'],
    ] as const) {
      await page.evaluate(showPauseBar, ARG);
      const bar = page.getByRole('toolbar', { name: 'Piwi: test paused' });
      await expect(bar).toContainText('Paused at login.spec.ts:42 · attempt 2');
      await expect(bar).toContainText("click · getByRole('button', { name: 'Pay' })");
      expect(await page.evaluate(pauseAnswered)).toBe(false);
      await bar.getByRole('button', { name: label, exact: true }).click();
      expect(await page.evaluate(pauseAnswered)).toBe(true);
      expect(await page.evaluate(takePauseState)).toBe(choice);
      await expect(bar).toHaveCount(0);
    }
  });

  // The controls come first, in the editors' order, then the code a stop can write.
  test('offers Record only when the editor can record from the pause', async ({ page }) => {
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.evaluate(showPauseBar, ARG);
    const bar = page.getByRole('toolbar', { name: 'Piwi: test paused' });
    await expect(bar.getByRole('button')).toHaveText(['Resume', 'Step', 'Finish', 'Pick a locator']);
    await page.evaluate(takePauseState);
    await page.evaluate(showPauseBar, { ...ARG, record: true });
    await expect(bar.getByRole('button')).toHaveText(['Resume', 'Step', 'Finish', 'Pick a locator', 'Record']);
    // Each button draws its control's glyph before its words, hidden from assistive technology.
    const glyphs = bar.locator('button > svg[aria-hidden="true"]');
    await expect(glyphs).toHaveCount(5);
    expect(await glyphs.evaluateAll((all) => all.map((svg) => svg.getAttribute('data-piwi-glyph')))).toEqual([
      'resume',
      'step',
      'finish',
      'pick',
      'record',
    ]);
    await bar.getByRole('button', { name: 'Record' }).click();
    expect(await page.evaluate(takePauseState)).toBe('record');
  });

  test('draws its glyphs at their own size and color whatever the page styles an svg with', async ({ page }) => {
    await page.setContent(
      '<!doctype html><html><head><style>svg{width:100%;height:auto} svg path{fill:red;stroke:none}</style></head>' +
        '<body></body></html>',
    );
    await page.evaluate(showPauseBar, ARG);
    const glyphs = page.getByRole('toolbar', { name: 'Piwi: test paused' }).locator('svg[data-piwi-glyph]');
    for (const box of await glyphs.evaluateAll((all) => all.map((svg) => svg.getBoundingClientRect()))) {
      expect([box.width, box.height]).toEqual([14, 14]);
    }
    const pick = glyphs.and(page.locator('[data-piwi-glyph="pick"]')).locator('path').first();
    expect(await pick.evaluate((path) => [getComputedStyle(path).fill, getComputedStyle(path).stroke])).toEqual([
      'none',
      'rgb(243, 244, 246)',
    ]);
    await page.evaluate(takePauseState);
  });

  test('keeps its own layout whatever the page styles its buttons and code with', async ({ page }) => {
    await page.setContent(
      '<!doctype html><html><head><style>body{text-transform:uppercase}' +
        'button{display:inline-flex;width:100%;min-height:4rem} code{background:#eee;padding:.1em .35em}</style></head>' +
        '<body></body></html>',
    );
    await page.evaluate(showPauseBar, ARG);
    const bar = page.getByRole('toolbar', { name: 'Piwi: test paused' });
    expect((await bar.boundingBox())!.height).toBeLessThan(60);
    const resume = bar.getByRole('button', { name: 'Resume' });
    expect((await resume.boundingBox())!.width).toBeLessThan(200);
    expect(await resume.evaluate((n) => getComputedStyle(n).textTransform)).toBe('none');
    expect(await bar.locator('code').evaluate((n) => getComputedStyle(n).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    await page.evaluate(takePauseState);
  });

  test('offers End the test only where the test can end there, and never at a failure', async ({ page }) => {
    await page.setContent('<!doctype html><html><body></body></html>');
    const bar = page.getByRole('toolbar', { name: 'Piwi: test paused' });
    await page.evaluate(showPauseBar, { ...ARG, end: true });
    await expect(bar.getByRole('button')).toHaveText(['Resume', 'Step', 'Finish', 'End the test', 'Pick a locator']);
    await expect(bar.getByRole('button', { name: 'End the test' }).locator('svg[data-piwi-glyph="end"]')).toHaveCount(
      1,
    );
    await bar.getByRole('button', { name: 'End the test' }).click();
    expect(await page.evaluate(takePauseState)).toBe('end');
    await page.evaluate(showPauseBar, { ...ARG, end: true, failure: true });
    await expect(bar.getByRole('button')).toHaveText(['Resume', 'Pick a locator']);
    await page.evaluate(takePauseState);
  });

  test('resumes on Escape, and leaves the attempt out of the first one', async ({ page }) => {
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.evaluate(showPauseBar, { ...ARG, attempt: null, locator: null });
    const bar = page.getByRole('toolbar', { name: 'Piwi: test paused' });
    await expect(bar).toHaveText(/^Paused at login\.spec\.ts:42click/);
    await page.keyboard.press('Escape');
    expect(await page.evaluate(takePauseState)).toBe('resume');
  });

  test('leaves Escape to a dialog and an open list of the page', async ({ page }) => {
    await page.setContent(
      '<!doctype html><html><body><input aria-label="Coupon">' +
        '<input role="combobox" aria-label="Country" aria-expanded="true">' +
        '<button aria-expanded="true" aria-controls="faq">Details</button><div id="faq">Answer</div>' +
        '<div role="dialog" aria-label="Cart"><button>Close</button></div>' +
        '<dialog id="modal"><button>OK</button></dialog></body></html>',
    );
    await page.evaluate(showPauseBar, ARG);
    await page.getByRole('combobox', { name: 'Country' }).press('Escape');
    await page.getByRole('dialog', { name: 'Cart' }).getByRole('button', { name: 'Close' }).press('Escape');
    expect(await page.evaluate(pauseAnswered)).toBe(false);
    // A modal dialog the page shows takes Escape, wherever the focus is: it closes, and the test stays paused.
    await page.evaluate(() => {
      (document.getElementById('modal') as HTMLDialogElement).showModal();
      (document.activeElement as HTMLElement | null)?.blur();
    });
    await page.keyboard.press('Escape');
    await expect(page.locator('#modal')).not.toHaveAttribute('open');
    expect(await page.evaluate(pauseAnswered)).toBe(false);
    // On an open disclosure, which has no popup to close, Escape resumes.
    await page.getByRole('button', { name: 'Details' }).press('Escape');
    expect(await page.evaluate(takePauseState)).toBe('resume');
    // So it does in a field the test left the focus in.
    await page.evaluate(showPauseBar, ARG);
    await page.getByLabel('Coupon').press('Escape');
    expect(await page.evaluate(takePauseState)).toBe('resume');
  });

  test('leaves Escape to a web component that is a menu, the focus in its shadow root', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body><x-menu id="menu" role="menu"></x-menu>
      <script>
        document.getElementById('menu').attachShadow({ mode: 'open' }).innerHTML = '<button>Item</button>';
      </script></body></html>`);
    await page.evaluate(showPauseBar, ARG);
    await page.getByRole('button', { name: 'Item' }).press('Escape');
    expect(await page.evaluate(pauseAnswered)).toBe(false);
  });

  test('leaves Escape to a modal dialog in a web component’s shadow root, wherever the focus is', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body><x-modal id="m"></x-modal>
      <script>
        document.getElementById('m').attachShadow({ mode: 'open' }).innerHTML =
          '<dialog id="modal"><button>OK</button></dialog>';
      </script></body></html>`);
    await page.evaluate(showPauseBar, ARG);
    await page.evaluate(() => {
      (document.getElementById('m')!.shadowRoot!.getElementById('modal') as HTMLDialogElement).showModal();
      (document.getElementById('m')!.shadowRoot!.activeElement as HTMLElement | null)?.blur();
    });
    await page.keyboard.press('Escape');
    await expect(page.locator('#modal')).not.toHaveAttribute('open');
    expect(await page.evaluate(pauseAnswered)).toBe(false);
  });

  test('leaves Escape to the page while the bar is inert, and resumes on it again once it is not', async ({ page }) => {
    await page.setContent('<!doctype html><html><body><input aria-label="Coupon"></body></html>');
    await page.evaluate(showPauseBar, ARG);
    const bar = page.getByRole('toolbar', { name: 'Piwi: test paused' });
    await bar.evaluate((el) => ((el as HTMLElement).inert = true));
    await page.getByLabel('Coupon').press('Escape');
    expect(await page.evaluate(pauseAnswered)).toBe(false);
    await bar.evaluate((el) => ((el as HTMLElement).inert = false));
    await page.getByLabel('Coupon').press('Escape');
    expect(await page.evaluate(takePauseState)).toBe('resume');
  });

  test('counts as answered once the page navigated away, with no answer to take', async ({ page }) => {
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.evaluate(showPauseBar, ARG);
    await page.setContent('<!doctype html><html><body><p>Next page</p></body></html>');
    expect(await page.evaluate(pauseAnswered)).toBe(true);
    expect(await page.evaluate(takePauseState)).toBeNull();
  });
});
