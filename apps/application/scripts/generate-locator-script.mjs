#!/usr/bin/env node
// Writes shared/snapshot-locator-script.ts: the snapshot frame's locator tool (shared/snapshot-locator-frame.ts) with
// the locator engine and parser it imports, bundled into one script that a frame document carries inline. Run it after
// changing that tool, @piwitests/locator-engine or @piwitests/core's locator-chain;
// tests/unit/snapshot-locator-script.test.ts fails while the committed file differs from what it writes.
//
// Usage: npm run app:generate:locator-script
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(appDir, 'shared/snapshot-locator-frame.ts');
export const OUTPUT = path.join(appDir, 'shared/snapshot-locator-script.ts');

/** The tool bundled into one minified script that runs on its own. */
export async function bundleLocatorScript() {
  const result = await build({
    entryPoints: [ENTRY],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minify: true,
    charset: 'ascii',
    legalComments: 'none',
    write: false,
    logLevel: 'silent',
  });
  return result.outputFiles[0].text.trim();
}

/** The module that carries the script. */
export function locatorScriptModule(script) {
  return [
    '// Written by `npm run app:generate:locator-script` from `snapshot-locator-frame.ts`: never edit it by hand.',
    '',
    "/** The snapshot frame's locator tool, bundled: a frame document of `mode=locate` carries it inline. */",
    `export const SNAPSHOT_LOCATOR_SCRIPT = ${JSON.stringify(script)};`,
    '',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(OUTPUT, locatorScriptModule(await bundleLocatorScript()));
  console.log(`Wrote ${path.relative(appDir, OUTPUT)}`);
}
