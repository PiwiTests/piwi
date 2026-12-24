import { defineConfig } from 'tsup';

/**
 * The reporter publishes standalone to npm, so it must ship a self-contained
 * `dist/` with no monorepo paths in its `.js`/`.d.ts`. tsup bundles the shared
 * `@piwitests/core` source straight into the output (JS via esbuild, types via
 * the dts step), leaving only real/peer deps external. The public entry and
 * the modules `wrapConfig` names in a config stay at the `dist/` root, next to each other.
 */
export default defineConfig({
  entry: [
    'src/index.ts',
    'src/global-setup-module.ts',
    'src/global-setup-end-module.ts',
    'src/global-teardown-module.ts',
    // `piwi` CLI (package.json `bin`) — its own entry so the reporter's main
    // bundle stays free of CLI-only code.
    'src/cli/index.ts',
    // The capture fixtures keep their own emitted file at
    // `dist/internal/capture/capture-fixtures.js`: the public entry's types
    // re-export `piwiFixtures` and `extendPiwiFixtures` from there.
    'src/internal/capture/capture-fixtures.ts',
  ],
  format: ['cjs'],
  // Every entry's types, the internal capture entries' too (the public entry
  // re-exports the fixtures from one), take in the types of @piwitests/core and
  // @piwitests/picker-dom, which a consumer never installs: the types build
  // resolves both from their sources (`paths`, `rootDir` above this package).
  dts: {
    resolve: [/^@piwitests\//],
    compilerOptions: {
      rootDir: '..',
      paths: {
        '@piwitests/core/*': ['../core/src/*.ts'],
        '@piwitests/picker-dom': ['../picker-dom/src/index.ts'],
      },
    },
  },
  bundle: true,
  outDir: 'dist',
  target: 'node22',
  platform: 'node',
  splitting: false,
  sourcemap: false,
  clean: true,
  // Inline the shared core/picker-dom packages so nothing monorepo-relative
  // leaks into the published artifact.
  noExternal: [/^@piwitests\/core/, /^@piwitests\/picker-dom/],
  // Real runtime dep + Playwright peer stay external.
  external: ['form-data', '@playwright/test'],
});
