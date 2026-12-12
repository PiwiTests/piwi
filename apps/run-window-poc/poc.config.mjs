import { defineConfig } from '@playwright/test';

// The sample suite, a plain Playwright config: the run window runs it as it runs yours. `npx playwright test -c
// poc.config.mjs` runs it on its own once start.mjs serves the sample app.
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
  },
});
