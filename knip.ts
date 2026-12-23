import type { KnipConfig } from 'knip';

// The live suites' Playwright configs (`app:test:ai:live`, `app:test:jira:live`)
// throw without their credentials; knip only reads them for their entry files.
process.env.OPENCODE_API_KEY ||= 'knip';
process.env.PIWI_JIRA_BASE_URL ||= 'https://knip.atlassian.net';
process.env.PIWI_JIRA_EMAIL ||= 'knip@example.com';
process.env.PIWI_JIRA_API_TOKEN ||= 'knip';
process.env.PIWI_LIVE_JIRA_PROJECT_KEY ||= 'KNIP';
// Knip reads every config as a local run does, so the result is the same in CI: the app's Playwright
// config names `monocart-reporter` only outside CI.
delete process.env.CI;

const config: KnipConfig = {
  // Report exports nothing imports; an export used only inside its own module is not flagged.
  ignoreExportsUsedInFile: true,
  // System commands the scripts run: Windows' `tasklist`, ImageMagick's `import` and `Xvfb` for the JetBrains
  // screenshots, `ffprobe`, which the reporter's live view spec reads a video's length with where it is installed, and
  // the showcase's `ffmpeg` (its take's capture, its cut's encodes), fontconfig's `fc-match` (the stage's fonts) and
  // `mkfifo`, with which the reporter's private-file spec makes a named pipe on POSIX systems.
  ignoreBinaries: ['tasklist', 'import', 'Xvfb', 'ffprobe', 'ffmpeg', 'fc-match', 'mkfifo'],
  workspaces: {
    '.': {
      // The JetBrains plugin and the showcase are not workspaces: their scripts are read from the root. The
      // showcase's stage page loads its own scripts.
      entry: [
        'scripts/*.mjs',
        'apps/jetbrains/scripts/*.mjs',
        'apps/showcase/*.mts',
        'apps/showcase/stage/*.js',
      ],
      // Not workspaces: built on their own toolchains (Tauri, VitePress) or resolved from the npm registry.
      ignore: ['apps/desktop/**', 'apps/docs/**', 'examples/sample-app/**'],
      // The showcase runs Playwright from the workspaces' install.
      ignoreDependencies: ['playwright'],
    },
    'apps/application': {
      entry: [
        'app/service-worker/demo-sw.ts',
        'scripts/*.mjs',
        // The performance suite's report step, run by `reusable-perf.yml`.
        'scripts/perf/*.mjs',
        'tests/globalSetup.ts',
        'tests/globalTeardown.ts',
        // The `auth-setup` project's test, outside the top-level `testMatch` (`playwright.config.ts`).
        'tests/auth.setup.ts',
        // The fake Claude Code CLI the server runs in `assistant-claude-code.spec.ts`.
        'tests/fixtures/fake-claude.mjs',
        // The fetch hook `integrations-zephyr-binding.spec.ts` loads into the spawned server with `node --import`.
        'tests/utils/zephyr-fetch-redirect.mjs',
        'drizzle.config.pg.ts',
        // Dashboard widgets are imported from `#components` by `app/utils/analytics-widgets.ts`.
        'app/components/analytics/*.vue',
        // drizzle-kit reads every table the schema exports.
        'server/database/schema.*.ts',
        // What `#components` resolves to under Vitest (vitest.config.ts): Nuxt resolves it everywhere else.
        'tests/unit/stubs/nuxt-components.ts',
        // The snapshot frame's locator tool, which `scripts/generate-locator-script.mjs` bundles.
        'shared/snapshot-locator-frame.ts',
      ],
      // `nitropack` comes with Nuxt; Nuxt Icon loads the installed `@iconify-json/*` collections. `@emnapi/*` keeps
      // the runtime of the WASM fallback bindings (oxc, Tailwind's oxide) in the lockfile, which `npm ci` needs on
      // every platform.
      ignoreDependencies: [
        'nitropack',
        '@iconify-json/lucide',
        '@iconify-json/simple-icons',
        '@emnapi/core',
        '@emnapi/runtime',
      ],
    },
    'apps/extension': {
      // The standalone bundles `scripts/build.mjs` builds, plus the HTML pages' scripts.
      entry: [
        'src/content/*.ts',
        'src/ide/record-ide.ts',
        'src/background/index.ts',
        'src/devtools/*.ts',
        'src/login/main.ts',
        'src/options/main.ts',
        'src/popup/main.ts',
        'src/runs/main.ts',
        'scripts/*.mjs',
        'tests/e2e/engine-entry.ts',
        'tests/lab/*.{ts,mjs}',
      ],
    },
    'apps/vscode': {
      // The screenshot script, and the fixture it shares with the JetBrains plugin's.
      entry: ['src/extension.ts', 'src/paused-page-client.ts', 'tests/integration/*.cjs', 'scripts/*.mjs', 'scripts/lib/*.mjs'],
    },
    'packages/reporter': {
      entry: ['tests/bench/*.ts', 'tests/integration/**/*.{ts,mjs}'],
      ignore: ['example.playwright.config.ts', 'tests/fixtures/**'],
    },
    'packages/core': {},
    'packages/picker-dom': {},
    'packages/editor': {
      // The language server, and the launcher and the reporter `build.mjs` bundles beside it.
      entry: ['src/main.ts', 'src/recorder/launcher.ts', 'src/recorder/use-reporter.ts'],
      ignore: ['tests/fixtures/**'],
    },
    'packages/server': {
      // Native modules the published server installs for the bundled Nitro output.
      ignoreDependencies: ['@libsql/client', 'sharp'],
    },
    'packages/run-ui': {
      // The layer's components, composables and utils are auto-imported by the hosts that extend it (the dashboard,
      // Piwi Runner).
      entry: ['app/**/*.{ts,vue}'],
    },
    'packages/run-model': {},
    'packages/shards': {},
    'packages/locator-engine': {},
    'packages/turbo': {
      // The reference workload's browser scripts, its benchmark config and its sign-in setup project, and the project
      // the `piwi-turbo` tests run through the command.
      entry: [
        'bench/workload/app/public/*.js',
        'bench/workload/bench.config.mjs',
        'bench/workload/tests/*.setup.ts',
        'tests/e2e/cli-project/*.check.{ts,mts}',
        // What the tests load in a run by `--config` and `--require`, and as its global teardown.
        'tests/e2e/cli-project/levers.config.ts',
        'tests/e2e/cli-project/slow-runner.cjs',
        'tests/e2e/cli-project/teardown.ts',
      ],
      playwright: {
        config: [
          'tests/e2e/playwright.config.ts',
          'bench/workload/playwright.config.ts',
          'tests/e2e/cli-project/playwright.config.ts',
          'tests/e2e/cli-project/esm.config.mts',
          'tests/e2e/cli-project/browser.config.ts',
        ],
      },
    },
    'apps/runner': {
      // The Node host the sidecar runs (bundled by `scripts/build.mjs`) and the window's Nuxt app.
      entry: ['server/main.ts', 'app/**/*.{ts,vue}'],
      // `nuxt typecheck` runs `vue-tsc`.
      ignoreDependencies: ['vue-tsc'],
    },
    'apps/runs-window': {
      // The window's Nuxt app, which the editor service's build generates.
      entry: ['app/**/*.{ts,vue}'],
      // `nuxt typecheck` runs `vue-tsc`.
      ignoreDependencies: ['vue-tsc'],
    },
    'integrations/nitro': {},
  },
};

export default config;
