#!/usr/bin/env node
/**
 * Records the trace fixture of the child-frame tests (`tests/dom-snapshot-frames.spec.ts`,
 * `tests/unit/dom-snapshot-frames.test.ts`): a page holding an iframe, whose document carries a style, a script, a
 * link and a field the test fills, followed by a click that fails, so every snapshot of the page holds the frame's.
 *
 * Usage (from apps/application/):
 *   node scripts/record-iframe-trace.mjs          # the workspace's Playwright
 *   node scripts/record-iframe-trace.mjs <dir>    # another one: a folder whose node_modules holds playwright-core
 *
 * `CHROMIUM_PATH` points at a Chromium to launch when that Playwright has none of its own installed.
 *
 * Output (committed): tests/fixtures/trace-iframe-<major>.<minor>.zip
 */

import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = process.argv[2] ? resolve(process.argv[2], 'package.json') : join(APP_DIR, 'package.json');
const playwright = createRequire(from)('playwright-core');
const version = createRequire(from)('playwright-core/package.json').version.split('.').slice(0, 2).join('.');

const CHILD = `<!doctype html><html><head><style>#inside { color: rgb(0, 128, 0) }</style></head><body>
<p id="inside">inside the frame</p>
<input id="field" value="default">
<a id="away" href="https://example.invalid/away">away</a>
<script>document.body.dataset.ran = 'yes'</script>
</body></html>`;

const PAGE = `<!doctype html><html><body>
<h1>Outer page</h1>
<iframe id="child" style="width:400px;height:200px" srcdoc="${CHILD.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>
</body></html>`;

const browser = await playwright.chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
await context.tracing.start({ snapshots: true });
const page = await context.newPage();
await page.setContent(PAGE);
await page.frameLocator('#child').locator('#field').fill('typed in the frame');
await page.click('#missing', { timeout: 300 }).catch(() => {});
const out = join(APP_DIR, 'tests', 'fixtures', `trace-iframe-${version}.zip`);
await context.tracing.stop({ path: out });
await browser.close();
console.log(`Recorded ${out}`);
