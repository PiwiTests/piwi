/**
 * Public API of `@piwitests/reporter`.
 *
 * This barrel is the *entire* external surface of the package — the reporter
 * class, the config helpers, `piwiStep`, the capture fixtures, and the public types.
 * Everything under `internal/` is deliberately NOT re-exported here; if it isn't
 * exported from this file, it isn't part of the supported API.
 */
import { PiwiDashboardReporter } from './public/reporter.js';

// ── Reporter (default + named export) ────────────────────────────────────────
export default PiwiDashboardReporter;
export { PiwiDashboardReporter };

// ── Config helpers ───────────────────────────────────────────────────────────
export { wrapConfig } from './public/config-wrapper.js';
export { createGlobalSetup } from './public/global-setup.js';
export { resolveSelection } from './public/selection.js';

// ── Steps of the run outside its tests ───────────────────────────────────────
export { piwiStep } from './public/step.js';

// ── Capture fixtures ─────────────────────────────────────────────────────────
export { piwiFixtures, extendPiwiFixtures } from './internal/capture/capture-fixtures.js';

// ── AI-step fixtures ─────────────────────────────────────────────────────────
export { piwiAiFixtures, extendPiwiAi } from './internal/ai/ai-fixtures.js';

// ── Public types ─────────────────────────────────────────────────────────────
export type { PiwiFixtures, PiwiWorkerFixtures } from './internal/capture/capture-fixtures.js';
export type { PiwiTools, WaitForPersonOptions } from './internal/capture/wait-for-person.js';
export type { PiwiAi, AiMode, AiOnMiss } from './internal/ai/ai-fixtures.js';
export type { PiwiDashboardOptions, PlaywrightTestConfig } from './public/options.js';
export type { MeasuredStep } from './public/step.js';
export type { ResolveSelectionResult, ResolveSelectionOptions } from './public/selection.js';
export type { PiwiConfig, PiwiCodegenConfig } from './public/piwi-config.js';
