import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import sample from '../poc.config.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));

// Tests that open a popup, a new tab or a second page, on Chromium.
export default defineConfig({
  ...sample,
  testDir: at('../sample/multipage'),
  outputDir: at('../test-results'),
});
