import { closeSetup, openTeardown } from './internal/support/run-phases.js';

/**
 * The last global setup of a wrapped config: the config's own ended. Playwright calls the function it returns first
 * among those the global setups returned, as the teardown begins.
 */
export default function globalSetupEnd(): () => void {
  closeSetup();
  return openTeardown;
}
