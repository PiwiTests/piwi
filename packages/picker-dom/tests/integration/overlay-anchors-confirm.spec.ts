import { test, expect, type Page } from '@playwright/test';
import { showAnchorPicker } from '../../src/overlay-anchors.js';
import { showPickerChoices } from '../../src/overlay-confirm.js';
import { installPickerOverlay } from '../../src/overlay-element.js';

/** The parent of the element `selector` finds, by its id, or `body`. */
const parentOf = (page: Page, selector: string) =>
  page.locator(selector).evaluate((el) => (el.parentElement === document.body ? 'body' : el.parentElement!.id));

/** `<dialog>` elements `a` and `b`, nested or side by side, each holding a button. */
const TWO_DIALOGS = {
  nested: '<dialog id="a"><button>A</button><dialog id="b"><button>B</button></dialog></dialog>',
  'side by side': '<dialog id="a"><button>A</button></dialog><dialog id="b"><button>B</button></dialog>',
};

/** Shows the dialogs of `ids` as modals, in that order. */
const showModals = (page: Page, ids: string[]) =>
  page.evaluate((list) => {
    for (const id of list) (document.getElementById(id) as HTMLDialogElement).showModal();
  }, ids);

test.describe('showAnchorPicker', () => {
  test('lists ancestor rows and resolves the selection with a live match count', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <form data-testid="signup-form">
        <button id="target">Join</button>
      </form>
      <button>Elsewhere</button>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', form: 'form' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });

    const row = page.locator('label').first();
    await expect(row).toContainText('data-testid="signup-form"');
    await row.locator('input[type="checkbox"]').check();

    await expect(page.getByText('Selection matches exactly 1 element')).toBeVisible();
    await page.getByRole('button', { name: 'Use selected parents' }).click();

    const state = await page.evaluate(() => (globalThis as any).__piwiAnchorState);
    expect(state).toBe('done');
    const anchors = await page.evaluate(() => (globalThis as any).__piwiPickAnchors);
    expect(anchors).toHaveLength(1);
    expect(anchors[0].testId).toBe('signup-form');
  });

  test('says the match count is unavailable for a role the maps cannot give the element', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <article data-testid="card"><p id="target">12 €</p></article>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    // The host's model gives the <p> the role paragraph; the maps passed here know no such tag.
    await page.evaluate(showAnchorPicker, {
      tagRoles: { article: 'article' },
      inputRoles: {},
      roleSources: 'article',
      leafRole: 'paragraph',
      leafLevel: null,
      leafTestId: null,
    });

    const row = page.locator('label').first();
    await expect(row).toContainText('data-testid="card"');
    await expect(row).toContainText('Match count unavailable');
    await row.locator('input[type="checkbox"]').check();
    await expect(page.getByText('Match count unavailable').last()).toBeVisible();
    await expect(page.getByText(/Selection matches \d+ elements/)).toHaveCount(0);
  });

  test('speaks the host’s texts when it gives them, English otherwise', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <form data-testid="signup-form"><button id="target">Join</button></form>
      <form data-testid="other-form"><button>Join</button></form>
    </body></html>`);
    const arg = {
      tagRoles: { button: 'button', form: 'form' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    };
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, arg);
    await expect(page.getByText('Scope to stable parents (optional)')).toBeVisible();
    await expect(page.getByText('No parents selected — standard alternatives only.')).toBeVisible();
    await page.getByRole('button', { name: 'Skip (Esc)' }).click();

    await page.evaluate(showAnchorPicker, {
      ...arg,
      strings: {
        title: 'Limiter à des parents stables',
        noneSelected: 'Aucun parent choisi',
        matchesOne: '✓ 1 élément',
        matchesMany: '✗ {count} éléments',
        containsOne: 'contient 1 élément',
        use: 'Utiliser',
        skip: 'Passer (Échap)',
      },
    });
    await expect(page.getByText('Limiter à des parents stables')).toBeVisible();
    await expect(page.getByText('Aucun parent choisi')).toBeVisible();
    await expect(page.getByText('contient 1 élément')).toBeVisible();
    await page.locator('label').first().locator('input[type="checkbox"]').check();
    await expect(page.getByText('✓ 1 élément')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Utiliser' })).toBeVisible();
    await page.getByRole('button', { name: 'Passer (Échap)' }).click();
    expect(await page.evaluate(() => (globalThis as any).__piwiAnchorState)).toBe('skipped');
  });

  test('fits a narrow viewport', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.setContent(`<!doctype html><html><body>
      <form data-testid="signup-form"><button id="target">Join</button></form>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', form: 'form' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });
    const box = await page.getByText('Scope to stable parents (optional)').locator('..').boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  });

  test('keeps its own layout under the page’s styles', async ({ page }) => {
    await page.setContent(`<!doctype html><html><head><style>
      body { text-align: center; white-space: nowrap; text-transform: uppercase; }
      label { font-size: 20px; font-weight: 600; }
      input, select, textarea { width: 100%; min-height: 2.5rem; padding: 0.5rem 0.75rem; }
      code { white-space: nowrap; padding: 0.1em 0.35em; background: #eee; }
      button { display: inline-flex; min-height: 4rem; width: 100%; }
    </style></head><body>
      <section data-testid="checkout-shipping-section-of-the-redesigned-page">
        <form aria-label="Shipping address of the order"><button id="target">Pay now</button></form>
      </section>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', form: 'form', section: 'region' },
      inputRoles: {},
      roleSources: 'button,form,section',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });

    const panel = page.locator('#__piwi_anchor_panel');
    await expect(panel).toContainText('data-testid="checkout-shipping-section-of-the-redesigned-page"');
    const row = panel.locator('label').first();
    expect((await row.locator('input[type="checkbox"]').boundingBox())!.width).toBeLessThan(24);
    const style = await row.evaluate((n) => {
      const s = getComputedStyle(n);
      return { fontSize: s.fontSize, fontWeight: s.fontWeight, textTransform: s.textTransform };
    });
    expect(style).toEqual({ fontSize: '12px', fontWeight: '400', textTransform: 'none' });
    const overflow = await panel.evaluate((n) => n.scrollWidth - n.clientWidth);
    expect(overflow).toBe(0);
    const skip = await page.getByRole('button', { name: 'Skip (Esc)' }).boundingBox();
    expect(skip!.height).toBeLessThan(40);
  });

  test('reads each parent’s test id, and counts the leaf’s, from the project’s attribute', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <section data-test="cart" data-testid="lib-cart"><div><button id="target" data-test="rm">Remove</button></div></section>
      <section data-test="wishlist"><button data-test="rm">Remove</button></section>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', section: 'region' },
      inputRoles: {},
      roleSources: 'button,section',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: 'rm',
      testIdAttribute: 'data-test',
    });

    const rows = page.locator('label');
    // The <div> carries no hook.
    await expect(rows.nth(0)).toContainText('add a data-test to make this usable');
    await expect(rows.nth(1)).toContainText('data-test="cart"');
    await expect(rows.nth(1)).toContainText('contains exactly 1 matching element');
    await rows.nth(1).locator('input[type="checkbox"]').check();
    await expect(page.getByText('Selection matches exactly 1 element')).toBeVisible();
    await page.getByRole('button', { name: 'Use selected parents' }).click();

    const anchors = await page.evaluate(() => (globalThis as any).__piwiPickAnchors);
    expect(anchors).toEqual([expect.objectContaining({ tag: 'section', testId: 'cart', testIdCount: 1 })]);
  });

  test('without it, data-testid is the test id it reads', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <section data-test="cart" data-testid="lib-cart"><button id="target" data-test="rm">Remove</button></section>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', section: 'region' },
      inputRoles: {},
      roleSources: 'button,section',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: 'rm',
    });
    const row = page.locator('label').first();
    await expect(row).toContainText('data-testid="lib-cart"');
    // The leaf has no data-testid="rm": none inside.
    await expect(row).toContainText('contains 0 matching elements');
  });

  test('walks out of an open shadow root through its host, and counts inside open shadow roots', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <main data-testid="shop">
        <x-card data-testid="card-1"></x-card>
        <x-card data-testid="card-2"></x-card>
      </main>
      <script>
        for (const card of document.querySelectorAll('x-card')) {
          card.attachShadow({ mode: 'open' }).innerHTML = '<div class="body"><button>Add</button></div>';
        }
      </script>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document
        .querySelector('[data-testid="card-1"]')!
        .shadowRoot!.querySelector('button');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', main: 'main' },
      inputRoles: {},
      roleSources: 'button,main',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });

    const rows = page.locator('label');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('<div> no stable hook');
    await expect(rows.nth(1)).toContainText('<x-card> data-testid="card-1"');
    await expect(rows.nth(1)).toContainText('contains exactly 1 matching element');
    await expect(rows.nth(2)).toContainText('<main> data-testid="shop"');
    await expect(rows.nth(2)).toContainText('contains 2 matching elements');
    await rows.nth(2).locator('input[type="checkbox"]').check();
    await expect(page.getByText('Selection matches 2 elements')).toBeVisible();
    await rows.nth(1).locator('input[type="checkbox"]').check();
    await expect(page.getByText('Selection matches exactly 1 element')).toBeVisible();
    await page.getByRole('button', { name: 'Use selected parents' }).click();

    const anchors = await page.evaluate(() => (globalThis as any).__piwiPickAnchors);
    expect(anchors).toEqual([
      expect.objectContaining({ tag: 'x-card', depth: 2, testId: 'card-1', testIdCount: 1 }),
      expect.objectContaining({ tag: 'main', depth: 3, testId: 'shop', testIdCount: 1, roleCount: 1 }),
    ]);
  });

  test('Escape resolves as skipped', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <form data-testid="signup-form"><button id="target">Join</button></form>
    </body></html>`);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', form: 'form' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => (globalThis as any).__piwiAnchorState)).toBe('skipped');
  });
});

test.describe('showPickerChoices', () => {
  test('renders ranked choices and resolves the clicked index', async ({ page }) => {
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.evaluate(showPickerChoices, {
      failing: `getByText('Pay now')`,
      choices: [
        { locator: `getByTestId('pay-now')`, score: 100 },
        { locator: `getByRole('button', { name: 'Pay now' })`, score: 90 },
      ],
    });
    const buttons = page.locator('button');
    // Two choices plus the trailing "skip" control.
    await expect(buttons).toHaveCount(3);
    await buttons.nth(1).click();
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(1);
  });

  test('keeps its own layout whatever the page styles its buttons and code with', async ({ page }) => {
    await page.setContent(`<!doctype html><html><head><style>
      * { box-sizing: content-box; } body { text-align: center; }
      button { display: inline-flex; min-height: 4rem; padding: 1rem 2rem; }
      code { background: #eee; padding: 0.1em 0.35em; }
      span { display: block; padding: 6px; text-transform: uppercase; }
    </style></head><body></body></html>`);
    await page.evaluate(showPickerChoices, {
      failing: `locator('.primary')`,
      choices: [{ locator: `getByRole('button', { name: 'Pay now' })`, score: 90 }],
    });
    const list = page.locator('#__piwi_picker_choices > div');
    expect(await list.evaluate((n) => n.scrollWidth - n.clientWidth)).toBe(0);
    const choice = page.getByRole('button', { name: /Pay now/ });
    expect((await choice.boundingBox())!.height).toBeLessThan(50);
    expect(await choice.evaluate((n) => getComputedStyle(n).textAlign)).toBe('left');
    const failing = page.getByText('Replaces').locator('code');
    expect(await failing.evaluate((n) => getComputedStyle(n).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  });

  test('skip resolves to -1', async ({ page }) => {
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.evaluate(showPickerChoices, {
      failing: null,
      choices: [{ locator: `getByTestId('x')`, score: 100 }],
    });
    await page.getByText('Skip — keep the failure as-is').click();
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(-1);
    expect(await page.evaluate(() => typeof (globalThis as any).__piwiChoiceCleanup)).toBe('undefined');
  });

  test('takes a click on a choice while the page shows a modal dialog', async ({ page }) => {
    await page.setContent(
      '<!doctype html><dialog id="d"><button>Close</button></dialog><script>d.showModal()</script>',
    );
    await page.evaluate(showPickerChoices, {
      failing: null,
      choices: [
        { locator: `getByTestId('pay-now')`, score: 100 },
        { locator: `getByRole('button', { name: 'Pay now' })`, score: 90 },
      ],
    });
    expect(await page.locator('#__piwi_picker_choices').evaluate((el) => el.parentElement!.id)).toBe('d');
    await page.locator('#__piwi_picker_choices button').nth(1).click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(1);
    await expect(page.locator('#__piwi_picker_choices')).toHaveCount(0);
  });

  test('goes back to the body when the page closes the modal dialog it shows in', async ({ page }) => {
    await page.setContent(
      '<!doctype html><dialog id="d"><button>Close</button></dialog><script>d.showModal()</script>',
    );
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('d');
    await page.evaluate(() => (document.getElementById('d') as HTMLDialogElement).close());
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.locator('#__piwi_picker_choices').getByRole('button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  for (const [how, content] of Object.entries(TWO_DIALOGS)) {
    test(`shows in the topmost of two modal dialogs ${how}, whichever opened first`, async ({ page }) => {
      for (const order of [
        ['a', 'b'],
        ['b', 'a'],
      ]) {
        await page.setContent(`<!doctype html>${content}`);
        await showModals(page, order);
        await page.evaluate(showPickerChoices, {
          failing: null,
          choices: [{ locator: `getByTestId('x')`, score: 100 }],
        });
        expect(await parentOf(page, '#__piwi_picker_choices')).toBe(order[1]);
        await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
        expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
      }
    });
  }

  test('goes to the modal dialog still open when the one it shows in closes', async ({ page }) => {
    await page.setContent(`<!doctype html>${TWO_DIALOGS['side by side']}`);
    await showModals(page, ['a']);
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('a');
    await showModals(page, ['b']);
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('b');
    await page.evaluate(() => (document.getElementById('a') as HTMLDialogElement).close());
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('b');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('goes into a modal dialog the page opens after it shows', async ({ page }) => {
    await page.setContent('<!doctype html><dialog id="d"><button>Close</button></dialog>');
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.evaluate(() => setTimeout(() => (document.getElementById('d') as HTMLDialogElement).showModal(), 50));
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('d');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('shows in the topmost modal dialog when its box is off screen', async ({ page }) => {
    await page.setContent(
      '<!doctype html><dialog id="b" style="margin:0;top:-2000px;bottom:auto"><button>B</button></dialog><dialog id="a"><button>A</button></dialog>',
    );
    await showModals(page, ['a', 'b']);
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('b');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('stays in the page when the page takes the modal dialog it shows in out of the document', async ({ page }) => {
    await page.setContent(
      '<!doctype html><dialog id="d"><button>Close</button></dialog><script>d.showModal()</script>',
    );
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('d');
    await page.evaluate(() => document.getElementById('d')!.remove());
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('keeps its clicks from the modal dialog it shows in, which closes on a click outside its content', async ({
    page,
  }) => {
    await page.setContent(`<!doctype html><dialog id="d"><div id="content"><button>Close</button></div></dialog>
      <script>
        d.addEventListener('click', (e) => { if (!document.getElementById('content').contains(e.target)) d.close(); });
        d.showModal();
      </script>`);
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    // The list's backdrop, then its panel away from a button.
    await page.mouse.click(4, 4);
    const panel = (await page.locator('#__piwi_picker_choices > div').boundingBox())!;
    await page.mouse.click(panel.x + 4, panel.y + 4);
    expect(await page.evaluate(() => (document.getElementById('d') as HTMLDialogElement).open)).toBe(true);
    await expect(page.locator('#__piwi_picker_choices')).toHaveCount(1);
  });

  test('leaves the page unanswered through its cleanup, its keys with it', async ({ page }) => {
    await page.setContent('<!doctype html><html><body><p>The page</p></body></html>');
    await page.evaluate(showPickerChoices, {
      failing: null,
      choices: [{ locator: `getByTestId('x')`, score: 100 }],
    });
    await expect(page.locator('button')).toHaveCount(2);
    await page.evaluate(() => (globalThis as any).__piwiChoiceCleanup());
    await expect(page.locator('button')).toHaveCount(0);
    await page.keyboard.press('Escape');
    expect(
      await page.evaluate(() => [(globalThis as any).__piwiPickChoice, typeof (globalThis as any).__piwiChoiceCleanup]),
    ).toEqual([undefined, 'undefined']);
    await expect(page.locator('body')).toHaveText('The page');
  });
});

test.describe('the element overlay and the anchors step over two modal dialogs', () => {
  for (const [how, content] of Object.entries(TWO_DIALOGS)) {
    test(`show in the topmost of two modal dialogs ${how}`, async ({ page }) => {
      for (const order of [
        ['a', 'b'],
        ['b', 'a'],
      ]) {
        await page.setContent(`<!doctype html>${content}`);
        await showModals(page, order);
        await page.evaluate(installPickerOverlay, { transport: 'global' as const, failing: null });
        expect(await parentOf(page, '#__piwi_picker_banner')).toBe(order[1]);
        await page.evaluate(() => (globalThis as any).__piwiPickCleanup());
        await page.evaluate((id) => {
          (globalThis as any).__piwiPickedElement = document.querySelector(`#${id} > button`);
        }, order[1]);
        await page.evaluate(showAnchorPicker, {
          tagRoles: { button: 'button', dialog: 'dialog' },
          inputRoles: {},
          roleSources: 'button',
          leafRole: 'button',
          leafLevel: null,
          leafTestId: null,
        });
        expect(await parentOf(page, '#__piwi_anchor_panel')).toBe(order[1]);
        await page.getByRole('button', { name: 'Skip (Esc)' }).click({ timeout: 3000 });
        expect(await page.evaluate(() => (globalThis as any).__piwiAnchorState)).toBe('skipped');
      }
    });
  }
});

test.describe('the element overlay and the anchors step in a modal dialog that closes on a click outside it', () => {
  const PAGE = `<!doctype html><dialog id="d"><div id="content"><button id="pay">Pay</button></div></dialog>
    <script>
      d.addEventListener('click', (e) => { if (!document.getElementById('content').contains(e.target)) d.close(); });
      d.showModal();
    </script>`;
  const isOpen = (page: Page) => page.evaluate(() => (document.getElementById('d') as HTMLDialogElement).open);

  test('the banner of the element overlay keeps its clicks', async ({ page }) => {
    await page.setContent(PAGE);
    await page.evaluate(installPickerOverlay, { transport: 'global' as const, failing: null });
    const banner = (await page.locator('#__piwi_picker_banner').boundingBox())!;
    await page.mouse.click(banner.x + 4, banner.y + 4);
    expect(await isOpen(page)).toBe(true);
  });

  test('the panel of the anchors step keeps its clicks, on its padding and on a row', async ({ page }) => {
    await page.setContent(PAGE);
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('pay');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', dialog: 'dialog' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });
    const panel = (await page.locator('#__piwi_anchor_panel').boundingBox())!;
    await page.mouse.click(panel.x + 4, panel.y + 4);
    expect(await isOpen(page)).toBe(true);
    await page.locator('#__piwi_anchor_panel label').first().click({ timeout: 3000 });
    expect(await isOpen(page)).toBe(true);
    await expect(page.locator('#__piwi_anchor_panel')).toHaveCount(1);
  });
});

test.describe('a modal dialog in a web component’s shadow root', () => {
  /**
   * `<x-modal>`: a web component whose open shadow root holds a `<dialog>` with a button and a slot, its id the host's
   * followed by `-dialog`; `open()` shows it as a modal, `close()` closes it.
   */
  const LATE_COMPONENT = `<script>
    window.defineModal = () => customElements.define('x-modal', class extends HTMLElement {
      connectedCallback() {
        if (this.shadowRoot) return;
        this.attachShadow({ mode: 'open' }).innerHTML =
          '<dialog id="' + this.id + '-dialog"><button>Close</button><slot></slot></dialog>';
      }
      open() { this.shadowRoot.querySelector('dialog').showModal(); }
      close() { this.shadowRoot.querySelector('dialog').close(); }
    });
  </script>`;
  /** `<x-modal>` defined as the page loads. */
  const COMPONENT = `${LATE_COMPONENT}<script>defineModal()</script>`;
  /** Calls `open` or `close` on the component of `id`. */
  const toggle = (page: Page, id: string, how: 'open' | 'close') =>
    page.evaluate(([host, call]) => (document.getElementById(host) as any)[call](), [id, how] as const);
  const CHOICES = { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] };

  /** Each overlay, shown on the page, and the id of a node of its own. */
  const OVERLAYS = {
    'the choice list': {
      id: '#__piwi_picker_choices',
      show: (page: Page) => page.evaluate(showPickerChoices, CHOICES),
    },
    'the element overlay': {
      id: '#__piwi_picker_banner',
      show: (page: Page) => page.evaluate(installPickerOverlay, { transport: 'global' as const, failing: null }),
    },
    'the anchors step': {
      id: '#__piwi_anchor_panel',
      show: async (page: Page) => {
        await page.evaluate(() => {
          (globalThis as any).__piwiPickedElement = document.getElementById('m')!.shadowRoot!.querySelector('button');
        });
        await page.evaluate(showAnchorPicker, {
          tagRoles: { button: 'button', dialog: 'dialog' },
          inputRoles: {},
          roleSources: 'button',
          leafRole: 'button',
          leafLevel: null,
          leafTestId: null,
        });
      },
    },
  };

  for (const [name, overlay] of Object.entries(OVERLAYS)) {
    test(`${name} follows it as it closes, opens again and leaves the page`, async ({ page }) => {
      await page.setContent(`<!doctype html>${COMPONENT}<x-modal id="m"></x-modal>`);
      await toggle(page, 'm', 'open');
      await overlay.show(page);
      expect(await parentOf(page, overlay.id)).toBe('m-dialog');
      await toggle(page, 'm', 'close');
      await expect.poll(() => parentOf(page, overlay.id)).toBe('body');
      await toggle(page, 'm', 'open');
      await expect.poll(() => parentOf(page, overlay.id)).toBe('m-dialog');
      await page.evaluate(() => document.getElementById('m')!.remove());
      await expect.poll(() => parentOf(page, overlay.id)).toBe('body');
    });
  }

  test('the choice list walks none of the page for a shadow root the page adds without a modal dialog, its scan aside', async ({
    page,
  }) => {
    // The scan for shadow roots attached late runs once a second: the paused clock stays short of it.
    await page.clock.install({ time: 0 });
    await page.setContent(`<!doctype html><script>
      // Counts the walks of the whole document.
      window.walks = 0;
      const own = Document.prototype.querySelectorAll;
      Document.prototype.querySelectorAll = function (selector) {
        if (selector === '*') window.walks++;
        return own.call(this, selector);
      };
    </script>`);
    await page.clock.pauseAt(1000);
    await page.evaluate(showPickerChoices, CHOICES);
    await page.evaluate(() => {
      (window as any).walks = 0;
      for (let i = 0; i < 5; i++) {
        const host = document.createElement('div');
        host.attachShadow({ mode: 'open' }).innerHTML = '<p>Card</p>';
        document.body.appendChild(host);
      }
    });
    // A change the watch sees after them: their records are read by then.
    await page.evaluate(() => document.body.appendChild(document.createElement('p')));
    await page.clock.runFor(50);
    expect(await page.evaluate(() => (window as any).walks)).toBe(0);
    await page.clock.runFor(1000);
    expect(await page.evaluate(() => (window as any).walks)).toBe(1);
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('body');
  });

  test('the choice list goes into one a custom element defined after it shows opens', async ({ page }) => {
    await page.setContent(`<!doctype html>${LATE_COMPONENT}<x-modal id="m"></x-modal>`);
    await page.evaluate(showPickerChoices, CHOICES);
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.evaluate(() => {
      (window as any).defineModal();
      (document.getElementById('m') as any).open();
    });
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('m-dialog');
    await toggle(page, 'm', 'close');
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('the choice list leaves one it went into as it closes, whatever showed it the dialog', async ({ page }) => {
    // The page keeps the focus events to itself, and nothing else changes: the list finds the dialog by its scan.
    await page.setContent(
      `<!doctype html>${LATE_COMPONENT}<x-modal id="m"></x-modal>` +
        `<script>addEventListener('focusin', (e) => e.stopImmediatePropagation(), true)</script>`,
    );
    await page.evaluate(showPickerChoices, CHOICES);
    await page.evaluate(() => {
      (window as any).defineModal();
      (document.getElementById('m') as any).open();
    });
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('m-dialog');
    await toggle(page, 'm', 'close');
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('the choice list shows in it, takes a click, and follows it as it closes, opens and leaves', async ({
    page,
  }) => {
    await page.setContent(`<!doctype html>${COMPONENT}<x-modal id="m"></x-modal>`);
    await toggle(page, 'm', 'open');
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('m-dialog');
    await toggle(page, 'm', 'close');
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await toggle(page, 'm', 'open');
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('m-dialog');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('the choice list stays in the page when the page takes the component out of the document', async ({ page }) => {
    await page.setContent(`<!doctype html>${COMPONENT}<x-modal id="m"></x-modal>`);
    await toggle(page, 'm', 'open');
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('m-dialog');
    await page.evaluate(() => document.getElementById('m')!.remove());
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('the choice list goes into one the page adds and opens after it shows', async ({ page }) => {
    await page.setContent(`<!doctype html>${COMPONENT}`);
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await parentOf(page, '#__piwi_picker_choices')).toBe('body');
    await page.evaluate(() => {
      const host = document.createElement('x-modal');
      host.id = 'late';
      document.body.appendChild(host);
      (host as any).open();
    });
    await expect.poll(() => parentOf(page, '#__piwi_picker_choices')).toBe('late-dialog');
    await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
  });

  test('the choice list shows in the topmost of it and a modal dialog of the document, whichever opened first', async ({
    page,
  }) => {
    for (const order of [
      ['a', 'm'],
      ['m', 'a'],
    ]) {
      await page.setContent(
        `<!doctype html>${COMPONENT}<dialog id="a"><button>A</button></dialog>` +
          '<x-modal id="m"><p style="margin:0;font-size:80px">Slotted text</p></x-modal>',
      );
      for (const id of order) {
        if (id === 'a') await showModals(page, ['a']);
        else await toggle(page, 'm', 'open');
      }
      await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
      expect(await parentOf(page, '#__piwi_picker_choices')).toBe(order[1] === 'a' ? 'a' : 'm-dialog');
      await page.locator('#__piwi_picker_choices button').first().click({ timeout: 3000 });
      expect(await page.evaluate(() => (globalThis as any).__piwiPickChoice)).toBe(0);
    }
  });

  test('the element overlay and the anchors step show in it', async ({ page }) => {
    await page.setContent(`<!doctype html>${COMPONENT}<x-modal id="m"></x-modal>`);
    await toggle(page, 'm', 'open');
    await page.evaluate(installPickerOverlay, { transport: 'global' as const, failing: null });
    expect(await parentOf(page, '#__piwi_picker_banner')).toBe('m-dialog');
    await page.evaluate(() => (globalThis as any).__piwiPickCleanup());
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('m')!.shadowRoot!.querySelector('button');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', dialog: 'dialog' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });
    expect(await parentOf(page, '#__piwi_anchor_panel')).toBe('m-dialog');
    await page.getByRole('button', { name: 'Skip (Esc)' }).click({ timeout: 3000 });
    expect(await page.evaluate(() => (globalThis as any).__piwiAnchorState)).toBe('skipped');
  });
});

test.describe('what the anchors step and the choice list add to the page', () => {
  test('is each marked as Piwi’s own, with an `__piwi` id, which Pick on the image leaves out', async ({ page }) => {
    await page.setContent(`<!doctype html><html><body>
      <form data-testid="signup-form"><button id="target">Join</button></form>
    </body></html>`);
    const added = () =>
      page.evaluate(() =>
        [...document.body.children].filter((el) => el.tagName !== 'FORM' && el.tagName !== 'SCRIPT').map((el) => el.id),
      );
    await page.evaluate(() => {
      (globalThis as any).__piwiPickedElement = document.getElementById('target');
    });
    await page.evaluate(showAnchorPicker, {
      tagRoles: { button: 'button', form: 'form' },
      inputRoles: {},
      roleSources: 'button',
      leafRole: 'button',
      leafLevel: null,
      leafTestId: null,
    });
    expect(await added()).toEqual([
      '__piwi_anchor_picked',
      '__piwi_anchor_outline',
      '__piwi_anchor_label',
      '__piwi_anchor_panel',
    ]);
    await page.evaluate(() => (globalThis as any).__piwiAnchorCleanup());
    expect(await added()).toEqual([]);
    await page.evaluate(showPickerChoices, { failing: null, choices: [{ locator: `getByTestId('x')`, score: 100 }] });
    expect(await added()).toEqual(['__piwi_picker_choices']);
  });
});
