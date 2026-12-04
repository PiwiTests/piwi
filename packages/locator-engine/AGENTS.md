# Locator engine: agent guide

Rules for `packages/locator-engine/` (`@piwitests/locator-engine`): Playwright's locator matching, run in a page.
Piwi Picker evaluates every chain with it, and the dashboard's snapshot frame counts and outlines a typed locator with
it. How it works: the "The in-page locator engine" section of
[`../../apps/extension/ARCHITECTURE.md`](../../apps/extension/ARCHITECTURE.md). Read
[`../../AGENTS.md`](../../AGENTS.md) first.

## Rules

- **Browser only.** The modules read `Element.prototype` as they load, so nothing running in Node imports them: the
  dashboard bundles them into its snapshot frame, and the extension into its content scripts.
- **Playwright decides what a locator matches.** `apps/extension/tests/e2e/locator-engine.spec.ts` runs the engine and
  real Playwright on the same pages: a new kind or option goes into its `locator-cases.ts` with a fixture, and no case
  is skipped.
- **Chains come parsed from `@piwitests/core/locator-chain`**, the one locator parser; the engine never reads an
  expression itself.
- **No `instanceof` on a node, one engine per scan**: a frame's nodes come from another realm, and an engine caches
  every lookup until it is dropped.
- **FSL, like the extension it came from**: it never moves into `core` or `picker-dom`, which the MIT reporter ships.
