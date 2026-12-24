import { endSetup, openTeardown } from './internal/support/run-phases.js';

/**
 * Run after each global setup of a wrapped config: that one ended. Playwright calls the function it returns before
 * the ones the setups ahead of it returned, as the teardown begins.
 */
export default function globalSetupEnd(): () => void {
  endSetup();
  return openTeardown;
}
