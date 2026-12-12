import { defineConfig } from '@playwright/test';

// The sample suite. start.mjs sets the variables it reads; `npx playwright test -c poc.config.mjs` runs it on its own
// once start.mjs serves the sample app.
const headed = process.env.POC_HEADED === '1';
// Headless Chromium hides its scrollbars: shown, they take their width from the page, as in a headed browser.
const scrollbars = process.env.POC_SCROLLBARS !== '0';

export default defineConfig({
  testDir: './sample/tests',
  outputDir: './test-results',
  fullyParallel: true,
  timeout: 30_000,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${process.env.POC_PORT ?? 7600}/sample/`,
    browserName: 'chromium',
    viewport: { width: 1280, height: 720 },
    headless: !headed,
    // A headed worker's window opens off the screen: the run window shows its page, and Pop out brings it back.
    launchOptions: {
      args: headed ? ['--window-position=-16000,-16000', '--window-size=1300,860'] : [],
      ignoreDefaultArgs: scrollbars ? ['--hide-scrollbars'] : [],
    },
  },
});
