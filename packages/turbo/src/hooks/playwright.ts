// Playwright's own classes, as the hooks reach and check them.

import { createRequire } from 'node:module';
import { TESTED_VERSIONS } from '../versions';

/* eslint-disable @typescript-eslint/no-explicit-any -- Playwright's server classes have no public types. */
export type ServerPage = any;
export type Progress = { timeout?: number; log?: (message: string) => void };
export type RetryAction = (...args: any[]) => Promise<unknown>;
/* eslint-enable @typescript-eslint/no-explicit-any */

export class IncompatibleError extends Error {
  constructor(message: string) {
    super(
      `@piwitests/turbo: ${message}. Turn the experimental hooks off (the \`experimental\` options, or a preset ` +
        'other than max) to run on stock Playwright.',
    );
    this.name = 'TurboIncompatibleError';
  }
}

/** Throws unless `version` is one the hooks were tested with, or `allowUntested`. */
export function checkVersion(version: string, allowUntested = false): void {
  if (TESTED_VERSIONS.includes(version) || allowUntested) return;
  throw new IncompatibleError(
    `the experimental hooks are tested with playwright-core ${TESTED_VERSIONS.join(', ')}, and ${version} is installed. ` +
      'Set PIWI_TURBO_ALLOW_UNTESTED=1 to run them on it anyway',
  );
}

/**
 * A function's source as the shape checks read it: without the numbers esbuild adds to a variable another one's name
 * collides with (`progress2`, `arg: arg2`), which differ from one build of the same code to the next.
 */
export function sourceOf(fn: unknown): string {
  return String(fn)
    .replace(/(?<![.\w$])([A-Za-z_$][\w$]*?)\d+(?![\w$])/g, '$1')
    .replace(/(?<![.\w$])([\w$]+): \1(?![\w$])/g, '$1');
}

/** Requires from the playwright-core instance the installed @playwright/test runs on. */
export function playwrightCore(): { version: string; load: NodeJS.Require } {
  const fromTest = createRequire(require.resolve('@playwright/test'));
  const load = createRequire(fromTest.resolve('playwright/package.json'));
  return { version: (load('playwright-core/package.json') as { version: string }).version, load };
}

export function loadCore(): { version: string; core: ServerPage } {
  const { version, load } = playwrightCore();
  return { version, core: load('playwright-core/lib/coreBundle') };
}

export function isChromium(page: ServerPage): boolean {
  return typeof page.delegate?._mainFrameSession === 'object';
}
