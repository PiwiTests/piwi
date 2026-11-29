// The story, beat by beat: what the viewer reads (the lines), the windows each beat is about (`focus`), what it does
// on the real tools (`run`, through the gestures) and what it must have left (`check`).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beat, expect, waitFor } from './lib/script.mjs';
import { TILES } from './lib/set.mjs';
import { Agent, codeOf, pageSummary, refOf, runsServer } from './lib/agent.mjs';
import { dataUrlBytes, decodeImage, likeness } from './lib/likeness.mjs';
import {
  RUN_VERDICT,
  laneLogProblems,
  readWatchLog,
  recordWatch,
  runningLines,
  tileProblems,
  watchedProblems,
} from './lib/watching.mjs';
import { PAGE_OBJECT, SPEC, push, read } from './lib/workspace.mjs';

/** The page object's line the test fails at, and the call on it. */
const FAILING_LINE = 19;
const BROKEN = "getByRole('button', { name: 'Place order' })";
const FIXED = "getByRole('button', { name: 'Pay now' })";

/** The step the recording writes for the box the redesign added. */
const TERMS = "getByRole('checkbox', { name: 'I accept the terms' })";

/** `text` as a regular expression's literal. */
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The test the developer starts in the last part, its last line the place it stops at, which the agent finishes. */
const NEW_TEST_TITLE = 'opens the orders after checkout';
const NEW_TEST_LAST = "await expect(page.getByRole('link', { name: 'Cart' })).toHaveText('Cart (0)');";
const NEW_TEST = [
  `  test('${NEW_TEST_TITLE}', feature('Orders'), async ({ page, signedIn, productsPage, checkoutPage, shopper }) => {`,
  "    await productsPage.addToCart('Water bottle');",
  "    await page.getByRole('link', { name: 'Cart' }).click();",
  "    await page.getByRole('button', { name: 'Checkout' }).click();",
  '    await checkoutPage.placeOrder(shopper);',
  `    ${NEW_TEST_LAST}`,
  '  });',
  '',
].join('\n');

/** A project of the instance's own history (the demo's, seeded): a week of runs on main, its clusters, its flaky tests. */
const HISTORY_PROJECT = 'E2E Checkout';

/** The command that runs the test at the cursor headed, stopping at the editor's breakpoints. */
const DEBUG_AT_CURSOR = 'Piwi: Debug the test at the cursor';

/** The command that gives an agent the runs' MCP server. */
const COPY_RUNS_MCP = "Piwi: Copy the runs' MCP server configuration for agents";

/**
 * Brings `file` up in VS Code's editor, as a person does: nothing when its tab is the active one, a click on its tab
 * when it has one, else Quick Open on its name (`shop.spec`), Enter once its row leads the list.
 */
async function openFile(vscode, gesture, file) {
  const name = file.split('/').pop();
  const tab = vscode.locator('.editor-group-container.active .tab', { hasText: name }).first();
  if (await vscode.locator('.editor-group-container.active .tab.active', { hasText: name }).count()) return;
  if (await tab.count()) await gesture.click('vscode', tab);
  else {
    await gesture.press('vscode', 'Control+P');
    await gesture.type('vscode', vscode.locator('.quick-input-widget input'), name.replace(/\.[^.]+$/, ''));
    await vscode.locator('.quick-input-list .monaco-list-row').first().filter({ hasText: name }).waitFor();
    await gesture.press('vscode', 'Enter');
  }
  await vscode.locator('.editor-group-container.active .tab.active', { hasText: name }).waitFor();
}

/**
 * Puts the active editor's cursor on `line`, as a person does: a click on the line when the editor shows it whole, into
 * its code or else at its start, wherever nothing of the editor's covers it (a failure's note); else, or with `keys`
 * (a line whose failure's hover would open under the pointer), Go to Line (Ctrl+G) and its number.
 */
async function goToLine(vscode, gesture, line, { keys = false } = {}) {
  const editor = vscode.locator('.editor-group-container.active .monaco-editor').first();
  const number = editor.locator('.line-numbers', { hasText: new RegExp(`^\\s*${line}\\s*$`) }).first();
  const view = await editor.locator('.editor-scrollable').first().boundingBox();
  const box = (await number.count()) ? await number.boundingBox() : null;
  const lines = editor.locator('.view-lines').first();
  let position = null;
  if (!keys && box && view && box.y >= view.y && box.y + 2 * box.height <= view.y + view.height) {
    const area = await lines.boundingBox();
    // Into the line's code, else at its start.
    for (const x of [Math.min(240, view.width / 3), 8]) {
      const at = { x: view.x - area.x + x, y: box.y - area.y + box.height / 2 };
      const free = await lines.click({ position: at, trial: true, timeout: 1000 }).then(
        () => true,
        () => false,
      );
      if (free) {
        position = at;
        break;
      }
    }
  }
  if (position) await gesture.click('vscode', lines, { position });
  else {
    await gesture.press('vscode', 'Control+G');
    await gesture.type('vscode', vscode.locator('.quick-input-widget input'), String(line));
    await gesture.press('vscode', 'Enter');
  }
  await cursorLine(vscode, line).waitFor();
}

/** The text of the active editor's first line holding `text`, as far as it goes: what a look at a line frames. */
const codeLine = (vscode, text) =>
  vscode.locator('.editor-group-container.active .view-line', { hasText: text }).first().locator(':scope > span');

/** The active editor's line number of the cursor, once it stands on `line`. */
const cursorLine = (vscode, line) =>
  vscode.locator('.editor-group-container.active .line-numbers.active-line-number', {
    hasText: new RegExp(`^\\s*${line}\\s*$`),
  });

/** The spec's line where the test titled `title` starts, as the checkout's file stands now. */
const testLine = (repo, title) =>
  read(repo.shop, SPEC)
    .split('\n')
    .findIndex((text) => text.includes(`test('${title}'`)) + 1;

/** The text of the active editor's line that a running test's mark (`Worker 1 · …`) follows, or null. */
const markedLine = (vscode) =>
  vscode.evaluate(() => {
    for (const span of document.querySelectorAll('.editor-group-container.active .view-line span')) {
      if (!/^"Worker \d+/.test(getComputedStyle(span, '::after').content)) continue;
      return (
        span
          .closest('.view-line')
          ?.textContent?.replace(/\u00a0/g, ' ')
          .trim() || null
      );
    }
    return null;
  });

/** Waits until VS Code marks the line a running test is in, and gives the marks. */
const runningLineShown = (vscode) =>
  waitFor(
    async () => {
      const marks = await runningLines(vscode);
      return marks.length ? marks : null;
    },
    'the running line in the spec',
    120_000,
  );

/** Closes VS Code's worker panel by its tab's Close button, and the code has the window again. */
async function closeWorkerPanel(vscode, gesture) {
  const tab = vscode.getByRole('tab', { name: /^Piwi: worker/ });
  await gesture.click('vscode', tab.getByRole('button', { name: /^Close/ }));
  await tab.waitFor({ state: 'detached' });
}

/** Waits until the Runs window shows no live run of the checkout: the one going on ended. */
const runEnded = (runs) => waitFor(async () => (await runCard(runs).count()) === 0, 'the run to end', 60_000);

/** The statuses of a test that ended. */
const FINISHED = new Set(['passed', 'failed', 'timedout', 'skipped', 'interrupted']);

/** The run card of the developer's checkout in the Runs window. */
const runCard = (runs) => runs.getByRole('region', { name: 'shop' }).and(runs.locator('.run:not(.ended)'));

/** What hides Piwi's pause bar from an image of the page, as the reporter hides it from the stop's image. */
const PAUSE_BAR_HIDDEN = '#__piwi-pause-bar { display: none !important; }';

/** How long VS Code's worker panel is watched showing a running test. */
const WATCH_MS = 5000;

/** The workers of the fix's CI run: one for each test of the shop's suite, so Watch all shows them side by side. */
const CI_WORKERS = 3;

/**
 * How slowly the fix's CI run plays its tests, in ms an action: slow enough that each of its workers is still running
 * when a take, paced as a person, has opened the run page and Watch all.
 */
const CI_SLOW_MO = '2000';

/** The name of the image of the page in VS Code's worker panel ("Piwi: worker N"). */
const WORKER_IMAGE = "The page of the worker's test";

/** The frame of VS Code's worker panel, a webview beside the editor, once it shows; null before. */
async function workerView(vscode) {
  for (const frame of vscode.frames()) {
    if (
      await frame
        .locator(`img#page[alt="${WORKER_IMAGE}"]`)
        .count()
        .catch(() => 0)
    )
      return frame;
  }
  return null;
}

/**
 * Runs `act` with `SLOW_MO` in the checkout's `.env`, which its Playwright config reads, so a run started from the
 * editor meanwhile is slowed enough to watch, as the fix's CI run is; the `.env` is put back after.
 */
async function slowedDown(shop, act) {
  const file = path.join(shop, '.env');
  const env = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, `${env}SLOW_MO=1000\n`);
  try {
    return await act();
  } finally {
    fs.writeFileSync(file, env);
  }
}

export const STORY = [
  beat({
    id: 'title',
    title: 'Piwi',
    seconds: 3,
    focus: ['card'],
    lines: { en: ['Your Playwright results, kept and explained.'] },
  }),

  beat({
    id: 'intro',
    title: 'Introduction',
    seconds: 7,
    focus: ['card'],
    lines: {
      en: [
        'Piwi’s reporter sends every Playwright run to your own dashboard.',
        'Here is one CI failure, followed to its fix.',
      ],
    },
  }),

  beat({
    id: 'red-run',
    title: 'The red run',
    part: { title: 'CI is red', what: 'The failure page says what broke.' },
    seconds: 22,
    focus: ['dashboard'],
    lines: {
      en: [
        'The checkout was redesigned, and CI went red on main.',
        { text: 'Piwi’s failure page says why: the button the test clicks is gone,', at: 'failure' },
        { text: 'and it names the fix: the button is now “Pay now”.', at: 'fix' },
      ],
    },
    async run({ dashboard, gesture, instance, state, say }) {
      const [red] = await instance.runs();
      state.redRun = await instance.run(red.id);
      state.failing = state.redRun.testCases.find((c) => c.title === 'places an order');
      await dashboard.bringToFront();
      await dashboard.reload({ waitUntil: 'domcontentloaded' });
      await gesture.click('dashboard', dashboard.getByRole('link', { name: `Run #${red.id}`, exact: true }));
      await dashboard.waitForURL(`**/test-runs/${red.id}`);
      await gesture.click('dashboard', dashboard.getByRole('link', { name: /places an order/ }).first());
      await dashboard.waitForURL(`**/test-run-cases/${state.failing.executionId}`);
      await dashboard
        .getByRole('heading', { level: 1 })
        .or(dashboard.getByText('was not found on the page'))
        .first()
        .waitFor();
      // Most likely says why; the next step's change, from the failing line to the locator that matches now.
      const mostLikely = [
        dashboard.locator('[data-shot="most-likely"]').first(),
        dashboard.getByText('Most likely', { exact: true }).first(),
      ];
      await gesture.look('dashboard', mostLikely, () => say('failure'));
      const change = dashboard.locator('[data-shot="next-step-change"] [data-diff]').first();
      const diff = [
        change.getByText('checkout-page.ts:19').first(),
        change.getByText("'Place order'").first(),
        change.getByText("'Pay now'").first(),
      ];
      await gesture.look('dashboard', diff, () => say('fix'));
    },
    async check({ dashboard, state, instance }) {
      const run = state.redRun;
      expect(run.status === 'failed', `the latest run is red (${run.status})`);
      expect(run.origin === 'ci', `the latest run is a CI run (${run.origin})`);
      expect(run.branch === 'main', `the latest run is on main (${run.branch})`);
      expect(state.failing?.status === 'failed', `places an order failed (${state.failing?.status})`);
      await waitFor(
        () =>
          dashboard
            .getByText(/was not found on the page/)
            .first()
            .isVisible(),
        'the failure page naming the missing button',
      );
      const headline = await dashboard
        .getByText(/was not found on the page/)
        .first()
        .innerText();
      expect(headline.includes('Place order'), `the headline names the button: ${headline}`);
      const healing = await instance.api(`/api/test-run-cases/${state.failing.executionId}/locator-healing`);
      expect(
        healing && 'recommendation' in healing && 'source' in healing && 'failingLocator' in healing,
        `the healing answers its candidate: ${JSON.stringify(healing).slice(0, 200)}`,
      );
      expect(
        healing.failingLocator?.method === 'getByRole' && healing.failingLocator.args?.name === 'Place order',
        `the healing reads the broken locator: ${JSON.stringify(healing.failingLocator)}`,
      );
      const candidate = healing.recommendation?.recommended?.locator ?? null;
      expect(candidate === FIXED, `the healing's candidate is ${FIXED}: ${candidate}`);
      const text = (selector) => async () => {
        const element = dashboard.locator(selector).first();
        return (await element.isVisible()) ? element.innerText() : null;
      };
      const panel = await waitFor(text('[data-shot="alternative-locators"]'), "the failure page's healing panel");
      expect(panel.includes("'Pay now'"), `the healing panel's candidate is ${FIXED}: ${panel.slice(0, 200)}`);
      const mostLikely = await waitFor(text('[data-shot="most-likely"]'), "the failure page's Most likely");
      expect(/Pay now|Place order/.test(mostLikely), `Most likely names the button: ${mostLikely.slice(0, 200)}`);
    },
  }),

  beat({
    id: 'to-the-editor',
    title: 'To the editor',
    part: { title: 'Debug in VS Code', what: 'The CI failure, rerun in the editor.' },
    seconds: 14,
    focus: ['dashboard', 'vscode'],
    lines: {
      en: [
        { text: '“Debug in my editor” hands the test to Piwi’s VS Code extension.', at: 'debug' },
        { text: 'VS Code opens the failing line, and runs the test there, headed.', at: 'running' },
      ],
    },
    async run({ dashboard, vscode, gesture, set, state, say }) {
      await gesture.click('dashboard', dashboard.getByRole('tab', { name: /Source/ }));
      const debug = dashboard.getByRole('button', { name: 'Debug in my editor' }).first();
      await gesture.look('dashboard', debug, () => say('debug'));
      const links = set.editorLinks.length;
      await gesture.click('dashboard', debug);
      state.debugLink = await waitFor(() => set.editorLinks[links], 'the link the dashboard handed to VS Code');
      const prompt = vscode.locator('.notification-toast', { hasText: 'Debug this test here?' });
      await gesture.click('vscode', prompt.getByRole('button', { name: 'Debug' }));
      await say('running');
    },
    async check({ vscode, state }) {
      const link = new URL(state.debugLink);
      expect(link.protocol === 'vscode:' && link.host === 'piwitests.piwi', `a link to Piwi's extension: ${link}`);
      const field = (name) => link.searchParams.get(name);
      expect(field('debug') === '1', 'the link asks to debug');
      expect(field('file') === PAGE_OBJECT && field('line') === String(FAILING_LINE), `the failing line: ${link}`);
      expect(field('spec') === SPEC && field('test') === 'shop › places an order', `the test to run: ${link}`);
      await waitFor(
        () => vscode.locator('.tab.active', { hasText: 'checkout-page.ts' }).isVisible(),
        'the page object open in VS Code',
      );
      await waitFor(() => cursorLine(vscode, FAILING_LINE).isVisible(), `the cursor on line ${FAILING_LINE}`);
    },
  }),

  beat({
    id: 'run-followed',
    title: 'The run, followed',
    seconds: 10,
    focus: ['test-browser', 'runs'],
    lines: {
      en: [{ text: 'The test’s browser opens, and Piwi Picker’s Runs window follows it.', at: 'browser' }],
    },
    async run({ runs, testPage, say }) {
      await testPage();
      await say('browser');
      await runCard(runs).getByText('shop › places an order').waitFor({ timeout: 60_000 });
    },
    async check({ runs, testPage }) {
      const card = runCard(runs);
      const text = await card.innerText();
      expect(text.includes('acme-shop') && text.includes('Visual Studio Code'), `the run names its project and editor`);
      // The editor names the spec by its whole path, anchored at its start.
      expect(
        new RegExp(`npx playwright test "\\^/\\S*/${escaped(SPEC)}:21" --workers=1 --headed`).test(text),
        `the run is the test, headed, one worker: ${text.split('\n').slice(0, 4).join(' | ')}`,
      );
      const page = await testPage();
      // Read between the test's navigations.
      const placed = await waitFor(
        () =>
          page.evaluate(() => ({
            x: window.screenX,
            y: window.screenY,
            width: window.outerWidth,
            height: window.outerHeight,
          })),
        "the test's window's place",
      );
      const tile = TILES.testBrowser;
      expect(
        Math.abs(placed.x - tile.x) <= 8 &&
          Math.abs(placed.y - tile.y) <= 8 &&
          Math.abs(placed.width - tile.width) <= 16,
        `the test's browser at its tile: ${JSON.stringify(placed)}`,
      );
    },
  }),

  beat({
    id: 'paused',
    title: 'Paused',
    seconds: 14,
    focus: ['vscode', 'test-browser', 'runs'],
    lines: {
      en: [
        { text: 'The test stops at the failing line.', at: 'stopped' },
        { text: 'Piwi Picker, Piwi’s browser extension, shows the pause and its controls.', at: 'controls' },
      ],
    },
    async run({ vscode, runs, gesture, say }) {
      await runCard(runs).getByText('Stopped at a breakpoint').waitFor({ timeout: 90_000 });
      const row = vscode.locator('.codelens-decoration', { hasText: 'Stopped at a breakpoint' }).first();
      await gesture.look('vscode', row, () => say('stopped'));
      await gesture.look('runs', runCard(runs), () => say('controls'));
    },
    async check({ vscode, runs, testPage, set }) {
      const row = vscode
        .locator('.codelens-decoration', { hasText: `Stopped at a breakpoint · Click ${BROKEN}` })
        .first();
      await waitFor(() => row.isVisible(), 'the paused line in VS Code');
      // The stop row ends inside the editor it is drawn in: none of its controls lies past the editor's right edge.
      const fits = await row.evaluate((el) => {
        const box = el.closest('.monaco-editor')?.querySelector('.editor-scrollable')?.getBoundingClientRect();
        const ends = [...el.children].map((child) => child.getBoundingClientRect().right);
        return { right: Math.max(el.getBoundingClientRect().left, ...ends), box: box?.right ?? null };
      });
      expect(fits.box !== null && fits.right <= fits.box, `the stop row fits its editor: ${JSON.stringify(fits)}`);
      await waitFor(
        () => vscode.locator('.editor-actions .codicon-debug-continue').first().isVisible(),
        "the run's controls in the editor's title",
      );
      await waitFor(
        () =>
          vscode
            .locator('.statusbar-item', { hasText: `stopped at a breakpoint · checkout-page.ts:${FAILING_LINE}` })
            .first()
            .isVisible(),
        'where the test stands in the status bar',
      );
      const page = await testPage();
      await waitFor(
        () => page.getByText(`Paused at checkout-page.ts:${FAILING_LINE}`).first().isVisible(),
        "Piwi's pause bar in the test's page",
      );
      const card = runCard(runs);
      await waitFor(() => card.getByText(`${PAGE_OBJECT}:${FAILING_LINE}`).isVisible(), 'the stop in the Runs window');
      const image = card.getByRole('img', { name: `The test’s page, stopped before: Click ${BROKEN}` });
      const width = await waitFor(
        () => image.evaluate((img) => img.complete && img.naturalWidth),
        'the image of the stopped page',
      );
      expect(width > 100, `the image of the stopped page is ${width} pixels wide`);
      // The image shows the page as it stands, not tiled, cut or stretched: alike a screenshot of it, taken without the
      // pause bar as the image is. Both are kept beside the logs when they differ.
      const bytes = dataUrlBytes(await image.getAttribute('src'));
      const screenshot = await page.screenshot({ scale: 'css', style: PAUSE_BAR_HIDDEN });
      const shown = decodeImage(bytes);
      const alike = likeness(shown, decodeImage(screenshot));
      if (!alike.same) {
        fs.writeFileSync(path.join(set.logs, 'stop-image.jpg'), bytes);
        fs.writeFileSync(path.join(set.logs, 'stop-page.png'), screenshot);
      }
      expect(alike.same, `the image of the stopped page shows the page: ${JSON.stringify(alike)}`);
      const drawn = await image.evaluate((img) => ({ width: img.clientWidth, height: img.clientHeight }));
      const stretch = Math.abs(drawn.width / drawn.height / (shown.width / shown.height) - 1);
      expect(stretch < 0.02, `the Runs window draws the image at its shape: ${JSON.stringify(drawn)}`);
    },
  }),

  beat({
    id: 'right-locator',
    title: 'The right locator',
    part: { title: 'Fix the test', what: 'Confirm the locator, record a step.' },
    seconds: 18,
    focus: ['runs', 'test-browser', 'vscode'],
    lines: {
      en: [
        'Pick the button on the live page, to write its locator into the test.',
        { text: 'Piwi Picker lists the locators that find it, most stable first.', at: 'choices' },
        { text: 'The one chosen is written at the line that failed.', at: 'written' },
      ],
    },
    async run({ runs, testPage, vscode, gesture, palette, say }) {
      await gesture.click('runs', runCard(runs).getByRole('button', { name: 'Pick', exact: true }));
      const page = await testPage();
      await gesture.click('test-browser', page.getByRole('button', { name: 'Pay now' }));
      await gesture.click('test-browser', page.getByRole('button', { name: 'Skip (Esc)' }));
      await gesture.look('test-browser', page.locator('#__piwi_picker_choices > div').first(), async () => {
        await say('choices');
        await gesture.click('test-browser', page.getByRole('button', { name: new RegExp(escaped(FIXED)) }));
      });
      await vscode.locator('.view-line', { hasText: "name: 'Pay now'" }).waitFor({ timeout: 30_000 });
      await gesture.look('vscode', codeLine(vscode, "name: 'Pay now'"), () => say('written'));
      await palette('File: Save All');
    },
    async check({ repo }) {
      const lines = read(repo.shop, PAGE_OBJECT).split('\n');
      expect(
        lines[FAILING_LINE - 1] === `    await this.page.${FIXED}.click();`,
        `line ${FAILING_LINE} clicks the picked locator: ${lines[FAILING_LINE - 1]}`,
      );
      expect(!lines.join('\n').includes(BROKEN), 'the broken locator is gone');
    },
  }),

  beat({
    id: 'missing-step',
    title: 'The missing step',
    seconds: 18,
    focus: ['vscode', 'test-browser', 'vscode'],
    lines: {
      en: [
        { text: 'The redesign also added a box to tick, which the test misses.', at: 'box' },
        { text: 'Record from the paused test, and tick the box.', at: 'record' },
        { text: 'The tick is written as a new step, above the click.', at: 'recorded' },
        { text: 'The fix is written: stop the paused run, to try it.', at: 'end' },
      ],
    },
    async run({ vscode, runs, testPage, gesture, palette, say }) {
      const page = await testPage();
      // The cursor off the line of a locator, whose matches the paused page outlines, over the box's label.
      await goToLine(vscode, gesture, FAILING_LINE - 4);
      const box = [page.getByLabel('I accept the terms'), page.getByText('I accept the terms').first()];
      await gesture.look('test-browser', box, () => say('box'));
      // The pointer off the button the pick left it on: the recorder outlines what it rests on, over the box's label.
      await page.mouse.move(1, 1);
      await say('record', { hold: false });
      await palette('Piwi: Record at the stop');
      // The recorder records once it has its first step, the page it starts on, which the editor counts.
      await vscode.locator('.statusbar-item', { hasText: 'Piwi: recording · 1 step' }).waitFor({ timeout: 30_000 });
      // The recording brings the cursor back to the stop's line, whose locator the page outlines over the box: off it.
      await goToLine(vscode, gesture, FAILING_LINE - 4);
      await gesture.click('test-browser', page.getByLabel('I accept the terms'));
      await gesture.look('test-browser', page.getByText('I accept the terms').first());
      await vscode.locator('.view-line', { hasText: 'I accept the terms' }).waitFor({ timeout: 30_000 });
      await gesture.look('vscode', codeLine(vscode, 'I accept the terms'), () => say('recorded'));
      // Stop above the block in the editor: the page's own bar is in a closed shadow root, out of a script's reach.
      await gesture.click('vscode', vscode.locator('.codelens-decoration a', { hasText: /^Stop$/ }).first());
      await vscode.locator('.statusbar-item', { hasText: 'Piwi: recording' }).waitFor({ state: 'hidden' });
      await palette('File: Save All');
      await say('end', { hold: false });
      await gesture.click('runs', runCard(runs).getByRole('button', { name: 'End the test' }));
      await runEnded(runs);
    },
    async check({ repo }) {
      const lines = read(repo.shop, PAGE_OBJECT).split('\n');
      expect(
        lines[FAILING_LINE - 1] === `    await this.page.${TERMS}.check();`,
        `the recorded step stands above the click: ${lines[FAILING_LINE - 1]}`,
      );
      expect(
        lines[FAILING_LINE] === `    await this.page.${FIXED}.click();`,
        `the click follows: ${lines[FAILING_LINE]}`,
      );
    },
  }),

  beat({
    id: 'watch-running',
    title: 'In the editor',
    part: { title: 'Watch it run', what: 'Each worker’s page, live.' },
    seconds: 14,
    focus: ['vscode'],
    budget: 240_000,
    lines: {
      en: [
        'Run it again, headless, as CI does.',
        { text: 'The editor marks the line the test is running.', at: 'running' },
        { text: 'Piwi’s Watch view shows its page live, beside the code.', at: 'watch' },
        { text: 'The fixed test passes.', at: 'passed' },
      ],
    },
    async run({ set, dashboard, vscode, runs, gesture, palette, repo, instance, state, say }) {
      state.beforeWatched = (await instance.runs()).map((r) => r.id);
      // A side bar left open gives its room back to the code and the worker's panel.
      if (await vscode.locator('#workbench\\.parts\\.sidebar').isVisible())
        await palette('View: Close Primary Side Bar');
      await slowedDown(repo.shop, async () => {
        await openFile(vscode, gesture, SPEC);
        // The test's line carries the CI failure's note, whose hover opens under a pointer resting there.
        await goToLine(vscode, gesture, testLine(repo, 'places an order'), { keys: true });
        await gesture.press('vscode', 'Control+Shift+Alt+K');
        // The editor marks the line of the call the test is in, once the test reaches the spec's own calls.
        state.runningLines = await runningLineShown(vscode);
        const marked = await markedLine(vscode);
        if (marked) await gesture.look('vscode', codeLine(vscode, marked), () => say('running', { hold: false }));
        else await say('running', { hold: false });
        await palette("Piwi: Watch a worker's test");
        const view = await waitFor(() => workerView(vscode), "the worker's panel beside the editor");
        const image = view.locator(`img#page[alt="${WORKER_IMAGE}"]`);
        const stopped = view.locator('#controls:not([hidden])');
        // What the panel shows of the running test, and when, as often as it can be read for WATCH_MS; its line is
        // read over the running test, never holding it.
        const looks = [];
        await gesture.look('vscode', image, async () => {
          await say('watch', { hold: false });
          const until = Date.now() + WATCH_MS;
          await waitFor(
            async () => {
              const src = await image.getAttribute('src', { timeout: 1000 }).catch(() => null);
              looks.push({ t: Date.now(), src, stopped: await stopped.count() });
              return Date.now() >= until;
            },
            `${WATCH_MS / 1000} s of the running test in the worker's panel`,
            WATCH_MS + 10_000,
          );
        });
        state.watchedRunning = looks;
        await runEnded(runs);
        // The test's line, its mark in the gutter green.
        const line = testLine(repo, 'places an order');
        const gutter = vscode
          .locator('.editor-group-container.active .line-numbers', { hasText: new RegExp(`^\\s*${line}\\s*$`) })
          .first();
        const title = codeLine(vscode, "test('places an order'").getByText("'places an order'").first();
        await gesture.look('vscode', [gutter, title], () => say('passed'));
      });
      await closeWorkerPanel(vscode, gesture);
      // Behind the tiles, the dashboard goes back to the project's runs, where the next beat's push shows.
      await dashboard.goto(`${instance.base}/projects/${set.projectId}`, { waitUntil: 'domcontentloaded' });
    },
    async check({ instance, state }) {
      // The worker, then the call as its call log names it: `Worker 1 · Click getByRole('link', { name: 'Cart' })`.
      expect(
        state.runningLines.some((mark) => /^Worker 1 · [A-Z]\w* /.test(mark)),
        `the running line names the worker and its call: ${JSON.stringify(state.runningLines)}`,
      );
      const problems = watchedProblems(state.watchedRunning);
      expect(!problems.length, `the worker's panel showed the running test: ${problems.join('; ')}`);
      const test = await waitFor(async () => {
        const latest = (await instance.runs()).find((r) => !state.beforeWatched.includes(r.id));
        const found = latest && (await instance.run(latest.id)).testCases.find((c) => c.title === 'places an order');
        return found && FINISHED.has(found.status) ? found : null;
      }, 'the watched run on the instance, its test ended');
      expect(test.status === 'passed', `the watched test passed (${test.status})`);
    },
  }),

  beat({
    id: 'back-on-the-team',
    title: 'On CI, paused',
    seconds: 22,
    focus: ['dashboard'],
    budget: 240_000,
    lines: {
      en: [
        'The fix is pushed, and CI runs the suite on three workers.',
        { text: 'On the run page, “Watch all” shows each worker’s page, live.', at: 'all' },
        { text: 'Open one, and pause it live.', at: 'pause' },
        { text: 'The CI test waits there, its page open to look at, until you resume it.', at: 'paused' },
      ],
    },
    async run({ set, repo, dashboard, instance, gesture, state, say }) {
      gesture.note('the fix is committed and pushed');
      state.fixCommit = push(repo.shop, 'Fix the checkout test for the redesign');
      const before = (await instance.runs()).map((r) => r.id);
      // A CI run slowed enough to watch, as a long suite's run is, each of its tests on a worker of its own.
      state.ci = set.ci(state.fixCommit, 'ci-fix', { SLOW_MO: CI_SLOW_MO }, [`--workers=${CI_WORKERS}`]);
      const live = await waitFor(
        async () => (await instance.runs()).find((r) => !before.includes(r.id)),
        'the CI run of the fix on the instance',
        120_000,
      );
      state.liveRun = live.id;
      await dashboard.bringToFront();
      await dashboard.goto(`${instance.base}/projects/${set.projectId}`, { waitUntil: 'domcontentloaded' });
      await gesture.click('dashboard', dashboard.getByRole('link', { name: `Run #${live.id}`, exact: true }));
      await dashboard.waitForURL(`**/test-runs/${live.id}`);
      await recordWatch(dashboard);
      // The run page offers Watch all once a worker of the run is in its live view.
      await gesture.click('dashboard', dashboard.getByTestId('watch-all-toggle'), { timeout: 120_000 });
      await say('all', { hold: false });
      await waitFor(
        async () => tileProblems(await readWatchLog(dashboard)).length === 0,
        `the page of ${CI_WORKERS} workers in Watch all`,
        60_000,
      );
      // The checkout's worker, in full, paused at its next call: the project lets its controllers pause a CI test.
      const tile = dashboard.getByRole('button', { name: /^Show worker \d+ in full: places an order/ });
      await gesture.click('dashboard', tile);
      const panel = dashboard.getByTestId('lane-panel');
      await panel.getByTestId('live-frame').waitFor({ timeout: 60_000 });
      const pause = panel.getByTestId('live-control-pause');
      await gesture.look('dashboard', pause, () => say('pause', { hold: false }));
      await gesture.click('dashboard', pause, { timeout: 30_000 });
      const pausedBy = panel.getByTestId('live-paused-by');
      await pausedBy.waitFor({ timeout: 60_000 });
      state.pausedSaid = (await pausedBy.innerText()).trim();
      // The test's row in the run's list: the page keeps other copies of it hidden.
      const row = dashboard.getByTestId('live-paused').filter({ visible: true }).first();
      await row.waitFor({ timeout: 30_000 });
      state.pausedRow = { reason: await row.getAttribute('data-reason'), text: (await row.innerText()).trim() };
      state.pausedTest = (await instance.run(live.id)).testCases?.find((c) => c.title === 'places an order')?.status;
      // The lane's Paused line, which the camera frames with the lane around it.
      await gesture.look('dashboard', pausedBy, () => say('paused'));
    },
    async check({ dashboard, state }) {
      const problems = tileProblems(await readWatchLog(dashboard));
      expect(!problems.length, `Watch all showed the workers: ${problems.join('; ')}`);
      expect(state.pausedSaid.startsWith('Paused'), `the lane panel says the CI test is paused: ${state.pausedSaid}`);
      expect(
        state.pausedRow.reason === 'pause' && state.pausedRow.text.startsWith('Paused'),
        `the test's row says it is paused: ${JSON.stringify(state.pausedRow)}`,
      );
      expect(state.pausedTest !== 'passed', `the paused test had not ended (${state.pausedTest})`);
    },
  }),

  beat({
    id: 'resumed',
    title: 'Resumed',
    seconds: 8,
    focus: ['dashboard'],
    budget: 180_000,
    lines: {
      en: ['Resume: the paused test goes on, and the run ends.', { text: 'The fix’s CI run is green.', at: 'green' }],
    },
    async run({ dashboard, gesture, state, say }) {
      await gesture.click('dashboard', dashboard.getByTestId('lane-panel').getByTestId('live-control-resume'));
      state.ciExit = await state.ci;
      // The view stays open through the run's end, and says how the run ended.
      await waitFor(
        async () => (await readWatchLog(dashboard)).statuses.some((said) => RUN_VERDICT.test(said.text)),
        'the live view to say how the run ended',
        60_000,
      ).catch(() => null);
      state.watchLog = await readWatchLog(dashboard);
      await gesture.press('dashboard', 'Escape');
      const passed = dashboard.locator('[data-shot="run-header"]').getByText('Passed', { exact: true });
      await gesture.look('dashboard', passed, () => say('green'));
    },
    async check({ dashboard, instance, state }) {
      expect(state.ciExit === 0, `the fix's CI run passed (exit ${state.ciExit})`);
      const problems = [...tileProblems(state.watchLog), ...laneLogProblems(state.watchLog)];
      expect(!problems.length, `the watch followed the run until it was green: ${problems.join('; ')}`);
      const run = await waitFor(async () => {
        const r = await instance.run(state.liveRun);
        return r.status === 'running' ? null : r;
      }, 'the CI run to finish on the instance');
      expect(run.status === 'passed', `the CI run is green (${run.status})`);
      expect(run.origin === 'ci' && run.branch === 'main', `a CI run on main (${run.origin}, ${run.branch})`);
      expect(run.commit === state.fixCommit, `the run of the pushed fix (${run.commit})`);
      await waitFor(
        () => dashboard.locator('[data-shot="run-header"]').getByText('Passed', { exact: true }).isVisible(),
        "the run page's status green",
      );
    },
  }),

  beat({
    id: 'history',
    title: 'A week of runs',
    part: { title: 'Every run, kept', what: 'History, causes, flaky tests and analytics.' },
    seconds: 16,
    focus: ['dashboard'],
    lines: {
      en: [
        { text: 'Every run is kept. Here, a busier project: a week of runs on main.', at: 'trend' },
        { text: 'Its failures are grouped by cause, and its flaky tests found.', at: 'failures' },
        { text: 'Each flaky test comes with the likely cause of its flakes.', at: 'flaky' },
      ],
    },
    async run({ dashboard, gesture, state, say }) {
      // The sidebar's entry, its name the project's and its last run's state.
      const project = dashboard.getByRole('link', { name: new RegExp(`^${escaped(HISTORY_PROJECT)}`) }).first();
      await gesture.click('dashboard', project);
      const trend = dashboard.locator('[data-shot="run-trend"]').first();
      await gesture.look('dashboard', trend, () => say('trend'));
      // What the Runs tab shows, before the flaky tests take its place: the trend, and the runs it counts.
      const runsTab = await dashboard
        .getByText(/^Runs \(\d+\)$/)
        .first()
        .innerText();
      state.history = { trend: await trend.isVisible(), runs: Number(runsTab.match(/\d+/)[0]) };
      const header = dashboard.locator('[data-shot="project-header"]').first();
      const figures = [
        header.getByText('Failures', { exact: true }).first(),
        header.getByText(/open clusters?$/).first(),
        header.getByText(/quarantined$/).first(),
      ];
      await gesture.look('dashboard', figures, () => say('failures'));
      await gesture.click('dashboard', header.getByText(/^\d+ flaky tests?$/).first());
      const row = dashboard.locator('[data-tour="flaky-test-row"]').first();
      const cause = [row.getByRole('link').first(), row.locator('[data-tour-part="top-suspect"]').first()];
      await gesture.look('dashboard', cause, () => say('flaky'));
      state.flakyRows = await dashboard.locator('[data-tour="flaky-test-row"]').count();
    },
    async check({ dashboard, state }) {
      expect(state.flakyRows > 0, `the project lists its flaky tests (${state.flakyRows})`);
      expect(
        state.history.trend && state.history.runs >= 7,
        `the run trend shows a week of runs: ${JSON.stringify(state.history)}`,
      );
      const suspect = await dashboard
        .locator('[data-tour="flaky-test-row"] [data-tour-part="top-suspect"]')
        .first()
        .innerText();
      expect(/Top suspect/.test(suspect), `a flaky test names its likely cause: ${suspect}`);
    },
  }),

  beat({
    id: 'analytics',
    title: 'Analytics',
    seconds: 16,
    focus: ['dashboard'],
    lines: {
      en: [
        { text: 'Analytics across projects: flaky tests, wasted CI minutes, time to fix.', at: 'headline' },
        { text: 'Each project’s health and trend, against the targets you set.', at: 'portfolio' },
        { text: 'Quality reports, on demand or scheduled to Slack, Teams or email.', at: 'reports' },
      ],
    },
    async run({ dashboard, gesture, state, say }) {
      await gesture.click('dashboard', dashboard.getByRole('link', { name: /^Analytics/ }).first());
      const headline = dashboard.locator('[data-shot="analytics-headline"]').first();
      const portfolio = dashboard.locator('[data-tour="analytics-portfolio"]').first();
      // The page fills its numbers and its projects after it shows: the look waits for them, not for a spinner.
      await waitFor(
        async () => /\d/.test(await headline.innerText()) && (await portfolio.getByText(HISTORY_PROJECT).count()) > 0,
        'the analytics numbers and projects',
      );
      const figures = [
        headline.getByText(/^flaky tests$/i).first(),
        headline.getByText(/^median time to fix$/i).first(),
      ];
      await gesture.look('dashboard', figures, () => say('headline'));
      await gesture.look('dashboard', portfolio, () => say('portfolio'));
      const reports = [
        dashboard.getByRole('button', { name: /^Quality report/ }).first(),
        dashboard.getByRole('button', { name: /^Schedule/ }).first(),
      ];
      await gesture.look('dashboard', reports, () => say('reports'));
      state.analytics = {
        headline: (await headline.innerText()).replace(/\s+/g, ' '),
        portfolio: (await portfolio.innerText()).replace(/\s+/g, ' '),
      };
    },
    async check({ state }) {
      const { headline, portfolio } = state.analytics;
      expect(
        /flaky tests/i.test(headline) && /median time to fix/i.test(headline),
        `the headline numbers: ${headline.slice(0, 200)}`,
      );
      expect(portfolio.includes(HISTORY_PROJECT), `the portfolio lists every project: ${portfolio.slice(0, 200)}`);
    },
  }),

  beat({
    id: 'new-test',
    title: 'A new test',
    part: { title: 'Hand it to an agent', what: 'A coding agent finishes a new test.' },
    seconds: 10,
    focus: ['vscode', 'test-browser', 'runs'],
    budget: 180_000,
    lines: {
      en: [
        'You start a new test: after the order, it should open the orders.',
        { text: 'Debug it to its last line, where the missing steps go.', at: 'debug' },
      ],
    },
    async run({ editor, vscode, runs, gesture, palette, repo, state, say }) {
      await editor.copy(NEW_TEST);
      // The new test goes at the end of the spec's describe, before its closing line, the file's last.
      await openFile(vscode, gesture, SPEC);
      await gesture.press('vscode', 'Control+End');
      await goToLine(vscode, gesture, read(repo.shop, SPEC).trimEnd().split('\n').length);
      await gesture.press('vscode', 'Home');
      await gesture.press('vscode', 'Control+V');
      await palette('File: Save All');
      state.newTestLine =
        read(repo.shop, SPEC)
          .split('\n')
          .findIndex((line) => line.includes(NEW_TEST_LAST)) + 1;
      await say('debug', { hold: false });
      await goToLine(vscode, gesture, state.newTestLine);
      await gesture.press('vscode', 'F9');
      await palette(DEBUG_AT_CURSOR);
      await runCard(runs).getByText(`${SPEC}:${state.newTestLine}`).waitFor({ timeout: 120_000 });
      // The editor reveals the stopped line, taking the focus, before anything else is typed there.
      await vscode
        .locator('.codelens-decoration', { hasText: 'Stopped at a breakpoint · Expect' })
        .first()
        .waitFor({ timeout: 30_000 });
    },
    async check({ repo, runs, state }) {
      const lines = read(repo.shop, SPEC).split('\n');
      expect(
        lines[state.newTestLine - 1]?.trim() === NEW_TEST_LAST,
        `the new test's last line stands at ${state.newTestLine}: ${lines[state.newTestLine - 1]}`,
      );
      const card = runCard(runs);
      expect(
        (await card.getByText('Stopped at a breakpoint').count()) > 0 &&
          (await card.getByText(`${SPEC}:${state.newTestLine}`).count()) > 0,
        `the Runs window shows the new test stopped at ${SPEC}:${state.newTestLine}`,
      );
    },
  }),

  beat({
    id: 'agent',
    title: 'The agent finishes it',
    seconds: 20,
    focus: ['vscode', 'agent'],
    budget: 180_000,
    lines: {
      en: [
        'A coding agent can drive these runs too, through Piwi’s MCP server.',
        { text: 'Copy Piwi’s MCP setup into your agent, and ask it to finish the test.', at: 'ask' },
        { text: 'Through Piwi’s tools, it reads the stopped page.', at: 'works' },
        { text: 'It clicks Orders, and writes the click and the check into the test.', at: 'writes' },
        { text: 'Then it resumes the run, and the new test passes.', at: 'done' },
      ],
    },
    async run({ editor, vscode, runs, gesture, palette, state, say }) {
      // The command asks which agent's format: the first, VS Code's, as Claude Code reads it too. A few of its words
      // find it in the palette.
      await gesture.press('vscode', 'F1');
      const input = vscode.locator('.quick-input-widget input');
      await gesture.type('vscode', input, '>copy runs mcp');
      const row = vscode.locator('.quick-input-list .monaco-list-row').filter({
        has: vscode.locator('.label-name', { hasText: new RegExp(`^${escaped(COPY_RUNS_MCP)}`) }),
      });
      await gesture.click('vscode', row.first());
      await vscode.locator('.quick-input-widget .quick-input-title', { hasText: 'copy the runs' }).waitFor();
      const copied = (await editor.clipboard()) ?? '';
      await gesture.click('vscode', vscode.locator('.quick-input-list .monaco-list-row').first());
      const configuration = await waitFor(async () => {
        const now = await editor.clipboard();
        return now !== copied && now.includes('piwi-runs') ? now : null;
      }, "the runs' MCP configuration on the clipboard");

      // The conversation the cut's agent panel shows: the person's prompt, the agent's replies, and each tool call
      // it makes with what came back.
      const stoppedAt = `${SPEC.split('/').pop()}:${state.newTestLine}`;
      const tell = (agent) => gesture.tell('the agent', { agent });
      const agent = new Agent(runsServer(configuration));
      let calls = 0;
      const call = async (name, args, detail, outcome) => {
        const id = ++calls;
        await tell({ tool: name, detail, id });
        const answer = await agent.tool(name, args);
        await tell({ done: id, ...(await outcome(answer)) });
        return answer;
      };
      const summary = ({ page }) => {
        const { heading, elements } = pageSummary(page);
        return { result: heading ? `“${heading}”, ${elements} elements` : `${elements} elements` };
      };
      // The code a call wrote: given back in its answer, or, as the editor writes it itself, its line in the editor.
      const written =
        (seek) =>
        async ({ page }) => {
          const given = codeOf(page);
          if (given.length) return { result: 'written in the test', code: given };
          const line = vscode.locator('.editor-group-container.active .view-line', { hasText: seek }).first();
          await line.waitFor({ timeout: 30_000 });
          return { result: 'written in the test', code: [(await line.innerText()).replace(/\u00a0/g, ' ').trim()] };
        };

      await say('ask');
      await tell({
        user: `Finish the test stopped at ${stoppedAt}: after the order, open the orders and check that the orders page shows.`,
      });
      await agent.connect();
      // The chat, close enough to read, while the agent works; then the lines it wrote, in the editor.
      const { run, stop } = await gesture.look('agent', null, async () => {
        await tell({ reply: 'I’ll find the run that stopped there first.' });
        const { piwi: list } = await call('run_list', {}, 'the runs', () => ({
          result: `one stopped at ${stoppedAt}`,
        }));
        const stopped = list.runs
          .flatMap((r) => r.workers.map((w) => ({ run: r.run, worker: w })))
          .find((w) => w.worker.stop);
        const found = { run: stopped.run, stop: stopped.worker.stop.stop ?? stopped.worker.stop };
        await say('works', { hold: false });
        await tell({ reply: 'I’ll read the page it stopped on, and open the orders from there.' });
        const { page: before } = await call('page_snapshot', { run: found.run }, 'the stopped page', summary);
        const orders = refOf(before, 'link', 'Orders');
        await call('page_act', { ...found, target: orders, action: 'click' }, 'click “Orders”', () => ({
          result: 'clicked',
        }));
        const { page: after } = await call('page_snapshot', { run: found.run }, 'the page now', summary);
        const heading = refOf(after, 'heading', 'Your orders');
        await tell({ reply: 'That’s the orders page. I’ll write the click and a check into the test.' });
        await call('code_write', { ...found, kind: 'steps' }, 'the steps taken', written("name: 'Orders' }).click()"));
        await call(
          'code_write',
          { ...found, kind: 'assertion', target: heading, assertion: 'visible' },
          'a check on “Your orders”',
          written("{ name: 'Your orders'"),
        );
        return found;
      });
      await vscode.locator('.view-line', { hasText: 'Your orders' }).waitFor({ timeout: 30_000 });
      await gesture.look('vscode', codeLine(vscode, "name: 'Orders' }).click()"), () => say('writes'));
      await gesture.look('agent', null, async () => {
        await call('run_control', { run, stop, action: 'resume' }, 'resume the run', () => ({ result: 'resumed' }));
        await runEnded(runs);
        await tell({ reply: 'Done: the test opens the orders and checks that their page shows. Its run passed.' });
        await say('done');
      });
      // The person keeps what the agent wrote once it is done.
      await palette('File: Save All');
    },
    async check({ repo, instance }) {
      const lines = read(repo.shop, SPEC).split('\n');
      const last = lines.findIndex((line) => line.includes(NEW_TEST_LAST));
      const written = lines.slice(last - 2, last).map((line) => line.trim());
      expect(
        written[0] === "await page.getByRole('link', { name: 'Orders' }).click();",
        `the agent's click stands above the test's last line: ${written[0]}`,
      );
      expect(
        written[1] === "await expect(page.getByRole('heading', { name: 'Your orders', level: 1 })).toBeVisible();",
        `the agent's check follows: ${written[1]}`,
      );
      const [latest] = await instance.runs();
      const run = await instance.run(latest.id);
      const test = run.testCases.find((c) => c.title === NEW_TEST_TITLE);
      expect(test?.status === 'passed', `the finished test passed (${test?.status})`);
    },
  }),

  beat({
    id: 'end',
    title: 'Get Piwi',
    seconds: 12,
    focus: ['card'],
    lines: {
      en: [
        'Run the dashboard, add the reporter: that is all it needs.',
        'Plus analytics, quality reports, alerts, AI diagnosis and an MCP server.',
        'The editors and Piwi Picker are optional. piwitests.dev',
      ],
    },
  }),
];
