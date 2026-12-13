---
title: Remote browsers
description: "Run Playwright tests against a remote browser or an existing Chromium instance while keeping the Piwi reporter and capture fixtures."
lang: en-US
---

# Remote browsers

Playwright tests can use a browser on a grid, on a Playwright server, or in an existing Chromium
process. Set up the Piwi reporter and [capture fixtures](./capture-fixtures) as usual.

- Use an application URL reachable from the browser. A browser on another network may have a
  different view of the application than the test runner does.
- The [CPU, memory & disk](/features/cpu-memory-disk) panel measures the runner's process tree.
  Browser processes on a remote machine are outside that measurement.

## A Playwright server or grid

Set [`connectOptions`](https://playwright.dev/docs/api/class-testoptions#test-options-connect-options)
in the Playwright config. If `exposeNetwork` does not cover the base URL,
[`checkBaseUrl`](/reference/reporter-options#checkbaseurl) reports that the browser uses its own
network, whether the URL answered the runner's check or timed out.

## Attach to a running Chromium over CDP

A browser fixture can attach to Chromium over CDP before `piwiFixtures` wraps it. Use this when a
browser is already running and you have its browser-level CDP URL. Playwright's `connectOptions`
takes a Playwright server endpoint. For a CDP endpoint, call `connectOverCDP` in the fixture:

```typescript
import { test as base } from '@playwright/test';
import { piwiFixtures } from '@piwitests/reporter';

const cdpUrl = process.env.BROWSER_CDP_URL;

const attached = cdpUrl
  ? base.extend({
      browser: [async ({ playwright }, use) => {
        const browser = await playwright.chromium.connectOverCDP(cdpUrl);
        try {
          await use(browser);
        } finally {
          await browser.close();
        }
      }, { scope: 'worker' }],
    })
  : base;

export const test = attached.extend(piwiFixtures);
export { expect } from '@playwright/test';
```

Set `BROWSER_CDP_URL` in the test runner's environment to run against the existing browser. With
no address set, Playwright uses the project's browser settings. Use a disposable test browser.
A hosted endpoint can grant full control of its browser. Keep the entire URL private. Playwright's
[`connectOverCDP`](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp)
reference describes the connection and its limits.

Import `test` from this fixture file in each spec, and keep the usual wrapped Playwright config.
The test runner still sends results to Piwi.
[`checkBaseUrl`](/reference/reporter-options#checkbaseurl) checks from the test runner and cannot
see the attached browser fixture. An address reachable only from the runner can pass that check
and then fail in the browser. The fixture disconnects its client at worker teardown. The owner
still manages the browser's lifetime.

## Related

- [Capture fixtures](./capture-fixtures) — combine Piwi capture with your own fixtures.
- [Environment incidents](/features/environment-incidents) — see what the base URL check can report.
- [CPU, memory & disk](/features/cpu-memory-disk) — see which processes the panel measures.
