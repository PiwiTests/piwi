import { defineConfig } from 'tsup';

// The package as npm publishes it: one CommonJS file and its types, which a shard's reporter loads at run time from
// the project (`require`). `scripts/package-manifest.mjs` then writes the published package.json beside them.
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs'],
  dts: true,
  clean: true,
  outDir: 'dist',
  target: 'node22',
  platform: 'neutral',
});
