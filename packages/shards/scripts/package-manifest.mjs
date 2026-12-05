/**
 * Writes `dist/package.json`, the manifest npm publishes (`npm publish ./dist`), and copies the license and readme
 * beside it. The workspace's own package.json serves the monorepo: the dashboard imports the TypeScript sources, a
 * `require` the build.
 */
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workspace = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dist = join(root, 'dist');

const manifest = {
  name: workspace.name,
  version: workspace.version,
  description: workspace.description,
  homepage: 'https://piwitests.dev',
  repository: { type: 'git', url: 'https://github.com/PiwiTests/piwi', directory: 'packages/shards' },
  bugs: { url: 'https://github.com/PiwiTests/piwi/issues' },
  license: workspace.license,
  author: 'piwitests',
  keywords: ['playwright', 'sharding', 'shards', 'ci', 'testing'],
  main: './index.cjs',
  types: './index.d.cts',
  exports: { '.': { types: './index.d.cts', default: './index.cjs' }, './package.json': './package.json' },
  engines: { node: '>=22' },
  publishConfig: { access: 'public', provenance: true },
};

writeFileSync(join(dist, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
for (const file of ['LICENSE', 'README.md']) copyFileSync(join(root, file), join(dist, file));
