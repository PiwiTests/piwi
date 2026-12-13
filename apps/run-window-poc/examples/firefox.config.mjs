import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import sample from '../poc.config.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));

// The sample suite on Firefox. Needs Playwright's Firefox: `npx playwright install firefox`.
export default defineConfig({
  ...sample,
  testDir: at('../sample/tests'),
  outputDir: at('../test-results'),
  use: { ...sample.use, browserName: 'firefox' },
});
