/**
 * check-demo-runtime.mjs
 *
 * Runs the *built* demo SPA the way GitHub Pages serves it — from a sub-path,
 * with its service worker installed — and exercises the flows that only exist
 * once it is running.
 *
 * `app:generate:demo` proves the demo compiles and `check-demo-routes.mjs`
 * proves every server route has a demo handler, but neither loads the page.
 * A demo whose links escape the service worker's scope, whose worker fails to
 * install, or whose handlers throw passes both and is still completely broken.
 *
 * Run from the `application/` directory, after `npm run app:generate:demo`:
 *   node scripts/check-demo-runtime.mjs
 *
 * Flags, to check guide anchors while adding them:
 *   --url <base>         drive a running server (`--url http://localhost:7494`)
 *                        instead of serving the built demo. Only the anchor
 *                        checks run, and an anchor whose sample acts as a
 *                        persona or that needs the demo build is skipped, as
 *                        authentication is off on a dev server.
 *   --anchors <id,id,…>  check only these anchors.
 *   --area <name>        check only the anchors of this area file of
 *                        `shared/guide-anchors/` (`layout`, `runs`, …); with
 *                        --anchors, the anchors either names.
 *   --anchors-only       skip the guided tours, the authored guides and the
 *                        other checks.
 *   --desktop            check the anchors whose sample is in the desktop app
 *                        (`sample.surface: 'desktop'`), which every other run
 *                        skips, in the screenshot harness's desktop mode: a
 *                        dev server started with NUXT_PUBLIC_DESKTOP=true on a
 *                        throwaway copy of the demo seed, booted on port 3050
 *                        for the run, and its mocked Tauri bridge with a
 *                        linked folder. With --url, the server it names (one
 *                        started with NUXT_PUBLIC_DESKTOP=true and the demo's
 *                        seeded ids).
 *
 * Exits non-zero on the first failed check.
 */

import { readFile } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { GUIDE_ANCHOR_BY_ID, GUIDE_ANCHORS, GUIDE_AREAS } from '../shared/guide-anchors/index.mjs';
import { DEMO_ASSISTANT_QUESTIONS } from '../shared/demo/assistant-questions.mjs';
import { waitForHydration } from './lib/page-waits.mjs';
import { READY_INSPECTION, bridgeScript } from './lib/desktop-bridge.mjs';
import { serveBuiltDemo } from './lib/built-demo.mjs';
import { DEMO_EXECUTIONS, DEMO_RUNS, DEMO_TESTS } from '../shared/demo/demo-refs.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..', '.output', 'public');
const PORT = Number(process.env.DEMO_CHECK_PORT || 4173);

const { values: flags } = parseArgs({
  options: {
    url: { type: 'string' },
    anchors: { type: 'string' },
    area: { type: 'string' },
    'anchors-only': { type: 'boolean', default: false },
    desktop: { type: 'boolean', default: false },
  },
});

/** Where `--desktop` boots its server without `--url`: off the ports where a dev server or the desktop app may run. */
const DESKTOP_PORT = 3050;
/** The running server to drive: `--url`, else the one `--desktop` boots; null to serve the built demo. */
const SERVER = flags.url ? new URL(flags.url) : flags.desktop ? new URL(`http://localhost:${DESKTOP_PORT}`) : null;
/** Where the anchors this run checks have their sample (`sample.surface`). */
const SURFACE = flags.desktop ? 'desktop' : 'demo';
const ANCHORS_ONLY = flags['anchors-only'] || SERVER !== null;

// The demo is deployed under /demo/, and that base path is exactly what the
// service worker scopes itself to — serving it at the root would hide the class
// of bug this check exists to catch.
const BASE = SERVER ? SERVER.pathname.replace(/\/?$/, '/') : '/demo/';
const ORIGIN = SERVER ? SERVER.origin : `http://localhost:${PORT}`;

const failures = [];
function check(ok, label, detail = '') {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(label);
  return ok;
}

function serve() {
  return serveBuiltDemo({ root: ROOT, base: BASE, port: PORT });
}

/** Wait until the service worker controls the page, reloading once if needed. */
async function waitForServiceWorker(page) {
  for (let attempt = 0; attempt < 2; attempt++) {
    for (let i = 0; i < 30; i++) {
      if (await page.evaluate(() => Boolean(navigator.serviceWorker?.controller))) return true;
      await page.waitForTimeout(1000);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  return false;
}

// ── The guided tour ────────────────────────────────────────────────────────
// The demo build switches the tour on. Everything below reads the tour as it
// renders (the popover's data attributes), never the registry it is built from.

/** A tour's popover once its stop is fully shown: cutout on the target, popover in place. */
const TOUR_SETTLED = '.driver-popover.piwi-guide[data-guide-settled]';
/** The prompt opens 1.5 s after the demo is ready; this long after the page shows its data, it would be open. */
const PROMPT_DELAY_MS = 3000;
const WIDE = { width: 1280, height: 860 };
const PHONE = { width: 390, height: 844 };

/**
 * What a settled popover shows beside its copy: the line saying where its stop
 * is, its numbered points with those whose part does not show, and the
 * numbers on the page. Runs in the page.
 */
function readGuideMarks(node) {
  return {
    path: node.querySelector('.piwi-guide-path')?.textContent?.trim() ?? '',
    points: node.querySelectorAll('.piwi-guide-points > li').length,
    missing: [...node.querySelectorAll('.piwi-guide-points > li[data-missing]')].map((item) => item.dataset.guidePart),
    badges: document.querySelectorAll('.piwi-guide-badge').length,
  };
}

/** What is wrong with a stop's marks: no line saying where it is, a point whose part does not show, a number missing. */
function markProblems(marks) {
  const problems = [];
  if (!marks.path) problems.push('no line saying where the stop is');
  if (marks.missing.length > 0) problems.push(`points whose part does not show: ${marks.missing.join(', ')}`);
  else if (marks.badges !== marks.points)
    problems.push(`${marks.badges} numbers on the page for ${marks.points} points`);
  return problems;
}

/** What this browser stored about the prompt (`snoozed`, `dismissed`, `started`), or null. */
function storedTourDecision(page) {
  return page.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem('piwi-demo-tour') ?? '{}').decision ?? null;
    } catch {
      return null;
    }
  });
}

/** Waits for the home page's data, then as long as the prompt takes to open by itself; true when it opened. */
async function promptOpensBySelf(page) {
  await page.locator('[data-cluster-row]').first().waitFor({ timeout: 60000 });
  await page.waitForTimeout(PROMPT_DELAY_MS);
  return page.getByTestId('tour-prompt').isVisible();
}

/** Opens the prompt from the banner, picks `language` when given, and starts the `profile` tour. */
async function startTour(page, profile, language) {
  await page.getByTestId('tour-launch').click();
  await page.getByTestId('tour-prompt').waitFor({ timeout: 10000 });
  if (language) {
    await page.getByTestId('tour-language').click();
    await page.getByRole('option', { name: language }).click();
  }
  await page.getByTestId(`tour-profile-${profile}`).click();
}

/**
 * Starts the developer tour as Sam, the viewer of one project: the prompt says the demo switches to the
 * administrator, the pick reloads the demo as them, and the tour starts with a toast saying so.
 */
async function checkTourAsRestrictedPersona(page) {
  await page.evaluate(() => localStorage.setItem('piwi-demo-user-id', '3'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.locator('[data-cluster-row]').first().waitFor({ timeout: 60000 });
  await page.getByTestId('tour-launch').click();
  await page.getByTestId('tour-prompt').waitFor({ timeout: 10000 });
  check(
    await page.getByTestId('tour-switch-note').isVisible(),
    'as a restricted persona, the tour prompt says a tour switches to the administrator',
  );
  await page.getByTestId('tour-profile-developer').click();
  const switched = await page
    .getByText('Now acting as Avery (Admin)', { exact: true })
    .waitFor({ timeout: 60000 })
    .then(
      () => true,
      () => false,
    );
  check(switched, 'a tour picked as a restricted persona reloads the demo as the administrator and says so');
  const actingAs = await page.evaluate(() => localStorage.getItem('piwi-demo-user-id'));
  check(actingAs === '1', 'the tour runs as the administrator', `acting as ${actingAs}`);
}

/**
 * Walks the tour that is starting with Next until Done. Each stop must show
 * its anchor highlighted and in view (a stop shown centered fails: every stop
 * has an anchor), a title, progress one further, the popover in `lang`, and
 * with `inViewport`, the popover entirely on screen. Then Done must end it.
 */
async function walkTour(page, profile, { lang = 'en', inViewport = false } = {}) {
  let shown = 0;
  let total = 0;
  let last = null;
  // A tour has at most 7 stops; the bound only stops a broken one from looping.
  for (let step = 0; step < 10; step++) {
    const popover = page.locator(last ? `${TOUR_SETTLED}:not([data-guide-stop="${last}"])` : TOUR_SETTLED);
    await popover.waitFor({ timeout: 60000 });
    const stop = await popover.evaluate((node) => {
      const anchor = node.dataset.guideAnchor ?? '';
      const element = anchor ? document.querySelector(`.driver-active-element[data-tour="${anchor}"]`) : null;
      const box = element?.getBoundingClientRect();
      const own = node.getBoundingClientRect();
      return {
        id: node.dataset.guideStop ?? '',
        profile: node.dataset.tourProfile ?? '',
        anchor,
        lang: node.lang,
        title: node.querySelector('.driver-popover-title')?.textContent?.trim() ?? '',
        progress: node.querySelector('.driver-popover-progress-text')?.textContent?.trim() ?? '',
        highlighted: Boolean(
          box && box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight && box.left < innerWidth,
        ),
        onScreen: own.left >= 0 && own.top >= 0 && own.right <= innerWidth && own.bottom <= innerHeight,
        last: Boolean(node.querySelector('.driver-popover-done-btn')),
      };
    });
    const [current, of] = (stop.progress.match(/\d+/g) ?? []).map(Number);
    total ||= of;
    const problems = markProblems(await popover.evaluate(readGuideMarks));
    if (stop.profile !== profile) problems.push(`the ${stop.profile} tour's popover`);
    if (!stop.anchor) problems.push('shown centered, with no anchor');
    else if (!stop.highlighted) problems.push(`"${stop.anchor}" is not highlighted in view`);
    if (!stop.title) problems.push('no title');
    if (current !== shown + 1 || of !== total) problems.push(`progress "${stop.progress}"`);
    if (stop.lang !== lang) problems.push(`lang "${stop.lang}"`);
    if (inViewport && !stop.onScreen) problems.push('the popover leaves the viewport');
    check(
      problems.length === 0,
      `${profile} tour ${stop.progress}: ${stop.id} → ${stop.anchor || '(centered)'}`,
      problems.join('; '),
    );
    shown = current;
    last = stop.id;
    if (stop.last || shown >= total) break;
    await popover.locator('.driver-popover-next-btn').click();
  }
  await page.locator('.driver-popover-done-btn').click();
  await page
    .locator('.driver-popover')
    .waitFor({ state: 'detached', timeout: 10000 })
    .catch(() => {});
  const ended = await page.evaluate(
    () => !document.querySelector('.driver-popover') && !document.body.classList.contains('driver-active'),
  );
  check(
    ended && shown === total,
    `the ${profile} tour ends on Done after its ${total} stops`,
    shown !== total ? `${shown} shown` : ended ? '' : 'the popover is still up',
  );
}

/**
 * The prompt on a first visit, Later and × each keeping it away on a reload,
 * the banner's Guided tour button reopening it, then every role's tour from
 * that button: one in French, one at phone width. `watch` attaches the
 * checks every page of the demo gets (escaped API calls, page errors).
 */
async function checkGuidedTour(browser, watch) {
  const context = await browser.newContext({ viewport: WIDE, locale: 'en-US' });
  const page = await context.newPage();
  watch(page);
  try {
    await page.goto(`${ORIGIN}${BASE}`, { waitUntil: 'domcontentloaded' });
    const prompt = page.getByTestId('tour-prompt');
    await prompt.waitFor({ timeout: 60000 }).catch(() => {});
    const roles = await prompt.locator('[data-testid^="tour-profile-"]').count();
    check(roles === 4, 'a first visit gets the guided tour prompt, listing 4 roles', `${roles} roles`);

    await page.getByTestId('tour-later').click();
    await prompt.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    check((await storedTourDecision(page)) === 'snoozed', 'Later closes the prompt and asks again later');
    await page.reload({ waitUntil: 'domcontentloaded' });
    check(!(await promptOpensBySelf(page)), 'after Later, a reload does not open the prompt');

    await page.getByTestId('tour-launch').click();
    check(
      await prompt.waitFor({ timeout: 10000 }).then(
        () => true,
        () => false,
      ),
      'the banner’s Guided tour button reopens the prompt',
    );
    await page.getByTestId('tour-dismiss').click();
    await prompt.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    check((await storedTourDecision(page)) === 'dismissed', '× closes the prompt for good');
    await page.reload({ waitUntil: 'domcontentloaded' });
    check(!(await promptOpensBySelf(page)), 'after ×, a reload does not open the prompt');

    await checkTourAsRestrictedPersona(page);
    await walkTour(page, 'developer');

    await page.setViewportSize(PHONE);
    await startTour(page, 'qa');
    await walkTour(page, 'qa', { inViewport: true });
    await page.setViewportSize(WIDE);

    await startTour(page, 'product');
    await walkTour(page, 'product');

    await startTour(page, 'platform', 'Français');
    await walkTour(page, 'platform', { lang: 'fr' });
  } catch (error) {
    check(false, 'the guided tour checks completed', String(error).split('\n')[0].slice(0, 160));
  } finally {
    await context.close();
  }
}

// ── The authored guides ────────────────────────────────────────────────────
// Every authored guide (`app/utils/guides/guides.ts`), started from the command
// palette as a user starts one, on the stops it finds in the seed. Like the
// tours above, everything reads the guide as it renders, but for the list of
// guides, which the assistant panel shows and the source must match.

/** The authored guides' ids, from their source: each guide's `id` sits four spaces in. */
function authoredGuideIds() {
  const source = readFileSync(join(__dirname, '..', 'app', 'utils', 'guides', 'guides.ts'), 'utf8');
  return [...source.matchAll(/^ {4}id: '([a-z0-9-]+)',$/gm)].map((match) => match[1]);
}

/** How long a stop's anchor has to come into view once its popover settled: content may still load above it. */
const IN_VIEW_WAIT_MS = 5000;

/** The authored guides the assistant panel lists, as `{ id, title }`, in its order. */
async function listedGuides(page) {
  const launcher = page.getByRole('button', { name: 'Ask Piwi' });
  if (!(await launcher.isVisible())) await page.getByRole('button', { name: 'Open sidebar' }).first().click();
  await launcher.click();
  const panel = page
    .getByRole('dialog', { name: 'Ask Piwi' })
    .or(page.getByRole('complementary', { name: 'Ask Piwi' }));
  await panel.locator('[data-guide-list]').waitFor({ timeout: 30000 });
  const guides = await panel.locator('[data-guide-id]').evaluateAll((buttons) =>
    buttons.map((button) => ({
      id: button.dataset.guideId,
      title: button.querySelector('span span')?.textContent?.trim() ?? '',
    })),
  );
  await panel.getByRole('button', { name: 'Close' }).click();
  await panel.waitFor({ state: 'hidden', timeout: 10000 });
  return guides;
}

/** Opens the command palette with its shortcut, types `title` and picks the guide it finds first. */
async function startGuideFromPalette(page, title) {
  await page.keyboard.press('Control+KeyK');
  const input = page.getByPlaceholder('Type a command or search…');
  await input.waitFor({ timeout: 10000 });
  await input.fill(title);
  const guides = page.getByRole('group', { name: 'Guides' });
  await guides.getByRole('option').first().filter({ hasText: title }).waitFor({ timeout: 10000 });
  // The palette filters as you type; let the list settle before picking from it.
  await page.waitForTimeout(300);
  await guides.getByRole('option').first().click();
}

/**
 * Walks the authored guide `id` that is starting with Next until Done. Each
 * stop must show its anchor highlighted and in view (a stop shown centered
 * fails: every resolver finds its entity in the seed), a title, progress one
 * further, and with `inViewport`, the popover entirely on screen. Then Done
 * must end it.
 */
async function walkAuthoredGuide(page, id, { inViewport = false } = {}) {
  let shown = 0;
  let total = 0;
  let last = null;
  // A guide has at most 7 stops; the bound only stops a broken one from looping.
  for (let step = 0; step < 10; step++) {
    const selector = last ? `${TOUR_SETTLED}:not([data-guide-stop="${last}"])` : TOUR_SETTLED;
    const popover = page.locator(selector);
    await popover.waitFor({ timeout: 60000 });
    await page
      .waitForFunction(
        (sel) => {
          const anchor = document.querySelector(sel)?.dataset.guideAnchor;
          const box =
            anchor && document.querySelector(`.driver-active-element[data-tour="${anchor}"]`)?.getBoundingClientRect();
          return !anchor || (box && box.bottom > 0 && box.top < innerHeight);
        },
        selector,
        { timeout: IN_VIEW_WAIT_MS },
      )
      .catch(() => {});
    const stop = await popover.evaluate((node) => {
      const anchor = node.dataset.guideAnchor ?? '';
      const element = anchor ? document.querySelector(`.driver-active-element[data-tour="${anchor}"]`) : null;
      const box = element?.getBoundingClientRect();
      const own = node.getBoundingClientRect();
      return {
        id: node.dataset.guideStop ?? '',
        guide: node.dataset.guide ?? '',
        anchor,
        note: node.querySelector('.piwi-guide-note')?.textContent?.trim() ?? '',
        title: node.querySelector('.driver-popover-title')?.textContent?.trim() ?? '',
        progress: node.querySelector('.driver-popover-progress-text')?.textContent?.trim() ?? '',
        highlighted: Boolean(
          box && box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight && box.left < innerWidth,
        ),
        onScreen: own.left >= 0 && own.top >= 0 && own.right <= innerWidth && own.bottom <= innerHeight,
        last: Boolean(node.querySelector('.driver-popover-done-btn')),
      };
    });
    const [current, of] = (stop.progress.match(/\d+/g) ?? []).map(Number);
    total ||= of;
    const problems = markProblems(await popover.evaluate(readGuideMarks));
    if (stop.guide !== `guide-${id}`) problems.push(`the ${stop.guide} guide's popover`);
    if (!stop.anchor) problems.push(`shown centered${stop.note ? ` (${stop.note})` : ''}`);
    else if (!stop.highlighted) problems.push(`"${stop.anchor}" is not highlighted in view`);
    if (!stop.title) problems.push('no title');
    if (current !== shown + 1 || of !== total) problems.push(`progress "${stop.progress}"`);
    if (inViewport && !stop.onScreen) problems.push('the popover leaves the viewport');
    check(
      problems.length === 0,
      `${id} guide ${stop.progress}: ${stop.id} → ${stop.anchor || '(centered)'}`,
      problems.join('; '),
    );
    shown = current;
    last = stop.id;
    if (stop.last || shown >= total) break;
    await popover.locator('.driver-popover-next-btn').click();
  }
  await page.locator('.driver-popover-done-btn').click();
  await page
    .locator('.driver-popover')
    .waitFor({ state: 'detached', timeout: 10000 })
    .catch(() => {});
  const ended = await page.evaluate(
    () => !document.querySelector('.driver-popover') && !document.body.classList.contains('driver-active'),
  );
  check(
    ended && shown === total,
    `the ${id} guide ends on Done after its ${total} stops`,
    shown !== total ? `${shown} shown` : ended ? '' : 'the popover is still up',
  );
}

/**
 * Every authored guide, as the demo's default persona (an administrator, who
 * is offered all of them): the assistant panel lists each guide of the source,
 * and each one started from the palette walks its stops; one again at phone
 * width. `watch` attaches the checks every page of the demo gets.
 */
async function checkAuthoredGuides(browser, watch) {
  const context = await browser.newContext({ viewport: WIDE, locale: 'en-US' });
  await context.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() }));
  });
  const page = await context.newPage();
  watch(page);
  try {
    await page.goto(`${ORIGIN}${BASE}`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-cluster-row]').first().waitFor({ timeout: 60000 });
    const guides = await listedGuides(page);
    const sourceIds = authoredGuideIds();
    const missing = sourceIds.filter((id) => !guides.some((guide) => guide.id === id));
    check(
      sourceIds.length > 0 && missing.length === 0,
      `the assistant panel lists the ${sourceIds.length} authored guides`,
      missing.length ? `missing ${missing.join(', ')}` : '',
    );
    for (const guide of guides) {
      await startGuideFromPalette(page, guide.title);
      await walkAuthoredGuide(page, guide.id);
    }
    const phoneGuide = guides.find((guide) => guide.id === 'run-flake-lab');
    if (check(Boolean(phoneGuide), 'the run-flake-lab guide is listed, for the phone walk')) {
      await page.setViewportSize(PHONE);
      await startGuideFromPalette(page, phoneGuide.title);
      await walkAuthoredGuide(page, phoneGuide.id, { inViewport: true });
    }
  } catch (error) {
    check(false, 'the authored guide checks completed', String(error).split('\n')[0].slice(0, 160));
  } finally {
    await context.close();
  }
}

// ── A guide stop inside a popover ──────────────────────────────────────────
// A composed guide, an answer's **Show me**, whose first stops sit in the run's
// Details popover, which their reveal opens: the popover stays open while each
// of them shows with Next focused, and closes once the guide moves to a stop
// beside it. The answer is the check's own: a wrapped `fetch` in the page
// streams it to the assistant panel as the server would, so the check reads
// none of the demo's answers.

/** The guide the answer carries: two stops in the run's Details popover, then one on the page. */
const POPOVER_GUIDE = {
  title: 'Where a run says it is kept',
  stops: [
    {
      anchor: 'run-retention',
      route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
      title: 'Retention',
      body: 'Whether the run is kept.',
    },
    {
      anchor: 'run-shards',
      route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
      title: 'Shards',
      body: 'How many shards reported.',
    },
    {
      anchor: 'run-header',
      route: `/test-runs/${DEMO_RUNS.dashboardCoverageRestart}`,
      title: 'The run',
      body: 'Its status and facts.',
    },
  ],
};
/** How long a stop stays up before it is read: a popover that focus leaving it closes would have closed by then. */
const POPOVER_HOLD_MS = 1500;

/**
 * The stop on `anchor` once settled and held for {@link POPOVER_HOLD_MS}:
 * whether its anchor is highlighted, still the element `marked` (set on the
 * first stop: the popover holding it never closed), and Next has focus.
 */
async function heldStop(page, anchor, { mark = false } = {}) {
  await page.locator(`${TOUR_SETTLED}[data-guide-anchor="${anchor}"]`).waitFor({ timeout: 60000 });
  if (mark) {
    await page.evaluate(() => {
      const element = document.querySelector('[data-tour="run-retention"]');
      if (element) element.dataset.checkHeld = '';
    });
  }
  await page.waitForTimeout(POPOVER_HOLD_MS);
  return page.evaluate((id) => {
    const element = document.querySelector(`[data-tour="${id}"]`);
    return {
      shown: document.querySelector(`.driver-popover.piwi-guide[data-guide-anchor="${id}"]`) !== null,
      highlighted: element?.classList.contains('driver-active-element') ?? false,
      held: document.querySelector('[data-tour="run-retention"]')?.dataset.checkHeld === '',
      nextFocused: document.activeElement?.classList.contains('driver-popover-next-btn') ?? false,
    };
  }, anchor);
}

/**
 * Plays {@link POPOVER_GUIDE} from the assistant panel on a run of the demo:
 * each stop in the Details popover keeps it open with Next focused, and the
 * stop beside it closes it, as focus on Next does for any other stop.
 */
async function checkGuideStopInPopover(browser, watch) {
  const context = await browser.newContext({ viewport: WIDE, locale: 'en-US' });
  await context.addInitScript((guide) => {
    if (window !== window.top) return;
    localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() }));
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== 'POST' || !/\/api\/assistant\/conversations\/\d+\/messages$/.test(url)) {
        return fetch(input, init);
      }
      const frame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      const done = {
        messageId: 1,
        provider: 'demo',
        model: 'demo',
        toolMode: null,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
      };
      const body = frame('block', { block: { kind: 'guide', id: 'kept', guide } }) + frame('done', done);
      return Promise.resolve(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
  }, POPOVER_GUIDE);
  const page = await context.newPage();
  watch(page);
  try {
    await page.goto(`${ORIGIN}${BASE}test-runs/${DEMO_RUNS.dashboardCoverageRestart}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.locator('[data-tour="run-header"]').waitFor({ timeout: 60000 });
    const launcher = page.getByRole('button', { name: 'Ask Piwi' });
    if (!(await launcher.isVisible())) await page.getByRole('button', { name: 'Open sidebar' }).first().click();
    await launcher.click();
    const panel = page
      .getByRole('dialog', { name: 'Ask Piwi' })
      .or(page.getByRole('complementary', { name: 'Ask Piwi' }));
    const input = panel.getByRole('textbox', { name: 'Your question' });
    await input.fill('Where does a run say it is kept?');
    await input.press('Enter');
    await panel.locator('[data-assistant-block="guide"]').getByRole('button', { name: 'Show me' }).click();

    for (const [index, anchor] of ['run-retention', 'run-shards'].entries()) {
      const stop = await heldStop(page, anchor, { mark: index === 0 });
      const problems = [];
      if (!stop.shown) problems.push('its stop left');
      if (!stop.highlighted) problems.push(`"${anchor}" is not highlighted`);
      if (!stop.held) problems.push('the Details popover closed');
      if (!stop.nextFocused) problems.push('Next has no focus');
      check(
        problems.length === 0,
        `a guide stop on ${anchor}, in the run's Details popover, keeps the popover open with Next focused`,
        problems.join('; '),
      );
      await page.locator('.driver-popover-next-btn').click();
    }

    const beside = await heldStop(page, 'run-header');
    const closed = await page
      .locator('[data-tour="run-retention"]')
      .waitFor({ state: 'detached', timeout: 10000 })
      .then(
        () => true,
        () => false,
      );
    check(
      beside.highlighted && beside.nextFocused && closed,
      'the stop beside the popover closes it, with Next focused',
      [
        !beside.highlighted && 'run-header is not highlighted',
        !beside.nextFocused && 'Next has no focus',
        !closed && 'the popover is still open',
      ]
        .filter(Boolean)
        .join('; '),
    );
    await page.locator('.driver-popover-done-btn').click();
  } catch (error) {
    check(false, 'the guide stop in a popover check completed', String(error).split('\n')[0].slice(0, 160));
  } finally {
    await context.close();
  }
}

// ── The demo's assistant ───────────────────────────────────────────────────
// The demo has no model: its assistant answers prepared questions, each
// computed from the seed (`shared/demo/assistant-questions.mjs`). One question
// of each answer is asked from the panel's suggestions at its sample route,
// and one typed question none of them matches; each answer must render its
// blocks, a question block must take an answer, a proposed change must apply,
// and the panel must sit under the demo banner with a Close button that
// closes it, at 1280 and at 390 px.

/** The blocks each answer must render at its sample, by their `data-assistant-block` (`entity` for a card). */
const ANSWER_BLOCKS = {
  failure: ['entity', 'patch', 'command', 'options'],
  flaky: ['question'],
  'run-changes': ['entity', 'navigate'],
  ci: ['question'],
  guide: ['guide'],
  about: ['navigate'],
  slow: ['navigate'],
  gaps: ['navigate'],
  inbox: ['guide'],
};
/** How long an answer has to finish streaming. */
const ANSWER_WAIT_MS = 30000;

/** Opens the assistant panel from the sidebar's launcher, the sidebar first at phone width. */
async function openAssistant(page) {
  const launcher = page.getByRole('button', { name: 'Ask Piwi' });
  if (!(await launcher.isVisible())) await page.getByRole('button', { name: 'Open sidebar' }).first().click();
  await launcher.click();
  const panel = page
    .getByRole('dialog', { name: 'Ask Piwi' })
    .or(page.getByRole('complementary', { name: 'Ask Piwi' }));
  await panel.waitFor({ timeout: 30000 });
  return panel;
}

/** The answer the panel shows last, once it has finished streaming. */
async function lastAnswer(panel, count) {
  const answers = panel.locator('[data-assistant-message="assistant"]');
  await answers
    .nth(count - 1)
    .locator('[data-assistant-read]')
    .waitFor({ timeout: ANSWER_WAIT_MS });
  return answers.nth(count - 1);
}

/** The data-assistant-block kinds an answer rendered, with entity cards as `entity`. */
async function renderedBlocks(answer) {
  return answer.evaluate((node) => [
    ...new Set([
      ...[...node.querySelectorAll('[data-assistant-block]')].map((b) => b.getAttribute('data-assistant-block')),
      ...(node.querySelector('[data-assistant-entity]') ? ['entity'] : []),
    ]),
  ]);
}

/** Whether the panel's top edge sits at or under the demo banner's bottom edge. */
async function underBanner(page, panel) {
  const banner = await page.locator('.demo-banner').boundingBox();
  const box = await panel.boundingBox();
  return Boolean(banner && box && box.y >= banner.y + banner.height - 1);
}

/** Asks the prepared question `q` from the panel's suggestions at its sample route; the answer once written. */
async function askPrepared(page, q) {
  await page.goto(`${ORIGIN}${BASE}${q.sample.replace(/^\//, '')}`, { waitUntil: 'domcontentloaded' });
  await waitForHydration(page);
  const panel = await openAssistant(page);
  if (!(await panel.locator('[data-assistant-empty]').isVisible())) {
    await panel.getByRole('button', { name: 'New conversation' }).click();
  }
  await panel.locator('[data-assistant-empty]').getByRole('button', { name: q.question, exact: true }).click();
  return { panel, answer: await lastAnswer(panel, 1) };
}

/** Answers the question block of `answer` with its ticked choices, or `pick` (a choice's label); the next answer. */
async function answerQuestion(panel, answer, pick) {
  const block = answer.locator('[data-assistant-block="question"]');
  if (pick) await block.getByText(pick, { exact: true }).click();
  await block.getByRole('button', { name: 'Answer' }).click();
  return lastAnswer(panel, 2);
}

// ── The live view of a simulated run ───────────────────────────────────────
// The demo runs no browser: its simulator plays each worker's call log, and
// Inspect's pages are a committed trace's, which its service worker serves.

/**
 * Runs the **Stuck test** scenario and opens its PayPal test's lane panel from its row's **Watch**: the panel says it
 * shows no image, its call log waits on the disabled Pay button, Inspect shows the checkout page at that click, and
 * Open in the trace view shows the test's actions.
 * `watch` attaches the checks every page of the demo gets.
 */
async function checkDemoLiveView(browser, watch) {
  const context = await browser.newContext({ viewport: WIDE, locale: 'en-US' });
  await context.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() }));
  });
  const page = await context.newPage();
  watch(page);
  try {
    await page.goto(`${ORIGIN}${BASE}`, { waitUntil: 'domcontentloaded' });
    await waitForServiceWorker(page);
    await page.locator('[data-tour="home-page"]').waitFor({ timeout: 60000 });
    const simulate = page.getByRole('button', { name: 'Simulate a test run' });
    await page.waitForFunction(() => !document.querySelector('[data-tour="demo-simulator"] button[disabled]'));
    await simulate.click();
    await page.locator('[data-scenario="stuck"]').click();
    await page.waitForURL(/\/test-runs\/\d+/, { timeout: 60000 });
    await page.getByPlaceholder(/Search tests/).fill('PayPal');
    // The test waits on its Pay click for about 25 s at the scenario's speed.
    await page.locator('[data-testid="live-watch"]:visible').first().click({ timeout: 30000 });
    const panel = page.getByTestId('lane-panel');
    const log = panel.getByTestId('live-call-log');
    await log.filter({ hasText: 'element is not enabled' }).waitFor({ timeout: 20000 });
    check(
      (await panel.getByTestId('live-status').textContent())?.includes('runs no browser') === true,
      'the demo’s lane panel says it shows no image of the page',
    );
    check(
      (await log.textContent())?.includes("waiting for getByRole('button', { name: 'Pay' })") === true &&
        (await panel.getByTestId('live-call-target').textContent())?.includes('Its element is not enabled') === true,
      'the stuck PayPal test’s call log waits on the disabled Pay button',
    );
    await panel.getByTestId('live-inspect-section').getByRole('button', { name: 'Inspect' }).click();
    const frame = panel.getByTestId('live-inspect-frame').locator('iframe').contentFrame();
    const pay = frame.locator('[data-testid="checkout-pay"][disabled]');
    check(
      await pay.waitFor({ timeout: 20000 }).then(
        () => true,
        () => false,
      ),
      'Inspect shows the checkout page at the Pay click, from the demo’s trace',
    );
    await panel.getByTestId('live-trace-open').click();
    check(
      await page
        .getByText("Click getByRole('button'")
        .first()
        .waitFor({ timeout: 30000 })
        .then(
          () => true,
          () => false,
        ),
      'Open in the trace view shows the running test’s actions, from the demo’s trace',
    );
  } finally {
    await context.close();
  }
}

async function checkDemoAssistant(browser, watch) {
  const context = await browser.newContext({ viewport: WIDE, locale: 'en-US' });
  await context.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() }));
  });
  const page = await context.newPage();
  watch(page);
  try {
    for (const [kind, expected] of Object.entries(ANSWER_BLOCKS)) {
      const q = DEMO_ASSISTANT_QUESTIONS.find((question) => question.answer === kind);
      const { panel, answer } = await askPrepared(page, q);
      const blocks = await renderedBlocks(answer);
      const missing = expected.filter((block) => !blocks.includes(block));
      check(
        missing.length === 0,
        `the demo assistant answers "${q.question}" on ${q.sample}`,
        missing.length ? `missing ${missing.join(', ')} (rendered ${blocks.join(', ') || 'none'})` : blocks.join(', '),
      );

      if (kind === 'failure') {
        check(await underBanner(page, panel), 'the assistant panel sits under the demo banner at 1280 px');
        await panel.getByRole('button', { name: 'Close' }).click();
        check(
          await panel.waitFor({ state: 'hidden', timeout: 10000 }).then(
            () => true,
            () => false,
          ),
          'the assistant panel’s Close button closes it at 1280 px',
        );
      }
      if (kind === 'flaky') {
        const cards = await answerQuestion(panel, answer);
        const proposal = cards.locator('[data-assistant-block="proposal"]').first();
        await proposal.getByRole('button', { name: 'Apply', exact: true }).click();
        check(
          await cards
            .locator('[data-assistant-block="proposal"][data-proposal-status="applied"]')
            .first()
            .waitFor({ timeout: 30000 })
            .then(
              () => true,
              () => false,
            ),
          'the flaky tests picked in the question block get quarantine cards, and one applies',
        );
      }
      if (kind === 'ci') {
        const steps = await answerQuestion(panel, answer);
        const followUp = await renderedBlocks(steps);
        const shells = await steps.getByRole('tab', { name: 'Windows (PowerShell)' }).count();
        check(
          followUp.includes('checklist') && followUp.includes('code') && shells > 0,
          'the CI provider picked in the question block gets the steps, with commands in bash and PowerShell',
          followUp.join(', '),
        );
      }
    }

    // A typed question none of the prepared answers matches, at phone width.
    await page.setViewportSize(PHONE);
    await page.goto(`${ORIGIN}${BASE}test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}`, {
      waitUntil: 'domcontentloaded',
    });
    await waitForHydration(page);
    const panel = await openAssistant(page);
    if (!(await panel.locator('[data-assistant-empty]').isVisible())) {
      await panel.getByRole('button', { name: 'New conversation' }).click();
    }
    const input = panel.getByRole('textbox', { name: 'Your question' });
    await input.fill('What is the weather tomorrow?');
    await input.press('Enter');
    const fallback = await lastAnswer(panel, 1);
    const offered = await renderedBlocks(fallback);
    check(
      offered.includes('question') && offered.includes('guide'),
      'an unmatched question gets the page’s prepared questions and the authored guides',
      offered.join(', '),
    );
    const prepared = await answerQuestion(panel, fallback, 'Why did this test fail?');
    const preparedBlocks = await renderedBlocks(prepared);
    check(
      preparedBlocks.includes('patch') && preparedBlocks.includes('options'),
      'picking one of the offered questions gets its prepared answer',
      preparedBlocks.join(', '),
    );
    check(await underBanner(page, panel), 'the assistant panel sits under the demo banner at 390 px');
    await panel.getByRole('button', { name: 'Close' }).click();
    check(
      await panel.waitFor({ state: 'hidden', timeout: 10000 }).then(
        () => true,
        () => false,
      ),
      'the assistant panel’s Close button closes it at 390 px',
    );
  } catch (error) {
    check(false, 'the demo assistant checks completed', String(error).split('\n')[0].slice(0, 160));
  } finally {
    await context.close();
  }
}

// ── The guide anchors ──────────────────────────────────────────────────────
// Every anchor of the guide registry (`shared/guide-anchors/`) whose sample is
// on the demo, opened at its sample route as its persona, its reveal clicked as
// the guide engine clicks it, then found visible once scrolled into view. Each
// persona gets its own browser and each route loads once, again after an
// anchor whose reveal opened a menu or a modal.

/** The toggle of a folded section, which an `unfold` step names and the guide engine clicks (`useGuide`). */
const FOLDED_TOGGLE = 'button[aria-expanded="false"], [role="button"][aria-expanded="false"]';
/** How long an anchor, or the element its reveal clicks, has to render once its page loads. */
const ANCHOR_WAIT_MS = 60000;

/** The anchors `--anchors` and `--area` name, every anchor when neither is given; exits on an unknown one. */
function selectedAnchors() {
  if (!flags.anchors && !flags.area) return GUIDE_ANCHORS;
  const ids = new Set(
    (flags.anchors ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const unknown = [...ids].filter((id) => !GUIDE_ANCHOR_BY_ID.has(id));
  const area = flags.area ? GUIDE_AREAS.find(({ id }) => id === flags.area) : null;
  if (unknown.length > 0 || area === undefined) {
    if (unknown.length > 0) console.error(`No guide anchor named ${unknown.join(', ')}.`);
    if (area === undefined) {
      console.error(`No area "${flags.area}": one of ${GUIDE_AREAS.map(({ id }) => id).join(', ')}.`);
    }
    process.exit(1);
  }
  return GUIDE_ANCHORS.filter((anchor) => ids.has(anchor.id) || area?.anchors.includes(anchor));
}

/** Why a running server cannot show `anchor` (`--url`), or null when it can. */
function skippedOnServer(anchor) {
  if (!SERVER) return null;
  if (anchor.requires?.demo) return 'needs the demo build';
  if (anchor.sample.persona !== undefined) return `acts as persona ${anchor.sample.persona}`;
  return null;
}

/** `anchors` by persona (null: the default one), then by sample route, in registry order. */
function anchorsBySample(anchors) {
  const personas = new Map();
  for (const anchor of anchors) {
    if ((anchor.sample.surface ?? 'demo') !== SURFACE) {
      if (SURFACE === 'demo')
        console.log(`  – guide anchor ${anchor.id} skipped: its sample is in the desktop app (--desktop)`);
      continue;
    }
    const skipped = skippedOnServer(anchor);
    if (skipped) {
      console.log(`  – guide anchor ${anchor.id} skipped: it ${skipped}`);
      continue;
    }
    const persona = anchor.sample.persona ?? null;
    const routes = personas.get(persona) ?? new Map();
    personas.set(persona, routes);
    routes.set(anchor.sample.route, [...(routes.get(anchor.sample.route) ?? []), anchor]);
  }
  return personas;
}

/** How long a block rendered once per width range has to lay out its copy on screen. */
const SHOWN_COPY_WAIT_MS = 5000;

/**
 * The element `selector` matches, once one is attached: a lone match as it is, else the first that is visible (the
 * copy on screen of a block rendered once per width range, which the guide engine's `queryShown` picks), else the first.
 */
async function shownCopy(page, selector) {
  const all = page.locator(selector);
  await all.first().waitFor({ state: 'attached', timeout: ANCHOR_WAIT_MS });
  if ((await all.count()) === 1) return all.first();
  const shown = page.locator(`${selector}:visible`).first();
  return shown.waitFor({ timeout: SHOWN_COPY_WAIT_MS }).then(
    () => shown,
    () => all.first(),
  );
}

/** Runs the `unfold` and `open` steps of `anchor`'s reveal, in order, as the engine does. */
async function revealAnchor(page, anchor) {
  for (const step of anchor.reveal ?? []) {
    if ('unfold' in step) {
      const toggle = await shownCopy(page, `[data-tour="${step.unfold}"]`);
      await toggle.evaluate((node, folded) => {
        if (node instanceof HTMLElement && node.matches(folded)) node.click();
      }, FOLDED_TOGGLE);
    }
    if ('open' in step) {
      const opener = await shownCopy(page, `[data-tour="${step.open}"]`);
      await opener.waitFor({ timeout: ANCHOR_WAIT_MS });
      if ((await page.locator(`[data-tour="${anchor.id}"]`).count()) === 0) await opener.click();
    }
  }
}

/** How long an anchor that is fading in has to stop being fully transparent. */
const OPAQUE_WAIT_MS = 3000;

/**
 * Whether `element` is not fully transparent: neither it nor an element
 * holding it has a computed opacity of 0 (a control shown only while the
 * pointer is over its row), which Playwright's visibility ignores.
 */
async function becomesOpaque(page, element) {
  const opaque = (node) => {
    for (let n = node; n; n = n.parentElement) if (getComputedStyle(n).opacity === '0') return false;
    return true;
  };
  const handle = await element.elementHandle();
  return page.waitForFunction(opaque, handle, { timeout: OPAQUE_WAIT_MS }).then(
    () => true,
    () => false,
  );
}

/**
 * One check per part of `anchor`: it renders inside the anchor's element at
 * the anchor's sample, which shows every part, with a box once scrolled into view.
 */
async function checkParts(page, anchor) {
  for (const part of anchor.parts ?? []) {
    const label = `guide anchor ${anchor.id} shows its part ${part.id} at ${anchor.sample.route}`;
    try {
      const element = (await shownCopy(page, `[data-tour="${anchor.id}"]`))
        .locator(`[data-tour-part="${part.id}"]`)
        .first();
      await element.waitFor({ state: 'attached', timeout: ANCHOR_WAIT_MS });
      await element.scrollIntoViewIfNeeded({ timeout: 10000 });
      const box = await element.boundingBox();
      const problem = box === null ? 'no box' : box.width > 0 && box.height > 0 ? '' : 'an empty box';
      check(problem === '', label, problem);
    } catch (error) {
      check(false, label, String(error).split('\n')[0].slice(0, 160));
    }
  }
}

/** One check: `anchor` renders at its sample, visible and not transparent, with a box in the viewport once scrolled into view. */
async function checkAnchor(page, anchor) {
  const label = `guide anchor ${anchor.id} shows at ${anchor.sample.route}`;
  try {
    await revealAnchor(page, anchor);
    const element = await shownCopy(page, `[data-tour="${anchor.id}"]`);
    await element.scrollIntoViewIfNeeded({ timeout: 10000 });
    const box = await element.boundingBox();
    const visible = await element.isVisible();
    const opaque = visible && (await becomesOpaque(page, element));
    const inView = box !== null && box.width > 0 && box.height > 0 && box.y < WIDE.height && box.y + box.height > 0;
    const where = box ? `a ${Math.round(box.width)}×${Math.round(box.height)} box at y ${Math.round(box.y)}` : 'no box';
    const problem = !visible ? 'not visible' : !opaque ? 'fully transparent (opacity 0)' : inView ? '' : where;
    check(problem === '', label, problem);
  } catch (error) {
    check(false, label, String(error).split('\n')[0].slice(0, 160));
  }
}

/**
 * Each of `anchors` at its sample: one browser context per persona, which
 * stores that persona as the demo's "Acting as" user and the tour's prompt as
 * dismissed before any page loads. `watch` attaches the checks every page of
 * the demo gets. Returns how many anchors it checked.
 */
async function checkGuideAnchors(browser, watch, anchors) {
  let checked = 0;
  for (const [persona, routes] of anchorsBySample(anchors)) {
    const context = await browser.newContext({ viewport: WIDE, locale: 'en-US' });
    await context.addInitScript((id) => {
      // The page itself only: a sandboxed frame (a DOM snapshot) may not touch storage.
      if (window !== window.top) return;
      if (id === null) localStorage.removeItem('piwi-demo-user-id');
      else localStorage.setItem('piwi-demo-user-id', String(id));
      localStorage.setItem('piwi-demo-tour', JSON.stringify({ decision: 'dismissed', decidedAt: Date.now() }));
    }, persona);
    if (SURFACE === 'desktop') {
      await context.addInitScript(bridgeScript({ link: { path: READY_INSPECTION.path, exists: true } }));
    }
    const page = await context.newPage();
    // A dev server compiles each page on its first visit.
    if (SERVER) page.setDefaultNavigationTimeout(90_000);
    watch(page);
    try {
      for (const [route, anchors] of routes) {
        let loaded = false;
        for (const anchor of anchors) {
          if (!loaded) {
            await page.goto(`${ORIGIN}${BASE}${route.replace(/^\//, '')}`, { waitUntil: 'domcontentloaded' });
            // A server renders the page before it hydrates; the demo renders it in the browser.
            if (SERVER) await waitForHydration(page);
          }
          await checkAnchor(page, anchor);
          await checkParts(page, anchor);
          checked++;
          // What an `open` step opened stays open over the page.
          loaded = !anchor.reveal?.some((step) => 'open' in step);
        }
      }
    } finally {
      await context.close();
    }
  }
  return checked;
}

// ── The demo's flows ───────────────────────────────────────────────────────

/**
 * The demo's own flows, on `page`: the service worker, the in-browser API, the
 * exports, the quality report, the report snapshots, the saved dashboards, the
 * flake profile and the Flake Lab, and a file's coverage page.
 */
async function checkDemoFlows(page) {
  await page.goto(`${ORIGIN}${BASE}`, { waitUntil: 'domcontentloaded' });
  check(await waitForServiceWorker(page), 'the service worker installs and takes control');

  // The in-browser API must answer under the demo's own base path.
  const menu = await page.evaluate(async () => {
    const r = await fetch('/demo/api/projects/menu');
    return { status: r.status, count: r.ok ? ((await r.json())?.items?.length ?? 0) : 0 };
  });
  check(menu.status === 200, 'the in-browser API answers', `status ${menu.status}`);
  check(menu.count > 0, 'the seeded database has projects', `${menu.count} projects`);

  // Search engines index the entry page under the title of its static shell, so the running app keeps it.
  const shellHtml = await (await fetch(`${ORIGIN}${BASE}`)).text();
  const shellTitle = await page.evaluate((html) => new DOMParser().parseFromString(html, 'text/html').title, shellHtml);
  await page.locator('[data-tour="home-page"]').waitFor({ timeout: 60000 });
  // The head is written once the page has rendered.
  await page.waitForTimeout(1000);
  const homeTitle = await page.title();
  check(
    homeTitle === shellTitle && homeTitle.includes('Playwright'),
    'the home page keeps the title of its static shell, naming Playwright',
    `shell "${shellTitle}", page "${homeTitle}"`,
  );

  // Find a cluster to export, rather than hard-coding an id the seed may move.
  const clusterId = await page.evaluate(async () => {
    const menu = await (await fetch('/demo/api/projects/menu')).json();
    for (const p of menu.items ?? []) {
      const clusters = await (await fetch(`/demo/api/projects/${p.id}/failure-clusters`)).json();
      const first = (Array.isArray(clusters) ? clusters : (clusters?.items ?? []))[0];
      if (first?.id) return first.id;
    }
    return null;
  });
  if (!check(clusterId != null, 'the seed contains a failure cluster to export')) throw new Error('no cluster');

  await page.goto(`${ORIGIN}${BASE}failure-clusters/${clusterId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);

  const exportButton = page.getByRole('button', { name: 'Export', exact: true });
  if (!check((await exportButton.count()) === 1, 'exactly one Export button is on the page')) {
    throw new Error(`found ${await exportButton.count()} Export buttons`);
  }

  // The download itself is the point: a root-relative URL would escape the
  // service worker's scope and 404 against the static host.
  await exportButton.click();
  await page.waitForTimeout(400);
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.getByRole('button', { name: 'ZIP — with all evidence', exact: true }).click(),
  ]);
  const path = await download.path();
  const bytes = path ? (await readFile(path)).length : 0;
  check(bytes > 1000, 'the ZIP export downloads', `${bytes} bytes as ${download.suggestedFilename()}`);
  check(download.suggestedFilename().endsWith('.zip'), 'the download is named as a ZIP');

  // The PDF is generated the same way — entirely in the service worker, with
  // no browser print — so prove it produces a real %PDF document in-browser.
  await exportButton.click();
  await page.waitForTimeout(400);
  const [pdfDownload] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.getByRole('button', { name: 'PDF — formatted document', exact: true }).click(),
  ]);
  const pdfPath = await pdfDownload.path();
  const pdfBytes = pdfPath ? await readFile(pdfPath) : Buffer.alloc(0);
  check(
    pdfBytes.length > 1000,
    'the PDF export downloads',
    `${pdfBytes.length} bytes as ${pdfDownload.suggestedFilename()}`,
  );
  check(pdfDownload.suggestedFilename().endsWith('.pdf'), 'the download is named as a PDF');
  check(pdfBytes.subarray(0, 5).toString('latin1') === '%PDF-', 'the PDF is a real vector document');

  // The analytics page's Quality report previews a quality report built in the
  // service worker and downloads it as a PDF.
  await page.goto(`${ORIGIN}${BASE}analytics`, { waitUntil: 'domcontentloaded' });
  const tile = page.getByTestId('stat-test-pass-rate');
  await tile.waitFor({ timeout: 60000 }).catch(() => {});
  check(await tile.isVisible(), 'the analytics page shows the headline tiles');
  const preview = page.getByTestId('report-view');
  for (let attempt = 0; attempt < 20 && !(await preview.isVisible()); attempt++) {
    await page.getByRole('button', { name: 'Quality report', exact: true }).first().click();
    await preview.waitFor({ timeout: 3000 }).catch(() => {});
  }
  check(await preview.isVisible(), 'Quality report previews the quality report');
  await page.getByTestId('report-download').click();
  const [reportPdf] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.getByRole('menuitem', { name: 'PDF' }).click(),
  ]);
  const reportPath = await reportPdf.path();
  const reportBytes = reportPath ? await readFile(reportPath) : Buffer.alloc(0);
  check(
    reportBytes.subarray(0, 5).toString('latin1') === '%PDF-',
    'the quality report downloads as a PDF',
    `${reportBytes.length} bytes as ${reportPdf.suggestedFilename()}`,
  );

  // The same report as an Excel workbook, built in the service worker, and one
  // section's workbook, built in the page: both are ZIP archives (`PK`).
  await page.getByTestId('report-download').click();
  const [reportXlsx] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    page.getByRole('menuitem', { name: 'Excel' }).click(),
  ]);
  const xlsxPath = await reportXlsx.path();
  const xlsxBytes = xlsxPath ? await readFile(xlsxPath) : Buffer.alloc(0);
  check(
    xlsxBytes.subarray(0, 2).toString('latin1') === 'PK' && reportXlsx.suggestedFilename().endsWith('.xlsx'),
    'the quality report downloads as an Excel workbook',
    `${xlsxBytes.length} bytes as ${reportXlsx.suggestedFilename()}`,
  );
  const [sectionXlsx] = await Promise.all([
    page.waitForEvent('download', { timeout: 30000 }),
    preview.locator('[data-testid^="report-section-xlsx-"]').first().click(),
  ]);
  const sectionPath = await sectionXlsx.path();
  const sectionBytes = sectionPath ? await readFile(sectionPath) : Buffer.alloc(0);
  check(
    sectionBytes.subarray(0, 2).toString('latin1') === 'PK',
    'a report section downloads as its own Excel workbook',
    `${sectionBytes.length} bytes as ${sectionXlsx.suggestedFilename()}`,
  );

  // The Reports page lists the three report snapshots the demo seeds when its
  // database opens, and one opens on its own page.
  await page.goto(`${ORIGIN}${BASE}reports`, { waitUntil: 'domcontentloaded' });
  const snapshots = page.getByTestId('snapshot-list').locator('li');
  await snapshots
    .first()
    .waitFor({ timeout: 60000 })
    .catch(() => {});
  check(
    (await snapshots.count()) === 3,
    'the Reports page lists the three seeded snapshots',
    `${await snapshots.count()}`,
  );
  check(await page.getByTestId('schedule-list').isVisible(), 'the Reports page lists the seeded schedule');
  await page.getByTestId('snapshot-list').getByRole('link').first().click();
  const snapshotView = page.getByTestId('report-view');
  await snapshotView.waitFor({ timeout: 60000 }).catch(() => {});
  check(await snapshotView.isVisible(), 'a report snapshot opens on its page');

  // The seeded saved dashboards: the switcher lists them, and one renders its
  // widgets through the saved dashboard's own widget route.
  await page.goto(`${ORIGIN}${BASE}analytics/d/1`, { waitUntil: 'domcontentloaded' });
  const switcher = page.getByTestId('dashboard-switcher');
  await switcher.waitFor({ timeout: 60000 }).catch(() => {});
  check((await switcher.textContent())?.includes('Checkout team') === true, 'a seeded saved dashboard opens');
  const note = page.locator('[data-shot="analytics-note"]').getByText('Sprint goal');
  await note.waitFor({ timeout: 60000 }).catch(() => {});
  check(await note.isVisible(), 'the saved dashboard renders its widgets');
  await switcher.click();
  const switcherMenu = page.getByTestId('dashboard-switcher-menu');
  await switcherMenu.waitFor({ timeout: 30000 }).catch(() => {});
  check(
    (await switcherMenu.textContent())?.includes('Wasted CI by browser') === true,
    'the switcher lists the seeded dashboards',
  );

  // A flaky test's Flakiness tab reads its flake profile in the service worker:
  // the seeded checkout flake ranks the slower cart first.
  await page.goto(`${ORIGIN}${BASE}test-cases/${DEMO_TESTS.discountCode}?tab=flakiness`, {
    waitUntil: 'domcontentloaded',
  });
  const suspect = page.getByTestId('flake-suspect').first();
  await suspect.waitFor({ timeout: 60000 }).catch(() => {});
  check(
    (await suspect.textContent())?.includes('GET /api/cart slower') === true,
    'the Flakiness tab ranks the seeded slow cart first',
    (await suspect.textContent().catch(() => '')) ?? '',
  );

  // The seeded pagination flake's verify experiment held, so its tab reads verified fixed.
  await page.goto(`${ORIGIN}${BASE}test-cases/${DEMO_TESTS.tablePagination}?tab=flakiness`, {
    waitUntil: 'domcontentloaded',
  });
  const verifiedFix = page.getByTestId('flake-verified-fix');
  await verifiedFix.waitFor({ timeout: 60000 }).catch(() => {});
  check(
    (await verifiedFix.getAttribute('data-holding').catch(() => null)) === 'true',
    'the seeded pagination flake reads verified fixed',
  );

  // The project's Flake Lab tab places it, and lists its three experiments.
  await page.goto(`${ORIGIN}${BASE}projects/3?tab=flake-lab`, { waitUntil: 'domcontentloaded' });
  const labRow = page.locator('[data-testid="flake-lab-test"][data-state="verified"]');
  await labRow.waitFor({ timeout: 60000 }).catch(() => {});
  check(
    (await labRow.textContent().catch(() => ''))?.includes('Table pagination works correctly') === true,
    'the project’s Flake Lab tab lists the pagination test as verified fixed',
  );
  check(
    (await page.getByTestId('flake-lab-experiments').getByTestId('flake-experiment').count()) === 3,
    'the project’s Flake Lab tab lists its experiments',
  );

  // A file's coverage page reads the file at its blob from the canned repository,
  // and lists the one test of three that ran line 37.
  await page.goto(`${ORIGIN}${BASE}projects/5/coverage?file=api/Users/UsersEndpoints.cs&line=37`, {
    waitUntil: 'domcontentloaded',
  });
  const fileView = page.locator('[data-shot="coverage-file"]');
  await fileView
    .locator('[data-line="37"][data-selected]')
    .waitFor({ timeout: 60000 })
    .catch(() => {});
  check(
    (await fileView
      .locator('[data-line="35"] [data-tests]')
      .getAttribute('data-tests')
      .catch(() => null)) === '3',
    'a file’s coverage page shows its source with the tests of each line',
  );
  check(
    (await fileView.locator('[data-coverage-test]').count()) === 1,
    'a file’s coverage page lists the tests of the selected line',
  );

  // The trace view reads the story's committed trace in the service worker, opens on the action that failed the
  // test, and builds the page after it inline, since the demo has no server to serve the frame.
  await page.goto(`${ORIGIN}${BASE}test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/trace`, {
    waitUntil: 'domcontentloaded',
  });
  const selectedAction = page.getByRole('treeitem', { selected: true });
  await selectedAction.waitFor({ timeout: 60000 }).catch(() => {});
  check(
    (await selectedAction.textContent().catch(() => ''))?.includes("name: 'Pay' }") === true,
    'the trace view opens on the action that failed the test',
  );
  check(
    await page
      .locator('[data-shot="trace-action-page"] iframe')
      .contentFrame()
      .getByRole('button', { name: 'Pay now' })
      .waitFor({ timeout: 60000 })
      .then(() => true)
      .catch(() => false),
    'the trace view shows the page at that action, built from the trace',
  );

  // The Locator tab looks for the action's own locator in that inline page, with the engine its document carries.
  await page.getByRole('tab', { name: 'Locator', exact: true }).click();
  const locatorStatus = page.getByTestId('trace-locator-status');
  await locatorStatus
    .filter({ hasText: /match/ })
    .waitFor({ timeout: 60000 })
    .catch(() => {});
  check(
    (await locatorStatus.textContent().catch(() => '')) === '1 element matches.',
    'the Locator tab finds the action’s locator on the page, built from the trace',
  );

  // A trace imported into the demo is kept in the browser's storage, and its execution opens in the trace view, on the
  // error that ended the test (the second of its two failed actions, after a failed soft assertion).
  const traceFile = join(__dirname, '..', 'tests', 'fixtures', 'trace-evidence-1.65.zip');
  await page.goto(`${ORIGIN}${BASE}projects/1/import`, { waitUntil: 'domcontentloaded' });
  await waitForHydration(page);
  await page.locator('input[type="file"]').setInputFiles(traceFile);
  await page.getByRole('button', { name: /^Import 1 archive$/ }).click();
  const importedRun = page.locator('a[href*="/test-runs/"]').first();
  const importedRunHref = await importedRun
    .waitFor({ timeout: 60000 })
    .then(() => importedRun.getAttribute('href'))
    .catch(() => null);
  check(!!importedRunHref, 'a trace file imports into the demo');
  if (importedRunHref) {
    await page.goto(`${ORIGIN}${importedRunHref}`, { waitUntil: 'domcontentloaded' });
    const importedCase = page.locator('a[href*="/test-run-cases/"]').first();
    const importedCaseHref = await importedCase
      .waitFor({ timeout: 60000 })
      .then(() => importedCase.getAttribute('href'))
      .catch(() => null);
    await page.goto(`${ORIGIN}${importedCaseHref?.replace(/[?#].*$/, '')}/trace`, { waitUntil: 'domcontentloaded' });
    check(
      await page
        .getByTestId('trace-failure-place')
        .filter({ hasText: 'Failure 2 of 2' })
        .waitFor({ timeout: 60000 })
        .then(() => true)
        .catch(() => false),
      'the trace view opens a trace imported into the demo',
    );
  }

  // A trace file opened at /trace is read in the page, never stored.
  await page.goto(`${ORIGIN}${BASE}trace`, { waitUntil: 'domcontentloaded' });
  await waitForHydration(page);
  await page.getByTestId('local-trace-input').setInputFiles(traceFile);
  check(
    await page
      .getByTestId('trace-failure-place')
      .filter({ hasText: 'Failure 2 of 2' })
      .waitFor({ timeout: 60000 })
      .then(() => true)
      .catch(() => false),
    'a trace file on this machine opens in the trace view',
  );

  // An execution's ZIP export carries its trace's trace view beside the archive, written in the service worker.
  const exported = await page.evaluate(async (url) => {
    const response = await fetch(url);
    return response.ok ? Array.from(new Uint8Array(await response.arrayBuffer())) : null;
  }, `${ORIGIN}${BASE}api/test-run-cases/${DEMO_EXECUTIONS.payTimeoutLatest}/export?format=zip`);
  const exportedNames = exported ? Object.keys(unzipSync(new Uint8Array(exported))) : [];
  check(
    exportedNames.some((name) => /\/traces\/[^/]+\.html$/.test(name)),
    'an execution’s ZIP export carries its trace view beside the trace',
    exportedNames.filter((name) => name.includes('/traces/')).join(', '),
  );
}

/**
 * The server `--desktop` drives without `--url`: the screenshot harness's
 * desktop mode (`NUXT_PUBLIC_DESKTOP=true`) on a throwaway copy of the demo
 * seed, so each sample's ids open the demo's entities.
 */
async function startDesktopServer() {
  const { APP_DIR, seedThrowawayDb, startServer } = await import('./lib/dev-server.mjs');
  const env = seedThrowawayDb(join(APP_DIR, '.data', 'check-desktop'));
  return startServer({ mode: 'desktop', port: DESKTOP_PORT, env });
}

async function main() {
  const anchors = selectedAnchors();
  if (!SERVER && !existsSync(ROOT)) {
    console.error(`No build at ${ROOT}. Run "npm run app:generate:demo" first.`);
    process.exit(1);
  }

  // seed.sql is gitignored and generated on demand. Without it the page loads
  // and the worker installs, but every query answers 500 — say which step is
  // missing rather than leaving a bare error to interpret.
  const seedPaths = [join(ROOT, 'demo', 'seed.sql'), join(ROOT, 'seed.sql')];
  if (!SERVER && !seedPaths.some((p) => existsSync(p))) {
    console.error(`No seed at ${seedPaths[0]}. Run "npm run app:seed:demo" and then "npm run app:generate:demo".`);
    process.exit(1);
  }

  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright');

  const server = SERVER ? null : await serve();
  const desktopServer = flags.desktop && !flags.url ? await startDesktopServer() : null;
  console.log(SERVER ? `Driving the server at ${ORIGIN}${BASE}\n` : `Serving the built demo at ${ORIGIN}${BASE}\n`);

  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  const pageErrors = [];
  // A root-relative /api/ URL escapes the service worker's scope and hits the
  // static host instead, so it can never be answered by the in-browser API.
  const escapedApiUrls = new Set();
  const watch = (p) => {
    p.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
    p.on('request', (r) => {
      const url = r.url();
      if (url.startsWith(`${ORIGIN}/api/`)) escapedApiUrls.add(url.slice(ORIGIN.length));
    });
  };
  watch(page);

  let checkedAnchors = 0;
  try {
    if (!ANCHORS_ONLY) {
      await checkDemoFlows(page);
      await checkDemoLiveView(browser, watch);
      await checkGuidedTour(browser, watch);
      await checkAuthoredGuides(browser, watch);
      await checkGuideStopInPopover(browser, watch);
      await checkDemoAssistant(browser, watch);
    }
    checkedAnchors = await checkGuideAnchors(browser, watch, anchors);

    if (!SERVER) {
      check(
        escapedApiUrls.size === 0,
        'every API request stays inside the demo base path',
        [...escapedApiUrls].slice(0, 3).join(', '),
      );
    }

    check(pageErrors.length === 0, 'no uncaught page errors', pageErrors[0] ?? '');
  } catch (error) {
    check(false, 'the demo run completed', String(error).split('\n')[0].slice(0, 160));
  } finally {
    await browser.close();
    server?.close();
    desktopServer?.stop();
  }

  console.log('');
  if (failures.length) {
    console.error(`✗ ${failures.length} demo runtime check(s) failed:`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  if (ANCHORS_ONLY) {
    console.log(`✓ ${checkedAnchors} guide anchor(s) show at their samples on ${ORIGIN}${BASE}.`);
    return;
  }
  console.log(
    '✓ The built demo runs: service worker, in-browser API, export download, quality report, report snapshots, saved dashboards, the flake profile, a verified flake fix, the Flake Lab tab, a stuck test’s live view, every guided tour, every authored guide, the assistant’s prepared answers and every guide anchor all work.',
  );
}

await main();
