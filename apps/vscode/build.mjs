// Bundle the extension into dist/extension.cjs and ship the editor service beside it, so nothing is installed in the
// user's project: the language server, and the recorder's launcher and files it finds next to itself.
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['vscode'],
  outfile: 'dist/extension.cjs',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
});

await build({
  entryPoints: ['src/paused-page-client.ts'],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'iife',
  outfile: 'dist/paused-page.js',
  minify: true,
});

// The service, and the files of the recorder it finds next to itself: the launcher, the reporter that reads the
// Playwright config, the recorder's bundle for pages of the browser it opens, that bundle's messages, and the Runs
// window's page, which the service's hub serves.
const SERVICE = [
  'piwi-language-server.cjs',
  'piwi-recorder-launcher.cjs',
  'piwi-use-reporter.cjs',
  'record-ide.js',
  'record-ide-messages.json',
  'runs-window/index.html',
];
const from = dirname(createRequire(import.meta.url).resolve('@piwitests/editor/server'));
const missing = SERVICE.filter((name) => !existsSync(join(from, name)));
if (missing.length) {
  throw new Error(
    `The editor service's build in ${from} lacks ${missing.join(', ')}: run npm run editor:build -w @piwitests/editor.`,
  );
}
mkdirSync('dist', { recursive: true });
for (const name of SERVICE.filter((name) => !name.includes('/'))) copyFileSync(join(from, name), join('dist', name));
rmSync('dist/runs-window', { recursive: true, force: true });
cpSync(join(from, 'runs-window'), 'dist/runs-window', { recursive: true });

// The walkthrough's images: the docs screenshots the onboarding script names for VS Code.
const onboarding = JSON.parse(readFileSync('../../packages/editor/src/onboarding.json', 'utf8'));
mkdirSync('dist/walkthrough', { recursive: true });
for (const step of onboarding.steps) {
  const image = step.image?.vscode;
  if (image) copyFileSync(join('../docs/public/screenshots', image), join('dist/walkthrough', image));
}
