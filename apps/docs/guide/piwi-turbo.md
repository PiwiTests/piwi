---
title: The piwi-turbo command
description: "Run Playwright through piwi-turbo to cut the start of each run: cached modules, a spare worker and browser, and a warm runner between commands."
lang: en-US
---

# The piwi-turbo command

`piwi-turbo`, part of [`@piwitests/turbo`](./turbo), runs your project's Playwright with the start of each run cut
down. Playwright loads its own modules before it reads the config, and each worker loads them again. The command passes
every Playwright command and option on:

```sh
npx piwi-turbo test tests/checkout.spec.ts
```

It caches Playwright's compiled modules for the runner and its workers, and for `test` starts a spare worker that
loads Playwright, and launches the browser the last run launched, while the runner reads the config. A single test went
from 1.2 s to 0.7 s: it helps an edit-and-run loop or an agent that runs one test at a time, not a long CI run. IDE
extensions that start `playwright` themselves bypass it.

## Keep a runner warm

With `--warm` first, a background process keeps a runner loaded for the next `test` command: a test that opens a page
took 0.4 s, without the start of `npx`.

```sh
npx piwi-turbo --warm test tests/checkout.spec.ts
```

The first command starts that process and runs as usual. So does a command from another terminal size, or with another
value of a variable the runner read as it loaded, and the next one finds a runner for it. The process exits after ten
minutes without a command. To stop it sooner:

```sh
npx piwi-turbo --warm-stop
```

Add `--all` to stop those of your other projects too. Commands still running in other terminals end first.

Leave `--warm` out on CI: a job seldom runs a second command soon enough to use it.

## When something looks wrong

`PIWI_TURBO=0` turns turbo off, in the command, the config and the fixtures, so you can tell whether it causes what you
see. The config keeps only `signIn`, which the tests need:

::: code-group

```bash [Linux / macOS]
PIWI_TURBO=0 npx piwi-turbo test
```

```powershell [Windows (PowerShell)]
$env:PIWI_TURBO='0'; npx piwi-turbo test
```

:::

To see the versions, the size of the caches and the background processes, or to delete the caches:

```sh
npx piwi-turbo --status
npx piwi-turbo --clear-cache
```

The caches are in `node_modules/.cache/piwi-turbo`. A file no run has written for 30 days is deleted, and
`PIWI_TURBO_CACHE=0` keeps none. A run says so when it goes without them because another user could write to that folder.

`npx piwi-turbo --help` lists the other options and variables, and the [package
README](https://github.com/PiwiTests/piwi/tree/main/packages/turbo#a-faster-start-piwi-turbo) has the measurements.

## Related
- [Faster test runs](./turbo) — the presets and levers `@piwitests/turbo` applies to the config
- [Our suite takes too long: where is the time going?](/recipes/faster-suite) — find the time before cutting it
