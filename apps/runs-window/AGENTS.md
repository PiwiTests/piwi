# Runs window page: agent guide

Rules for working inside `apps/runs-window/` (`@piwitests/runs-window`): the Runs window as the editors and Piwi Picker
open it, a single-page app (Nuxt, `ssr: false`) on the shared run layer that the editor service's hub serves at
`/runs/`. Read [`../../AGENTS.md`](../../AGENTS.md) first, then
[`../../packages/run-ui/AGENTS.md`](../../packages/run-ui/AGENTS.md) for the layer and [`../../packages/editor/AGENTS.md`](../../packages/editor/AGENTS.md) for the hub that serves it.

## Rules

- **The page shares, it does not copy.** The window (`DesktopRunsWindow`), its stream and commands
  (`useDesktopRunHub`) and every text come from `packages/run-ui`; a change the desktop app's window needs too goes
  there. The page adds the token and nothing else of its own.
- **The page's address carries a pass, never the hub's token** (`#pass=`, `runsWindowUrl` of the editor service): the
  page drops it from the address, trades it once for the token at the hub's pass route, keeps the token in the tab's
  `sessionStorage` alone (`app/plugins/runs-window-token.client.ts`), and sends it as a bearer on the hub's routes
  (`setRunHubToken`).
- **The page has no server and fetches nothing outside its hub.** `npm run editor:build` generates it and copies
  `.output/public` to `packages/editor/dist/runs-window/`, which both editor clients ship; every icon is bundled
  (`icon.provider: 'none'`).

## Commands

```bash
npm run runs-window:build        # .output/public (`nuxt generate`); npm run editor:build copies it
npm run runs-window:typecheck
npm run runs-window:lint
npm run runs-window:format:check
```
