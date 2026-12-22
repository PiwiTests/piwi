#!/usr/bin/env node
// Smoke test for the packed @piwitests/instrumentation-nitro, run the way a user runs it: installs the tarball and
// Nitro into a new project, makes a coverage build of a one-route server with the package's module and plugin, then
// starts it and reads the route manifest and the coverage header. The server loads the package from node_modules, so
// a file missing from the tarball, or an import Node does not resolve, fails here the way it fails for a user.
//
// Usage, from the repository root, after `npm run build` in integrations/nitro:
//   npm pack --workspace @piwitests/instrumentation-nitro --pack-destination <dir>
//   node scripts/nitro-smoke.mjs <dir>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const PACKAGE = '@piwitests/instrumentation-nitro';
const PORT = 7597;
const FILES = {
  'package.json': JSON.stringify({ name: 'piwi-nitro-smoke', private: true, type: 'module' }),
  'nitro.config.ts': `export default { compatibilityDate: '2026-07-17', modules: ['${PACKAGE}/module'] };\n`,
  'plugins/piwi.ts': `export { default } from '${PACKAGE}';\n`,
  'routes/orders/[id].get.ts': `export default defineEventHandler((event) => ({ id: event.context.params?.id }));\n`,
};

/** The answer of the server, once it listens. */
async function get(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 200, url);
      return response;
    } catch (error) {
      if (attempt === 30 || error instanceof assert.AssertionError) throw error;
      await delay(500);
    }
  }
}

const tarball = fs.readdirSync(process.argv[2]).find((name) => /^piwitests-instrumentation-nitro-.+\.tgz$/.test(name));
assert.ok(tarball, `no tarball of ${PACKAGE} in ${process.argv[2]}`);
const lock = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../package-lock.json'), 'utf8'));
const nitropack = `nitropack@${lock.packages['node_modules/nitropack'].version}`;

const project = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'piwi-nitro-smoke-'));
for (const [name, content] of Object.entries(FILES)) {
  fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
  fs.writeFileSync(path.join(project, name), content);
}
const env = { ...process.env, PIWI_COVERAGE_BUILD: 'true', PIWI_TEST_LOGS_DISABLED: 'false', PORT: String(PORT) };
const run = (command, args) => {
  const { status } = spawnSync(command, args, { cwd: project, env, stdio: 'inherit' });
  assert.equal(status, 0, `${command} ${args.join(' ')}`);
};
run('npm', ['install', '--no-audit', '--no-fund', path.resolve(process.argv[2], tarball), nitropack]);
run('npx', ['--no', '--', 'nitropack', 'build']);

const server = spawn(process.execPath, ['.output/server/index.mjs'], { cwd: project, env, stdio: 'inherit' });
try {
  const order = await get(`http://127.0.0.1:${PORT}/orders/7`);
  assert.deepEqual(await order.json(), { id: '7' });
  assert.ok(order.headers.get('x-piwi-coverage'), 'the X-Piwi-Coverage header of a coverage build');
  const manifest = await (await get(`http://127.0.0.1:${PORT}/__piwi/manifest`)).json();
  assert.ok(JSON.stringify(manifest).includes('/orders/:id'), `the manifest: ${JSON.stringify(manifest)}`);
} finally {
  const ended = once(server, 'exit');
  if (server.kill()) await ended;
}
fs.rmSync(project, { recursive: true, force: true });
console.log(`[nitro-smoke] Passed: ${tarball} with ${nitropack} on Node ${process.version}`);
