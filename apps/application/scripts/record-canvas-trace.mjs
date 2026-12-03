#!/usr/bin/env node
/**
 * Records the trace fixture of the canvas tests (`tests/dom-snapshot-state.spec.ts`,
 * `tests/unit/dom-snapshot-canvas.test.ts`) and of the fidelity check (`tests/trace-fidelity.spec.ts`): a page with a
 * canvas painted in two colors, an iframe holding another, and an iframe scrolled down its own document, recorded with
 * its screencast, then a click, so the snapshots around the click hold both canvases and the screencast shows what they
 * painted.
 *
 * Usage (from apps/application/):
 *   node scripts/record-canvas-trace.mjs          # the workspace's Playwright
 *   node scripts/record-canvas-trace.mjs <dir>    # another one: a folder whose node_modules holds playwright-core
 *
 * `CHROMIUM_PATH` points at a Chromium to launch when that Playwright has none of its own installed.
 *
 * Output (committed): tests/fixtures/trace-canvas-<major>.<minor>.zip
 */

import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = process.argv[2] ? resolve(process.argv[2], 'package.json') : join(APP_DIR, 'package.json');
const playwright = createRequire(from)('playwright-core');
const version = createRequire(from)('playwright-core/package.json').version.split('.').slice(0, 2).join('.');

/** Paints a canvas: its left half one color, its right half another. */
const PAINT = (id, left, right) => `<script>
const c = document.getElementById('${id}').getContext('2d');
c.fillStyle = '${left}'; c.fillRect(0, 0, 100, 100);
c.fillStyle = '${right}'; c.fillRect(100, 0, 100, 100);
</script>`;

const CHILD = `<!doctype html><html><body style="margin:0">
<canvas id="inner" width="200" height="100"></canvas>${PAINT('inner', 'rgb(0, 160, 0)', 'rgb(240, 200, 0)')}
</body></html>`;

const SCROLLED = `<!doctype html><html><body style="margin:0">
<div style="height:60px;background:rgb(200, 200, 200)">top</div>
<div id="low" style="height:200px;background:rgb(255, 160, 0)">lower</div>
</body></html>`;

const PAGE = `<!doctype html><html><body style="margin:0;padding:20px;font:16px sans-serif">
<h1 style="margin:0 0 12px">Chart</h1>
<canvas id="chart" width="200" height="100" style="display:block"></canvas>${PAINT('chart', 'rgb(220, 0, 0)', 'rgb(0, 0, 220)')}
<iframe id="child" style="display:block;margin-top:12px;width:200px;height:100px;border:0" srcdoc="${CHILD.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>
<button id="refresh" style="margin-top:12px">Refresh</button>
<iframe id="scrolled" style="display:block;margin-top:12px;width:200px;height:80px;border:0" srcdoc="${SCROLLED.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>
</body></html>`;

const browser = await playwright.chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
await context.tracing.start({ snapshots: true, screenshots: true });
const page = await context.newPage();
await page.setContent(PAGE);
await page.frameLocator('#child').locator('#inner').waitFor();
await page
  .frameLocator('#scrolled')
  .locator('#low')
  .evaluate((el) => (el.ownerDocument.scrollingElement.scrollTop = 50));
// The screencast paints a frame of the canvases before the click.
await page.waitForTimeout(800);
await page.getByRole('button', { name: 'Refresh' }).click();
await page.waitForTimeout(800);
const out = join(APP_DIR, 'tests', 'fixtures', `trace-canvas-${version}.zip`);
await context.tracing.stop({ path: out });
await browser.close();
console.log(`Recorded ${out}`);
