// The developer's browser: Chromium with the built Piwi Picker in a profile of its own, the dashboard in its first
// window, the Runs window at its tile, and Piwi Picker paired with VS Code's Send to editor listener through its
// settings page. The test's browser, which the run the editor starts opens, is reached over its debugging port.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chromium } from 'playwright';
import { waitFor } from './script.mjs';
import { REPO_ROOT } from './workspace.mjs';

const PICKER_DIST = path.join(REPO_ROOT, 'apps', 'extension', 'dist');

/**
 * The built extension, copied with the grant of the editor's address already held, which **Pair**'s click asks the
 * browser for (a prompt no script can answer): the settings page then finds it granted and pairs at once.
 */
function pickerWithGrant(dir, origin) {
  if (!fs.existsSync(path.join(PICKER_DIST, 'manifest.json'))) {
    throw new Error('Piwi Picker is not built: run `npm run extension:build` in apps/extension first.');
  }
  fs.cpSync(PICKER_DIST, dir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  manifest.host_permissions = [...(manifest.host_permissions ?? []), `${origin}/*`];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

/** The extension's service worker, once it has registered. */
async function extensionWorker(context) {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const [worker] = context.serviceWorkers();
    if (worker) return worker;
    if (Date.now() > deadline) throw new Error("Piwi Picker's service worker never registered");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export class DeveloperBrowser {
  constructor(context, worker) {
    this.context = context;
    this.worker = worker;
    this.extensionId = worker.url().split('/')[2];
  }

  /** The page of an extension page's path. */
  url(page) {
    return `chrome-extension://${this.extensionId}/${page}`;
  }

  /** Pairs Piwi Picker with the editor through its settings page, as a person pastes the address there. */
  async pair(address) {
    const page = await this.context.newPage();
    try {
      await page.goto(this.url('options.html#editor-card'));
      await page.locator('html[data-ready]').waitFor({ state: 'attached' });
      await page.locator('#editor-manual > summary').click();
      await page.locator('#editor-address').fill(address);
      await page.locator('#editor-address-pair').click();
      // The pill reads exactly "Paired", never "Not paired".
      await page.locator('#editor-pill', { hasText: /^\s*Paired\s*$/ }).waitFor({ timeout: 15_000 });
    } finally {
      await page.close();
    }
  }

  /**
   * Opens the Runs window from the toolbar popup's **Runs** tile, as a person does once, and places it at `tile`
   * (CSS pixels); resolves with its page once it follows the paired editor. The popup shows the tile as it opens, once
   * Piwi Picker's worker reaches the paired editor's hub, which it may not have yet just after the pairing: the popup
   * is opened again until it shows the tile, as a person does.
   */
  async openRuns(tile) {
    const { popup, button } = await waitFor(
      async () => {
        const popup = await this.context.newPage();
        await popup.goto(this.url('popup.html'));
        const button = popup.getByRole('button', { name: /Runs/ });
        const shown = await button.waitFor({ timeout: 5_000 }).then(
          () => true,
          () => false,
        );
        if (shown) return { popup, button };
        await popup.close();
        return null;
      },
      "the popup's Runs tile, once Piwi Picker reaches the editor's hub",
      90_000,
    ).catch((error) => this.whyNoHub(error));
    try {
      // Waited for together, so a click that fails leaves no wait for the window to reject unheard.
      const [runs] = await Promise.all([
        this.context.waitForEvent('page', (page) => page.url().endsWith('/runs.html')),
        button.click(),
      ]);
      this.runs = runs;
    } finally {
      await popup.close();
    }
    await this.runs.locator('html[data-ready]').waitFor({ state: 'attached' });
    await this.worker.evaluate(
      async (bounds) => {
        const windows = await chrome.windows.getAll({ populate: true });
        const runs = windows.find((w) => w.tabs?.some((t) => t.url?.endsWith('/runs.html')));
        if (runs?.id !== undefined) await chrome.windows.update(runs.id, { ...bounds, state: 'normal' });
      },
      { left: tile.x, top: tile.y, width: tile.width, height: tile.height },
    );
    await this.runs.getByText(/Following 1 editor window/).waitFor({ timeout: 30_000 });
    return this.runs;
  }

  /**
   * Zooms the tab of the browser's first window (the dashboard's) to `factor`, as a person does with Ctrl and +: the
   * zoom holds for every page of its origin, the Runs window's pages left as they are.
   */
  async zoomDashboard(factor) {
    await this.worker.evaluate(async (zoom) => {
      const [tab] = await chrome.tabs.query({ windowType: 'normal' });
      await chrome.tabs.setZoom(tab.id, zoom);
    }, factor);
  }

  /**
   * Throws `error` with what the Runs window, opened by its address, says of the editor's hub: searching for it, out
   * of reach, or no access. The window stays open for the failed set's screen.
   */
  async whyNoHub(error) {
    const runs = await this.context.newPage();
    await runs.goto(this.url('runs.html')).catch(() => undefined);
    await runs
      .locator('html[data-ready]')
      .waitFor({ state: 'attached', timeout: 10_000 })
      .catch(() => undefined);
    const said = await runs
      .locator('body')
      .innerText()
      .catch(() => '');
    // What the worker holds of the pairing: the address and the length of the token, never the token.
    const worker = this.context.serviceWorkers().at(-1) ?? this.worker;
    const held = await worker
      .evaluate(async () => {
        const local = await chrome.storage.local.get(null);
        const keys = Object.keys(local).filter((key) => /pair/i.test(key));
        const editor = await new Promise((resolve) => {
          const request = indexedDB.open('piwi-secrets');
          request.onerror = () => resolve(`not opened: ${request.error}`);
          request.onsuccess = () => {
            try {
              const read = request.result.transaction('secrets', 'readonly').objectStore('secrets').get('editor');
              read.onsuccess = () => resolve(read.result);
              read.onerror = () => resolve(`not read: ${read.error}`);
            } catch (why) {
              resolve(`no store: ${why}`);
            }
          };
        });
        const shown =
          editor && typeof editor === 'object'
            ? { url: editor.url, token: typeof editor.token === 'string' ? `${editor.token.length} chars` : null }
            : editor;
        return JSON.stringify({ local: keys.map((key) => [key, local[key]]), editor: shown ?? null });
      })
      .catch((why) => `the worker did not answer: ${why.message}`);
    throw new Error(
      `${error.message}; the Runs window says: ${said.replace(/\s+/g, ' ').trim().slice(0, 400)}; the worker holds ${held}`,
    );
  }

  async close() {
    await this.context.close().catch(() => {});
  }
}

/**
 * Launches the developer's browser on a profile under `dir`, Piwi Picker granted `editorOrigin`, its first window over
 * the whole screen (`screen`, CSS pixels) at device scale `scale`; what its pages and Piwi Picker's worker log goes to
 * `log`.
 */
export async function launchDeveloperBrowser({ dir, editorOrigin, screen, scale, log }) {
  const extension = pickerWithGrant(path.join(dir, 'piwi-picker'), editorOrigin);
  const profile = path.join(dir, 'profile');
  const context = await chromium.launchPersistentContext(profile, {
    headless: false,
    viewport: null,
    // The developer works in the dark: the dashboard and Piwi Picker's pages follow the system's scheme.
    colorScheme: 'dark',
    // A signal stops the take through `showcase.mjs`'s handlers, which keep the screen before the browser closes.
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      '--window-position=0,0',
      `--window-size=${screen.width},${screen.height}`,
      `--force-device-scale-factor=${scale}`,
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
  const worker = await extensionWorker(context);
  // What Piwi Picker's worker and pages say, for the log a failure keeps.
  const write = (where, message) =>
    fs.appendFileSync(log, `${new Date().toISOString()} ${where} ${message.type()}: ${message.text()}\n`);
  worker.on('console', (message) => write('worker', message));
  context.on('page', (page) => page.on('console', (message) => write(page.url(), message)));
  return new DeveloperBrowser(context, worker);
}

/**
 * The test's browser, which a headed run opens with a debugging port (the checkout's Playwright config): attached
 * over that port, its page the test's, for gestures a person makes in it. Waits up to `ms` for the browser.
 */
export async function attachTestBrowser(port, ms = 60_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5_000 });
      const page = browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => !p.url().startsWith('about:'));
      if (page) return { browser, page };
      await browser.close();
    } catch {
      // Not up yet.
    }
    if (Date.now() > deadline) throw new Error(`the test's browser never listened on port ${port}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Of a page's viewport corners, as `cornersOf` reads them, the first of the outermost ones whose element holds
 * nothing there: an element of the page's own (not Piwi's), with no text of its own, outside anything a click acts
 * on, such as the page's main column or its body. Null when no corner is empty.
 */
export function emptyCorner(corners) {
  const empty = corners.filter((corner) => corner.depth >= 0 && corner.own && !corner.text && !corner.control);
  return empty.reduce((best, corner) => (best && best.depth <= corner.depth ? best : corner), null);
}

/** The ARIA roles of what a click acts on: a landmark's or a toolbar's role is no control. */
const CONTROL_ROLES = [
  'button',
  'link',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'textbox',
  'searchbox',
  'combobox',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
];

/** What a click acts on, by its element or its role, and what the keyboard's focus reaches in its order. */
const CONTROL = [
  'a[href]',
  'button',
  'input',
  'select',
  'textarea',
  'label',
  'summary',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex^="-"])',
  ...CONTROL_ROLES.map((role) => `[role="${role}"]`),
].join(', ');

/**
 * Each viewport corner of `page`, 2 pixels in, top left first, with the element there: how many elements hold it (-1
 * for none), whether it is the page's own (outside any element of Piwi's, whose ids start with `__piwi`), whether it
 * has text of its own, and whether it is, or is inside, something a click acts on (`CONTROL`).
 */
export function cornersOf(page) {
  return page.evaluate((control) => {
    const [right, bottom] = [window.innerWidth - 3, window.innerHeight - 3];
    const points = [
      [2, 2],
      [right, 2],
      [2, bottom],
      [right, bottom],
    ];
    return points.map(([x, y]) => {
      const element = document.elementFromPoint(x, y);
      let depth = -1;
      for (let at = element; at; at = at.parentElement) depth++;
      return {
        x,
        y,
        depth,
        own: !element?.closest('[id^="__piwi"]'),
        text: [...(element?.childNodes ?? [])].some((node) => node.nodeType === 3 && node.textContent.trim()),
        control: !!element?.closest(control),
      };
    });
  }, CONTROL);
}

/**
 * Parks the pointer of the test's `page` in an empty corner of it (`emptyCorner`), outside any gesture, before a
 * recording starts: the pointer leaves what it rested on for a place that holds no text and no control, and stays
 * there, so the recorder, which outlines what the pointer moves onto, outlines nothing.
 */
export async function parkPointer(page) {
  const corners = await cornersOf(page);
  const corner = emptyCorner(corners);
  if (!corner)
    throw new Error(`no corner of the test's page is empty to park its pointer in: ${JSON.stringify(corners)}`);
  await page.mouse.move(corner.x, corner.y);
}
