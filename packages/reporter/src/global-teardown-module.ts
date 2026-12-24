import { closeTeardown } from './internal/support/run-phases.js';

/** The last global teardown of a wrapped config: the config's own ended. */
export default function globalTeardownEnd(): void {
  closeTeardown();
}
