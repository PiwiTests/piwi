import { createRequire } from 'node:module';
import { PIWI_ENV_KEYS, readBool } from '../config/env.js';
import { runChannelRef } from '../config/hub.js';
import { givePiwiFixtures } from './capture-fixtures.js';

/** `@playwright/test` as `require` returns it: `test` itself, which also carries `test` and the other exports. */
type PlaywrightTestModule = { test?: unknown } | ((...args: unknown[]) => unknown);

/**
 * In a worker of a run a hub follows (`runChannelRef`), give the tests of `@playwright/test` the capture fixtures
 * (`givePiwiFixtures`), so a spec that does not take them gets its lane in the Runs window and the editors' views.
 * `wrapConfig` calls it as the worker loads the config, before any spec: every test the worker declares from a `test`
 * made from Playwright's takes them, whichever way its spec imports `test` and whatever `extend` or `mergeTests` it
 * is declared from. Off with `liveFixtures: false`
 * (`option`), else `PIWI_LIVE_FIXTURES=false`; outside a worker; and where the package's `test` does not read as
 * Playwright's. Returns whether the tests hold the fixtures.
 */
export function giveTestTheFixtures(
  option: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
  requireModule: (id: string) => unknown = createRequire(__filename),
): boolean {
  if (env.TEST_WORKER_INDEX === undefined) return false;
  if (option === false || (option === undefined && readBool(env[PIWI_ENV_KEYS.liveFixtures]) === false)) return false;
  if (!runChannelRef(env)) return false;
  try {
    const playwrightTest = requireModule('@playwright/test') as PlaywrightTestModule;
    return givePiwiFixtures(typeof playwrightTest === 'function' ? playwrightTest : playwrightTest.test);
  } catch {
    return false;
  }
}
