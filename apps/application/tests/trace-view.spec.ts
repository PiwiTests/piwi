import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { test, expect } from './fixtures';
import { waitForHydration, retryPost } from './utils';
import { PROJECT } from '#shared/test-project-names';

/**
 * The trace view (`/test-run-cases/:id/trace`) of a failing execution, driven by the trace a Playwright 1.65 run
 * recorded (`trace-evidence-1.65.zip`): a soft assertion fails first (`the mocked price`, no page captured), then the
 * assertion that ends the test (`toBeEnabled`, with its pages before and after).
 */
const TRACE = readFileSync(fileURLToPath(new URL('./fixtures/trace-evidence-1.65.zip', import.meta.url)));
/** The trace of a run that passed: its page, which embeds a frame, never failed the test. */
const PASSED_TRACE = readFileSync(fileURLToPath(new URL('./fixtures/trace-iframe-1.65.zip', import.meta.url)));
/** A Playwright 1.63 trace with real screenshots: a fill, then a click on `Pay now`, each at its input. */
const SCREENS_TRACE = readFileSync(fileURLToPath(new URL('./fixtures/trace-aria-screen-1.63.zip', import.meta.url)));

const TRACED = { title: 'evidence — the order cannot be paid', location: 'tests/evidence.spec.mjs:20:1', retries: 0 };
const UNTRACED = { title: 'evidence — the cart opens', location: 'tests/evidence.spec.mjs:80:1', retries: 0 };
const PASSED = { title: 'evidence — the framed form fills', location: 'tests/frames.spec.mjs:5:1', retries: 0 };
const SCREENS = { title: 'evidence — the payment is refused', location: 'tests/pay.spec.mjs:5:1', retries: 0 };
const VIDEOED = { title: 'evidence — the order is filmed', location: 'tests/evidence.spec.mjs:140:1', retries: 0 };
/** A recorded video, which the trace view plays as one more view of the page. */
const VIDEO = readFileSync(fileURLToPath(new URL('../public/demo/videos/address-save.webm', import.meta.url)));
/** When `TRACE`'s test started (its runner's `wallTime`): the video starts with it. */
const TRACE_STARTED_AT = 1_796_241_128_889;
const SOFT = 'the mocked price';
const HARD = `Expect "toBeEnabled" getByRole('button', { name: 'Pay now' })`;
/** What `TRACE`'s step attached as `form-state`, which the trace alone keeps. */
const FORM_STATE = 'filled';

test.describe('Trace view', () => {
  test.describe.configure({ mode: 'serial' });

  let tracedId: number;
  let untracedId: number;
  let passedId: number;
  let screensId: number;
  let videoedId: number;

  test.beforeAll(async ({ request }) => {
    const passedAt = Date.now() - 5000;
    const start = await retryPost(request, '/api/test-runs/start', {
      data: { projectName: PROJECT.TRACE_VIEW, startTime: new Date().toISOString() },
    });
    const { runId, streamToken } = await start.json();
    await retryPost(request, `/api/test-runs/${runId}/events`, {
      data: {
        streamToken,
        testCases: [
          {
            type: 'complete',
            ...TRACED,
            status: 'failed',
            duration: 2000,
            error: "Error: expect(locator).toBeEnabled() failed\n\nLocator: getByRole('button', { name: 'Pay now' })",
            // The reporter's failure-time tree, which no moment of the trace view stands in for.
            ariaSnapshot: '- button "Failure time only"',
            // The capture fixtures' record of a request the trace holds too, with what its backend logged.
            networkRequests: [
              {
                method: 'GET',
                url: 'http://127.0.0.1:38483/api/stock',
                status: 200,
                duration: 7,
                startTime: Date.parse('2026-12-02T19:52:09.550Z'),
                resourceType: 'fetch',
                serverLogs: [
                  {
                    level: 'error',
                    category: 'StockService',
                    message: 'the stock service answered late',
                    timestamp: 1,
                  },
                ],
              },
            ],
            steps: [
              { title: 'Navigate to "/"', category: 'navigation', duration: 40, startTime: 0 },
              // The call site the trace records for it, which joins the step to its action.
              {
                title: 'Expect "toBeEnabled"',
                category: 'assertion',
                duration: 500,
                startTime: 100,
                failed: true,
                location: 'evidence.spec.mjs:117:63',
              },
            ],
          },
          { type: 'complete', ...UNTRACED, status: 'passed', duration: 300, steps: [] },
          { type: 'complete', ...SCREENS, status: 'failed', duration: 900, error: 'Error: the payment is refused' },
          {
            type: 'complete',
            ...VIDEOED,
            status: 'failed',
            duration: 2000,
            startedAt: TRACE_STARTED_AT,
            error: "Error: expect(locator).toBeEnabled() failed\n\nLocator: getByRole('button', { name: 'Pay now' })",
          },
          {
            type: 'complete',
            ...PASSED,
            status: 'passed',
            duration: 700,
            // The worker the run's resource report samples, while the test ran a few seconds ago.
            workerIndex: 0,
            startedAt: passedAt,
            steps: [
              { title: 'Set content', category: 'pw:api', duration: 20, startTime: passedAt },
              { title: 'Fill "Name"', category: 'pw:api', duration: 40, startTime: passedAt + 60 },
            ],
          },
        ],
      },
    });
    const uploadTrace = async (testCase: typeof TRACED, trace: Buffer, video?: Buffer): Promise<number> => {
      const form = new FormData();
      form.set('streamToken', streamToken);
      form.set('testCase', JSON.stringify(testCase));
      form.set('trace_hash', createHash('sha256').update(trace).digest('hex'));
      form.append('trace', new Blob([new Uint8Array(trace)], { type: 'application/zip' }), 'trace.zip');
      if (video) {
        form.set(
          'attach_meta',
          JSON.stringify([{ name: 'video', contentType: 'video/webm', originalName: 'video.webm' }]),
        );
        form.append('attach_file', new Blob([new Uint8Array(video)], { type: 'video/webm' }), 'video.webm');
      }
      const upload = await request.post(`/api/test-runs/${runId}/case-files`, { multipart: form });
      expect(upload.ok()).toBeTruthy();
      return (await upload.json()).executionId;
    };
    tracedId = await uploadTrace(TRACED, TRACE);
    passedId = await uploadTrace(PASSED, PASSED_TRACE);
    screensId = await uploadTrace(SCREENS, SCREENS_TRACE);
    videoedId = await uploadTrace(VIDEOED, TRACE, VIDEO);
    const run = (await (await request.get(`/api/test-runs/${runId}`)).json()) as {
      testCases: Array<{ executionId: number; title: string }>;
    };
    untracedId = run.testCases.find((c) => c.title === UNTRACED.title)!.executionId;
    // What worker 0 used, at one level from before the passing test to after it.
    await retryPost(request, `/api/test-runs/${runId}/finish`, {
      data: {
        streamToken,
        status: 'failed',
        totalTests: 5,
        resourceReport: {
          v: 1,
          findings: [],
          counts: { leaked: 0, idle: 0, piling: 0, handle: 0, probable: 0 },
          profile: null,
          workers: [],
          artifactBytes: {},
          workerHealth: null,
          timeline: {
            startedAt: Date.now() - 60_000,
            cpuPct: [[0, 40]],
            memoryBytes: [[0, 512 * 1024 ** 2]],
            pages: [{ worker: 0, points: [[0, 1]] }],
            workers: [{ worker: 0, cpuCores: [[0, 1.5]], memoryBytes: [[0, 256 * 1024 ** 2]] }],
          },
        },
      },
    });
  });

  test('Open trace opens the trace view; its menu keeps Playwright’s trace viewer', async ({ page }) => {
    await page.goto(`/test-run-cases/${tracedId}`);
    await waitForHydration(page);
    await page.getByRole('button', { name: 'More ways to open the trace' }).click();
    const viewer = page.getByRole('menuitem', { name: "Open in Playwright's trace viewer" });
    await expect(viewer).toHaveAttribute('href', /\/trace-viewer\/\?trace=/);
    await page.keyboard.press('Escape');
    await page.locator('[data-tour="open-trace"]').getByRole('link', { name: 'Open trace' }).click();
    await expect(page).toHaveURL(new RegExp(`/test-run-cases/${tracedId}/trace(\\?|$)`));
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(HARD);
  });

  test('opens on the error that ended the test after a failed soft assertion, and steps between the failed actions', async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const selected = page.getByRole('treeitem', { selected: true });
    await expect(selected).toContainText(HARD);
    await expect(page.getByTestId('trace-failure-place')).toHaveText('Failure 2 of 2');
    await expect(page.getByTestId('trace-call-title')).toHaveText(HARD);
    // The axis marks the failure and reads every time from it.
    await expect(page.locator('[data-shot="trace-view-axis"]').getByTestId('timeline-failure-line')).toHaveCount(1);
    const frame = page.locator('[data-shot="trace-action-page"] iframe');
    await expect(frame).toHaveAttribute('src', /callId=iqbw%40198&phase=after&exact=1/);
    await page.getByRole('button', { name: 'Before' }).click();
    await expect(frame).toHaveAttribute('src', /phase=before&exact=1/);
    await page.getByRole('tab', { name: /^Log/ }).click();
    await expect(page.getByTestId('trace-call-log')).toContainText('toBeEnabled');

    // The next failure wraps round to the soft assertion, which captured no page: the view says so.
    await page.getByRole('button', { name: 'Next failed action' }).click();
    await expect(selected).toContainText(SOFT);
    await expect(page.getByTestId('trace-failure-place')).toHaveText('Failure 1 of 2');
    await expect(page.getByText(/^The trace captured no page (before|after) this action\.$/)).toBeVisible();
  });

  test('the page shows as a screenshot, a DOM or a tree, before, at the input of or after the action', async ({
    page,
    context,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    await page.getByRole('textbox', { name: 'Filter actions' }).fill('Confirm');
    await page.getByRole('treeitem', { name: /getByRole\('button', \{ name: 'Confirm' \}\)/ }).click();
    const pane = page.locator('[data-shot="trace-action-page"]');
    const moment = (name: string) => pane.getByRole('button', { name, exact: true });

    // The DOM at the action's input, as the trace captured it while the click was under way: not yet confirmed.
    await moment('Action').click();
    await expect(pane.locator('iframe')).toHaveAttribute('src', /phase=action&exact=1/);
    const shown = pane.frameLocator('iframe').locator('body');
    await expect(shown).toContainText('Confirm');
    await expect(shown).not.toContainText('confirmed');
    await pane.getByRole('button', { name: 'Screenshot' }).click();
    await moment('Action').click();
    const image = pane.getByRole('img', { name: /^The screenshot at this action’s input/ });
    await expect(image).toHaveAttribute('src', /trace-snapshot\?callId=[^&]+&kind=screen&phase=action$/);
    const served = await page.request.get((await image.getAttribute('src'))!);
    expect(served.status()).toBe(200);
    expect(served.headers()['content-type']).toBe('image/png');
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await pane.getByRole('button', { name: 'View larger' }).click();
    await expect(
      page.getByRole('dialog').getByRole('img', { name: /^The screenshot at this action’s input/ }),
    ).toBeVisible();
    await page.keyboard.press('Escape');

    // The tree before the click has no confirmation; the tree after it has.
    await pane.getByRole('button', { name: 'Accessibility tree' }).click();
    const tree = page.getByRole('region', { name: /^The accessibility tree/ });
    await moment('Before').click();
    await expect(tree).toContainText('button "Confirm"');
    await expect(tree).not.toContainText('confirmed');
    await moment('After').click();
    await expect(tree).toContainText('confirmed');
    await expect(pane.getByRole('button', { name: 'Copy tree' })).toBeVisible();

    await pane.getByRole('button', { name: 'DOM' }).click();
    await moment('After').click();
    const frame = pane.locator('iframe');
    await expect(frame).toHaveAttribute('src', /phase=after&exact=1/);
    await expect(pane.frameLocator('iframe').locator('body')).toContainText('confirmed');
    const popup = context.waitForEvent('page');
    await pane.getByRole('button', { name: 'Open in a new tab' }).click();
    // The pane's frame runs the locator tool; the page opened alone is read-only.
    await expect(frame).toHaveAttribute('src', /dom-snapshot-frame\?mode=locate&/);
    expect((await popup).url()).toMatch(/dom-snapshot-frame\?mode=readonly&callId=[^&]+&phase=after&exact=1$/);

    await pane.getByRole('button', { name: 'Pick a locator' }).click();
    const picker = page.getByRole('dialog');
    await expect(picker.getByText('Find a locator on the page at this call')).toBeVisible();
    await expect(
      picker.getByText("Rendered from the page after Click getByRole('button', { name: 'Confirm' })"),
    ).toBeVisible();
    // The picker at a moment offers that moment's page alone: never the failure-time tree in its place.
    await expect(picker.getByRole('button', { name: 'Tree', exact: true })).toHaveCount(0);
  });

  test("the Locator tab finds a locator in the page shown, outlines its matches and gives one's snapshot", async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    await page.getByRole('textbox', { name: 'Filter actions' }).fill('Confirm');
    await page.getByRole('treeitem', { name: /getByRole\('button', \{ name: 'Confirm' \}\)/ }).click();
    const pane = page.locator('[data-shot="trace-action-page"]');
    await pane.getByRole('button', { name: 'DOM' }).click();
    await pane.getByRole('button', { name: 'Before', exact: true }).click();
    await page.getByRole('tab', { name: 'Locator' }).click();

    // It starts from the action's own locator, found once on the page, with its accessibility snapshot.
    const tab = page.getByTestId('trace-locator');
    const field = tab.getByRole('textbox', { name: 'Locator' });
    await expect(field).toHaveValue("getByRole('button', { name: 'Confirm' })");
    await expect(tab.getByTestId('trace-locator-status')).toHaveText('1 element matches.');
    await expect(tab.getByTestId('trace-locator-aria')).toContainText('- button "Confirm"');
    await expect(pane.frameLocator('iframe').locator('#piwi-locator-outlines')).toHaveCount(1);
    await expect(page).toHaveURL(/[?&]tab=locator(&|$)/);
    await expect(page).toHaveURL(/[?&]locator=getByRole/);

    // Another locator: every button of the page, the second chosen.
    await field.fill("getByRole('button')");
    await expect(tab.getByTestId('trace-locator-status')).toHaveText(/^[2-9] elements match\.$/);
    // The keyboard moves through them: the button keeps its focus while the page answers.
    const next = tab.getByRole('button', { name: 'Next match' });
    await next.focus();
    await page.keyboard.press('Enter');
    await expect(tab.getByText(/^2 of \d$/)).toBeVisible();
    await expect(next).toBeFocused();
    await expect(tab.getByTestId('trace-locator-matches').locator('[aria-current="true"]')).toContainText('2');
    await page.keyboard.press('Enter');
    await expect(tab.getByText(/^3 of \d$/)).toBeVisible();
    // The outlines sit in the top layer, over anything the page showed there.
    await expect(pane.frameLocator('iframe').locator('#piwi-locator-outlines:popover-open')).toHaveCount(1);
    await tab.getByRole('button', { name: "Use the action's locator" }).click();
    await expect(field).toHaveValue("getByRole('button', { name: 'Confirm' })");

    // What is no locator says so, and clears the outlines.
    await field.fill("getByRole('button', { name: ");
    await expect(tab.getByTestId('trace-locator-status')).toContainText('Not a locator expression');
    await expect(pane.frameLocator('iframe').locator('#piwi-locator-outlines')).toHaveCount(0);

    // A screenshot holds no DOM to look in, until the DOM is shown again.
    await pane.getByRole('button', { name: 'Screenshot' }).click();
    await expect(tab.getByText('The page pane shows no DOM to look in.')).toBeVisible();
    await tab.getByRole('button', { name: 'Show the DOM' }).click();
    await expect(pane.locator('iframe')).toBeVisible();
  });

  test('the moment chosen stays: an action without it shows the nearest it has', async ({ page }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const pane = page.locator('[data-shot="trace-action-page"]');
    const moment = (name: string) => pane.getByRole('button', { name, exact: true });
    const filter = page.getByRole('textbox', { name: 'Filter actions' });
    await filter.fill('Confirm');
    await page.getByRole('treeitem', { name: /getByRole\('button', \{ name: 'Confirm' \}\)/ }).click();
    await pane.getByRole('button', { name: 'Screenshot' }).click();
    await moment('Action').click();

    // The assertion has no input: its page after it shows, and the next click shows its input again.
    await filter.fill('toBeEnabled');
    await page
      .getByRole('treeitem', { name: /toBeEnabled/ })
      .first()
      .click();
    await expect(moment('Action')).toBeDisabled();
    await expect(moment('After')).toHaveAttribute('aria-pressed', 'true');
    await filter.fill('Confirm');
    await page.getByRole('treeitem', { name: /getByRole\('button', \{ name: 'Confirm' \}\)/ }).click();
    await expect(moment('Action')).toHaveAttribute('aria-pressed', 'true');

    // The first navigation's page before it held nothing accessible: an empty tree, not a missing one.
    await filter.fill('Navigate');
    await page
      .getByRole('treeitem', { name: /^Navigate/ })
      .first()
      .click();
    await pane.getByRole('button', { name: 'Accessibility tree' }).click();
    await moment('Before').click();
    await expect(pane.getByText('The page before this action held no accessible element.')).toBeVisible();
  });

  test('the details follow the action: its log and source, the console and network during it, what it attached', async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const details = page.locator('[data-shot="trace-action-details"]');
    const tab = (name: string) => details.getByRole('tab', { name: new RegExp(`^${name}`) });
    const filter = page.getByRole('textbox', { name: 'Filter actions' });
    const pick = async (text: string, option: RegExp) => {
      await filter.fill(text);
      await page.getByRole('treeitem', { name: option }).first().click();
    };

    // The click's log says what its locator resolved to; its source is the test's line.
    await pick('Confirm', /getByRole\('button', \{ name: 'Confirm' \}\)/);
    await tab('Log').click();
    await expect(details.getByTestId('trace-call-facts')).toContainText('Resolved to');
    await expect(details.getByTestId('trace-call-log')).toContainText("getByRole('button', { name: 'Confirm' })");
    await tab('Source').click();
    await expect(details).toContainText('evidence.spec.mjs');

    // The console holds the pages' messages and errors and the test's output; none came during the request.
    await pick('items', /POST/);
    await tab('Console').click();
    await expect(details).toContainText('stdout: the test starts');
    await expect(details).toContainText('Uncaught in the page');
    await details.getByRole('tab', { name: /^During this action/ }).click();
    await expect(details.getByText('No message during this action.')).toBeVisible();

    // The network keeps the request the action made.
    await tab('Network').click();
    await details.getByRole('tab', { name: 'During this action (1)' }).click();
    await expect(details.getByRole('button', { name: /api\/items/ })).toHaveCount(1);
    await expect(details.getByRole('button', { name: /api\/price/ })).toHaveCount(0);
    await expect(details.getByTestId('network-window-shade')).toHaveCount(1);
    // An action over before the first request shades nothing.
    await pick('Before Hooks', /^Before Hooks/);
    await expect(details.getByRole('tab', { name: 'During this action (0)' })).toHaveAttribute('aria-selected', 'true');
    await expect(details.getByTestId('network-window-shade')).toHaveCount(0);

    // What the step attached, which this execution kept in its trace alone.
    await pick('form-state', /Attach "form-state"/);
    await expect(page.getByRole('treeitem', { selected: true }).getByTestId('trace-action-attached')).toHaveAttribute(
      'title',
      'Attached 1 file',
    );
    await tab('Attachments').click();
    await expect(details.getByText('form-state', { exact: true })).toBeVisible();
    await expect(details.getByText('Kept in the trace only')).toBeVisible();
    // Its body opens from the trace, served as plain text.
    const href = await details.getByRole('link', { name: 'Open' }).getAttribute('href');
    expect(href).toMatch(/\/trace-attachment\?sha1=c3b0c04f6922bcd08e18859670facf5fd71a6b6b$/);
    const body = await page.request.get(href!);
    expect(body.headers()).toMatchObject({
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': 'inline',
      'x-content-type-options': 'nosniff',
    });
    expect(await body.text()).toBe(FORM_STATE);
    // A short text shows in place, read under the preview's limit.
    await expect(details.getByRole('region', { name: 'form-state' })).toHaveText(FORM_STATE);
    expect((await page.request.get(`${href}&limit=2`)).status()).toBe(413);

    // What recorded the trace.
    await tab('Metadata').click();
    await expect(details.getByTestId('trace-metadata')).toContainText('1.65.1');
    await expect(details).toContainText('1280 × 720');

    // The tabs are one keyboard stop, moved through with the arrow keys.
    await tab('Metadata').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab('Call')).toBeFocused();
    await expect(tab('Call')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('End');
    await expect(tab('Metadata')).toHaveAttribute('aria-selected', 'true');
    await expect(tab('Call')).toHaveAttribute('tabindex', '-1');
  });

  test("the requests: the route's and the API client's, a WebSocket's messages, the backend's logs, filters and copies", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(`/test-run-cases/${tracedId}/trace?tab=network`);
    await waitForHydration(page);
    const details = page.locator('[data-shot="trace-action-details"]');
    const rows = details.getByTestId('trace-network-row');
    const row = (path: string) => rows.filter({ hasText: path });
    await details.getByRole('tab', { name: /^All/ }).click();

    // What the test's route did with each request, and the request of its API client.
    await expect(row('/api/price')).toContainText('route fulfilled');
    await expect(row('/api/blocked')).toContainText('route aborted');
    await expect(row('/api/stock')).toContainText('route continued');
    await expect(row('/api/items').getByTestId('trace-network-api')).toHaveText('API');

    // The WebSocket alone, its message ticked on its bar and listed in its details.
    const types = details.getByTestId('trace-network-type');
    await types.click();
    await page.getByRole('option', { name: /^WS/ }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('1 message');
    await expect(rows.first().getByTestId('trace-network-message-tick')).toHaveCount(1);
    await rows.first().click();
    const drawer = page.getByRole('dialog', { name: 'Request detail' });
    await expect(drawer.getByTestId('trace-request-messages')).toContainText('received');
    await expect(drawer.getByTestId('trace-request-messages')).toContainText('welcome');
    await page.keyboard.press('Escape');
    await types.click();
    await page.getByRole('option', { name: /^All/ }).click();

    // A text filter, and a sort either way.
    const search = details.getByTestId('trace-network-search');
    await search.fill('BLOCKED');
    await expect(rows).toHaveCount(1);
    await search.fill('');
    await details.getByTestId('trace-network-sort').click();
    await page.getByRole('option', { name: 'Name' }).click();
    await expect(rows.first().locator('code')).toHaveText('/');
    await details.getByTestId('trace-network-direction').click();
    await expect(rows.first().locator('code')).toHaveText('/popup');

    // The backend's logs for the request the capture fixtures recorded too, and the request as cURL.
    await row('/api/stock').click();
    await expect(drawer.getByTestId('trace-request-route')).toContainText('passed it on to the server');
    await expect(drawer.getByTestId('trace-request-backend')).toContainText('the stock service answered late');
    await drawer.getByTestId('trace-request-copy').click();
    await page.getByRole('menuitem', { name: 'cURL (bash)' }).click();
    await expect(page.getByText('cURL command copied', { exact: true })).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toContain("curl 'http://127.0.0.1:38483/api/stock'");

    // The action the request started under, one click away; that action's requests, one filter away.
    const startedUnder = drawer.getByTestId('trace-request-action');
    await expect(startedUnder).toContainText(/Started (during|after) /);
    const title = (await startedUnder.getByRole('button').textContent())!.trim();
    await startedUnder.getByRole('button').click();
    await expect(drawer).toBeHidden();
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(title);
    await details.getByRole('tab', { name: /^Started by this action/ }).click();
    await expect(row('/api/stock')).toHaveCount(1);

    // Every request as a HAR file, its secrets hidden.
    const download = page.waitForEvent('download');
    await details.getByTestId('trace-network-har').click();
    const har = JSON.parse(readFileSync(await (await download).path(), 'utf8')) as {
      log: { entries: Array<{ request: { url: string } }> };
    };
    expect(har.log.entries.map((e) => e.request.url)).toEqual(
      expect.arrayContaining(['http://127.0.0.1:38483/api/stock', 'ws://127.0.0.1:38483/live']),
    );
  });

  test('the address holds the selection; the Timeline and Open trace open the view at a step or a tab', async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace?action=iqbw%40163&phase=before&view=aria&tab=log`);
    await waitForHydration(page);
    const pane = page.locator('[data-shot="trace-action-page"]');
    const details = page.locator('[data-shot="trace-action-details"]');
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(
      "getByRole('button', { name: 'Confirm' })",
    );
    await expect(pane.getByRole('button', { name: 'Accessibility tree' })).toHaveAttribute('aria-pressed', 'true');
    await expect(pane.getByRole('button', { name: 'Before', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(details.getByRole('tab', { name: /^Log/ })).toHaveAttribute('aria-selected', 'true');

    // The address follows the selection.
    await page.getByRole('textbox', { name: 'Filter actions' }).fill('Navigate');
    await page
      .getByRole('treeitem', { name: /^Navigate/ })
      .first()
      .click();
    await details.getByRole('tab', { name: /^Network/ }).click();
    await expect(page).toHaveURL(/[?&]action=iqbw(@|%40)130&phase=before&view=aria&tab=network$/);

    // Open trace opens on the tab the evidence card shows; a Timeline step, at its action.
    await page.goto(`/test-run-cases/${tracedId}`);
    await waitForHydration(page);
    await page.getByRole('tab', { name: /^Network/ }).click();
    await expect(page.getByRole('link', { name: 'Open trace' })).toHaveAttribute('href', /\/trace\?tab=network$/);
    await page.getByRole('tab', { name: /^Timeline/ }).click();
    const step = page.getByTestId('step-trace-view-link').filter({ visible: true });
    await expect(step).toHaveCount(1);
    await expect(step).toHaveAttribute('href', new RegExp(`/test-run-cases/${tracedId}/trace\\?action=iqbw%40198$`));
    await step.click();
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(HARD);
  });

  test('leaving the view before the trace is read keeps its address off the next page', async ({ page }) => {
    // The trace arrives while the execution page is still loading, with the view not yet gone.
    await page.route('**/trace-model', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fallback();
    });
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    await page.route(`**/api/test-run-cases/${tracedId}`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      await route.fallback();
    });
    await page.getByRole('navigation').getByRole('link', { name: TRACED.title }).click();
    await expect(page).toHaveURL(new RegExp(`/test-run-cases/${tracedId}$`), { timeout: 15_000 });
    await page.waitForTimeout(500);
    expect(new URL(page.url()).search).toBe('');
  });

  test('the arrow keys move through the list, and a filter keeps the matches with the steps they ran in', async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const list = page.getByRole('tree', { name: 'Actions' });
    const selected = page.getByRole('treeitem', { selected: true });
    await expect(selected).toContainText(HARD);
    await list.focus();
    await page.keyboard.press('ArrowUp');
    await expect(selected).toContainText(SOFT);
    await page.keyboard.press('ArrowDown');
    await expect(selected).toContainText(HARD);
    // The hooks start folded, each saying how long it ran outside what it holds; Right unfolds one, Left folds it.
    await page.keyboard.press('Home');
    await expect(selected).toContainText('Before Hooks');
    await expect(selected).toHaveAttribute('aria-expanded', 'false');
    await expect(selected.getByTestId('trace-action-own-time')).toContainText('own');
    await expect(page.getByRole('treeitem', { name: /^Fixture "browserName"/ })).toHaveCount(0);
    await page.keyboard.press('ArrowRight');
    await expect(selected).toHaveAttribute('aria-expanded', 'true');
    await expect(selected.getByTestId('trace-action-own-time')).toHaveCount(0);
    await page.keyboard.press('ArrowRight');
    await expect(selected).toHaveAttribute('aria-level', '2');
    await page.keyboard.press('ArrowLeft');
    await expect(selected).toContainText('Before Hooks');
    await page.keyboard.press('ArrowLeft');
    await expect(selected).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('End');
    await expect(selected).toContainText('Worker Cleanup');
    await expect(selected).toHaveAttribute('aria-expanded', 'false');
    // A click on the fold mark unfolds it without selecting another action.
    await selected.getByTestId('trace-action-fold').click();
    await expect(selected).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('End');
    await expect(selected).toContainText('Fixture "browserName"');

    await page.getByRole('textbox', { name: 'Filter actions' }).fill('EMAIL');
    await expect(page.getByRole('treeitem')).toHaveText([/^fill the form/, /^Fill "<hidden>" getByLabel\('Email'\)/]);
    await page.getByRole('treeitem', { name: /getByLabel\('Email'\)/ }).click();
    await expect(page.getByTestId('trace-call-title')).toContainText("getByLabel('Email')");
    await page.getByRole('textbox', { name: 'Filter actions' }).fill('nothing like it');
    await expect(page.getByText('No action matches “nothing like it”.')).toBeVisible();
  });

  test('a trace that cannot be read says so, and reads it again on demand', async ({ page }) => {
    let refuse = true;
    await page.route('**/trace-model', (route) =>
      refuse ? route.fulfill({ status: 500, json: { message: 'boom' } }) : route.fallback(),
    );
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    await expect(page.getByText('The trace could not be read.')).toBeVisible();
    await expect(page.getByText('This execution kept no trace.', { exact: false })).toHaveCount(0);
    refuse = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(HARD);
  });

  test('a passing execution opens its trace view too: times read from its start, and no failure is marked', async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${passedId}`);
    await page.locator('[data-tour="open-trace"]').getByRole('link', { name: 'Open trace' }).click();
    await expect(page).toHaveURL(new RegExp(`/test-run-cases/${passedId}/trace`));
    const axis = page.locator('[data-shot="trace-view-axis"]');
    await expect(axis).toBeVisible();
    await expect(axis.getByTestId('timeline-ticks').locator('text').first()).toHaveText('t+0');
    await expect(axis.getByTestId('timeline-failure-line')).toHaveCount(0);
    // Every action reads after the start, none before it.
    const offsets = page.getByRole('treeitem').locator('span[title^="t"]');
    await expect(offsets.first()).toBeVisible();
    for (const title of await offsets.evaluateAll((spans) => spans.map((s) => s.getAttribute('title') ?? '')))
      expect(title).toMatch(/^t\+/);
  });

  test('the axis of an execution whose worker was sampled offers its Resources rows', async ({ page }) => {
    await page.goto(`/test-run-cases/${passedId}/trace`);
    await waitForHydration(page);
    const axis = page.locator('[data-shot="trace-view-axis"]');
    const toggle = axis.getByTestId('timeline-resources-toggle');
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
    await expect(axis.locator('[data-timeline-resource]')).toHaveCount(3);
    await toggle.click();
    await expect(axis.locator('[data-timeline-resource]')).toHaveCount(0);
  });

  test('an action under the pointer previews its page; the selection, its details and the address stay', async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const selected = page.getByRole('treeitem', { selected: true });
    await page.getByRole('button', { name: 'Previous failed action' }).click();
    await expect(selected).toContainText(SOFT);
    await expect(page).toHaveURL(/action=/);
    const address = page.url();
    const pane = page.locator('[data-shot="trace-action-page"]');
    // The soft assertion captured no page.
    await expect(pane.locator('iframe')).toHaveCount(0);

    await page.getByRole('treeitem', { name: /getByRole\('button', \{ name: 'Confirm' \}\)/ }).hover();
    await expect(pane.getByTestId('trace-page-preview')).toHaveText(
      "Previewing Click getByRole('button', { name: 'Confirm' })",
    );
    await expect(pane.frameLocator('iframe').locator('body')).toContainText('Confirm');
    await expect(selected).toContainText(SOFT);
    await expect(page.getByTestId('trace-call-title')).toHaveText(SOFT);
    expect(page.url()).toBe(address);

    // Once the pointer leaves the list, the selected action's page again.
    await page.mouse.move(0, 0);
    await expect(pane.getByTestId('trace-page-preview')).toHaveCount(0);
    await expect(pane.locator('iframe')).toHaveCount(0);
  });

  test("the page's address at the moment shown, and the pages open then, the action's own marked", async ({ page }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const pane = page.locator('[data-shot="trace-action-page"]');
    const filter = page.getByRole('textbox', { name: 'Filter actions' });
    // While the popup is open: both pages, in the one browser context; the popup's own calls name no page.
    await filter.fill('Wait for load state');
    await page.getByRole('treeitem', { name: /^Wait for load state/ }).click();
    const strip = pane.getByTestId('trace-open-pages');
    await expect(strip.getByText('Context 1 · chromium', { exact: true })).toBeVisible();
    const tab = (n: number) => strip.getByRole('button', { name: new RegExp(`^Page ${n}\\b`) });
    await expect(tab(1)).toBeEnabled();
    await expect(tab(1)).not.toHaveAttribute('aria-current');
    await expect(tab(2)).toBeDisabled();
    await expect(tab(2)).toHaveAttribute('title', /opened by Page 1/);

    // Page 1 shows its last action by then: the click that opened the popup, its page marked.
    await filter.fill('');
    await tab(1).click();
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(
      "Click getByRole('link', { name: 'Open popup' })",
    );
    await expect(tab(1)).toHaveAttribute('aria-current', 'true');
    await expect(pane.getByTestId('trace-page-url')).toContainText(/http:\/\/127\.0\.0\.1:\d+\/$/);

    // Once the popup has closed, one page is left: the strip lists it alone, and the address stays.
    await page.getByRole('treeitem', { name: /Expect "toBeEnabled"/ }).click();
    await expect(strip.getByRole('button')).toHaveCount(1);
    await expect(tab(1)).toHaveAttribute('aria-current', 'true');
    await expect(pane.getByTestId('trace-page-url')).toContainText('http://127.0.0.1:');
  });

  test("the trace's moments on the axis, retries inside a step, each line's time and one page's console", async ({
    page,
  }) => {
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    const details = page.locator('[data-shot="trace-action-details"]');
    // The two pages opening, navigating, the one closing and the download; what the test wrote; the trace's dialog.
    await expect(page.locator('[data-timeline-mark="pages"]')).toHaveCount(6);
    await expect(page.locator('[data-timeline-mark="output"]')).toHaveCount(2);
    await expect(page.locator('[data-timeline-mark="dialogs"]')).toHaveCount(1);
    // The failing assertion checked the button again six times: a tick each, inside its bar.
    await expect(page.locator('[data-timeline-retry]')).toHaveCount(6);

    // A mark of the Pages lane previews the page of the action running then; a mark of the Output lane opens the
    // console there. Marks of one moment stack, the last one drawn on top.
    const pane = page.locator('[data-shot="trace-action-page"]');
    await page.locator('[data-timeline-mark="pages"]').last().hover();
    await expect(pane.getByTestId('trace-page-preview')).toBeVisible();
    await expect(pane).not.toContainText('The trace captured no');
    await page.mouse.move(0, 0);
    await page.locator('[data-timeline-mark="output"]').last().click();
    await expect(details.getByRole('tab', { name: /^Console/ })).toHaveAttribute('aria-selected', 'true');

    // In a trace of two pages, the console narrows to one: the popup logged nothing, the test's output belongs to none.
    await details.getByRole('tab', { name: /^All/ }).click();
    await expect(details).toContainText('stdout: the test starts');
    const pages = details.getByTestId('trace-console-page');
    await pages.click();
    await page.getByRole('option', { name: 'Page 2' }).click();
    await expect(details.getByText('No message on this page.')).toBeVisible();
    await pages.click();
    await page.getByRole('option', { name: /^Page 1/ }).click();
    await expect(details).toContainText('Uncaught in the page');
    await expect(details).not.toContainText('stdout: the test starts');
    // A mark of the Output lane shows the console whole again, its line in it.
    await page.locator('[data-timeline-mark="output"]').last().click();
    await expect(details).toContainText('stdout: the test starts');
    await expect(pages).toContainText('All pages');

    // Each line of the assertion's call log with its time since the assertion began.
    await page.getByRole('treeitem', { name: /Expect "toBeEnabled"/ }).click();
    await details.getByRole('tab', { name: /^Log/ }).click();
    const times = details.getByTestId('trace-call-log-time');
    await expect(times.first()).toHaveText(/^\+\d+ms$/);
    await expect(times).toHaveCount(await details.getByTestId('trace-call-log').locator('li').count());

    // On the execution's Timeline, a mark only the trace recorded opens the trace view there.
    await page.goto(`/test-run-cases/${tracedId}`);
    await waitForHydration(page);
    await page.getByRole('tab', { name: /^Timeline/ }).click();
    await page.getByRole('button', { name: 'Whole test' }).click();
    await page.locator('[data-timeline-mark="pages"]').last().click();
    await expect(page).toHaveURL(new RegExp(`/test-run-cases/${tracedId}/trace\\?action=`));
    // It opens on the action whose page shows at that moment, not on the failing action.
    await expect(page.getByRole('treeitem', { selected: true })).not.toContainText('toBeEnabled');
    await expect(page.locator('[data-shot="trace-action-page"]')).not.toContainText('The trace captured no');
  });

  test('at its input, the screenshot marks the element the action acted on and where it clicked', async ({ page }) => {
    await page.goto(`/test-run-cases/${screensId}/trace?action=pw%3Aapi%4045&phase=action&view=screenshot`);
    await waitForHydration(page);
    await expect(page.getByRole('treeitem', { selected: true })).toContainText(
      "Click getByRole('button', { name: 'Pay now' })",
    );
    const pane = page.locator('[data-shot="trace-action-page"]');
    const image = pane.getByRole('img', { name: /^The screenshot at this action’s input/ });
    const box = pane.getByTestId('trace-screenshot-target-box');
    await expect(box).toBeVisible();
    await expect(pane.getByTestId('trace-screenshot-target-point')).toBeVisible();
    await expect(
      pane.getByText('The box marks the element the action acted on, the dot where it clicked.'),
    ).toBeVisible();
    // The box sits where the trace recorded the button, on a 1280 × 720 viewport.
    const [marked, shot] = await Promise.all([box.boundingBox(), image.boundingBox()]);
    expect((marked!.x - shot!.x) / shot!.width).toBeCloseTo(8 / 1280, 2);
    expect((marked!.y - shot!.y) / shot!.height).toBeCloseTo(100.875 / 720, 2);
    expect(marked!.width / shot!.width).toBeCloseTo(67.125 / 1280, 2);
    // The other moments were captured before or after the input: nothing is marked on them.
    await pane.getByRole('button', { name: 'Before', exact: true }).click();
    await expect(image).toHaveCount(0);
    await expect(pane.getByRole('img', { name: /^The screenshot before this action/ })).toBeVisible();
    await expect(box).toHaveCount(0);
    // A fill marks its field, with no click point.
    await page.getByRole('treeitem', { name: /^Fill/ }).click();
    await pane.getByRole('button', { name: 'Action', exact: true }).click();
    await expect(box).toBeVisible();
    await expect(pane.getByTestId('trace-screenshot-target-point')).toHaveCount(0);
    await expect(pane.getByText('The box marks the element the action acted on.')).toBeVisible();
  });

  test("the execution's video is one more view, seeked to the moment the action started or ended", async ({ page }) => {
    await page.goto(`/test-run-cases/${videoedId}/trace?view=video`);
    const video = page.getByTestId('trace-video');
    await expect(video).toBeVisible();
    await expect(page.getByRole('button', { name: 'Video', exact: true })).toHaveAttribute('aria-pressed', 'true');
    // The video has no moment at the action's input: Before and After alone.
    await expect(page.getByRole('button', { name: 'Action', exact: true })).toBeDisabled();
    await page.getByRole('treeitem', { name: /Before Hooks/ }).click();
    await page.getByRole('button', { name: 'Before', exact: true }).click();
    const moment = page.getByTestId('trace-video-moment');
    await expect(moment).toHaveText('At 0:00.0 in the video, as this action started.');
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeLessThan(0.1);
    await page.getByRole('button', { name: 'After', exact: true }).click();
    await expect(moment).toHaveText(
      /^(At \d:\d\d\.\d in the video, as this action ended|The video ends before this action ended: .*)\.$/,
    );
    const shown = (await moment.textContent())!;
    const at = /^At (\d):(\d\d\.\d)/.exec(shown);
    if (at) {
      const seconds = Number(at[1]) * 60 + Number(at[2]);
      await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeCloseTo(seconds, 0);
    }
  });

  test('an execution with no trace says so', async ({ page }) => {
    await page.goto(`/test-run-cases/${untracedId}/trace`);
    await waitForHydration(page);
    await expect(page.getByText('This execution kept no trace.', { exact: false })).toBeVisible();
  });

  test('at phone width the page scrolls as one column, with nothing wider than the screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/test-run-cases/${tracedId}/trace`);
    await waitForHydration(page);
    // The failure that ended the test has a page: its frame is the widest thing the view holds.
    await expect(page.getByTestId('trace-call-title')).toHaveText(HARD);
    await expect(page.locator('[data-shot="trace-action-page"] iframe')).toBeVisible();
    await expect(page.getByRole('link', { name: "Playwright's trace viewer" })).toBeVisible();
    const overflow = await page.evaluate(() => {
      const panel = document.querySelector('#dashboard-panel-trace-view > [data-slot="body"]');
      const wide = [...document.querySelectorAll('[data-shot], [data-shot="trace-action-page"] iframe')].filter(
        (el) => el.getBoundingClientRect().right > window.innerWidth + 1,
      );
      return {
        panel: panel ? panel.scrollWidth - panel.clientWidth : null,
        page: document.documentElement.scrollWidth - window.innerWidth,
        wide: wide.map((el) => el.getAttribute('data-shot') ?? el.tagName),
      };
    });
    expect(overflow).toEqual({ panel: 0, page: 0, wide: [] });
  });
});
