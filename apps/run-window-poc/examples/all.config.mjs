import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import sample from '../poc.config.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));

// Every example at once: the sample suite and the multipage tests, each on Chromium and on Firefox.
export default defineConfig({
  ...sample,
  testDir: at('../sample'),
  outputDir: at('../test-results'),
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', use: { browserName: 'firefox' } },
  ],
});
