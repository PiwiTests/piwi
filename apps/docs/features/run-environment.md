---
title: Run environment
description: "Where each run executed (the runner, each browser, each server under test) and what changed between two runs, two shards, or a failure and its last pass."
lang: en-US
---

# Run environment

<Needs reporter />

Piwi records where each run executed, so "it fails on CI but not on my machine" and "it broke when the runner image
changed" become facts the dashboard shows. The reporter records three kinds of snapshot, each a closed list of fields:
no environment variable is copied whole.

| Snapshot | One per | Fields |
|---|---|---|
| **Runner** | shard | time zone, `TZ`, locale, `LANG` / `LC_ALL` / `LC_TIME`, OS and distribution, architecture, Node.js and ICU versions, CI runner image, container; host name, CPU and memory |
| **Browser** | shard and project | browser version, time zone, locale, languages, how it formats a number and a date, color scheme and reduced motion, headless; screen and user agent |
| **Server** | instrumented origin | runtime, OS, time zone, culture, globalization mode, environment name, app version; app commit, host name, process, start time, clock offset from the runner |

The browser snapshot needs the [capture fixtures](/guide/capture-fixtures): it is read from the test's page before the
test navigates. The server snapshot needs an [instrumentation package](/guide/backend-logs#server-environment). The
last fields of each row (after the semicolon) change by nature between runs and are never shown as a possible cause.
`collectEnvironmentInfo: false` in the reporter options, or `PIWI_COLLECT_ENVIRONMENT_INFO=false`, turns it all off.

## The application's commit

A server snapshot names the version of its application (`appVersion`) and the commit it was built from (`appCommit`,
7 to 40 hexadecimal characters, else nothing), which tell a run of a [deployed environment](./deployed-environments) which code
it tested:

- **ASP.NET Core**: `appCommit` from the `PiwiTestLogsOptions.AppCommit` option, else `PIWI_APP_COMMIT`, else the full
  commit the .NET SDK writes into the entry assembly's informational version (`1.4.0+4e6f516…`), which is `appVersion`.
- **Nitro**: the options of `piwiPlugin({ appVersion, appCommit })`, exported from the server plugin file in place of
  the default export, else `PIWI_APP_VERSION` and `PIWI_APP_COMMIT`, else, for the commit, the hosting platform's
  variable (`VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`, `SOURCE_COMMIT`).

Instrumentation is off in production by default, so no server snapshot names production's commit: its deploy pipeline
records it with a [deploy marker](./timeline-markers#recording-deploys-from-ci) instead.

Two app versions that differ only in their SemVer build metadata, what follows the first `+` (`2.3.0+main+1a2b3c4d`
and `2.3.0+main+5e6f7a8b`), are one version for the automatic markers, the Changes tab and the check that a sharded
run's shards agree: a new build of the same version adds no marker and no line to the Changes tab. A failed test's
comparison with its last pass still lists it, since the code under test changed. The run page shows the version as
the server reported it.

## Where it shows

- **Run page**: the **Environment** line under the versions opens every snapshot, shard by shard. It warns when the
  shards disagree (two runner images, two time zones), when a server restarted during the run, and when a server's
  clock is more than 2 s off the runner's, enough to break token expiry and "created just now" checks.
- **Changes tab**: the runner, browser and server fields that changed against the baseline run, grouped, with every
  value of a field the shards disagree on.
- **Execution page**: the environment diff of the **State** tab, against the test's last pass. A browser time zone or
  locale the page did not report is _inferred_ from the declared value, else the runner's, and labeled so.
- **Trend charts**: an automatic marker on the run where the runner, a browser or a server changed, against the
  previous run on the same branch and environment label.
- **Flakiness tab**: the runner's time zone and locale become [flake suspects](/features/flaky-tests#suspects) when the failures
  share one and the passes another; the [Flake Lab](/features/flake-lab) runs the browser in it to confirm. The runner
  image and the browser version are listed as context.
- **MCP**: `get_run` returns the run's `environments`.

A run Piwi starts for the project ([desktop app, Run on my machine, the editors](./run-variables#where-they-apply))
gets the [run variables](./run-variables) of the project and of the environment it runs on. When they set `TZ`, `LANG`,
`LC_ALL` or `LC_TIME`, the runner's time zone, `TZ` and locale variables read **set by run variables** on the run page,
in the Changes tab and in the State tab's diff, so a time zone that moved because of a setting is not mistaken for a new machine. The runner
records only which of those four names the run variables held (`runVariableNames`), never a value, and the label alone
is never a change.

A run from an older reporter, or with collection off, shows nothing: it was never recorded, and is never read as a
change. Host names are left out of exports and share links.

## Fails on CI, passes locally

A CI runner usually runs in `UTC` with `en-US`, a laptop in its own time zone and language, and a browser takes both
from the machine unless the config sets `use.timezoneId` and `use.locale`. To reproduce a CI failure locally, run with
CI's values:

::: code-group

```bash [Linux / macOS]
TZ=UTC LANG=en_US.UTF-8 npx playwright test
```

```powershell [Windows (PowerShell)]
$env:TZ='UTC'; $env:LANG='en_US.UTF-8'; npx playwright test
```

:::

On Windows, `LANG` changes the locale of neither Node.js nor the browser, and a browser may not follow `TZ`, so the
PowerShell command reproduces neither reliably: set `use.timezoneId` and `use.locale` in the Playwright config
instead.

To run every test Piwi starts for the project in CI's time zone or locale, make them [run variables](./run-variables).
When a flaky test's failures share CI's time zone or locale and its passes another, the suspect on the **Flakiness**
tab has **Use CI's time zone** (or **Use CI's locale**); so does a requested run's runner time zone or locale in the
**Changes** tab. The value is the one the runner of the project's latest CI run on the default branch recorded, and the
button shows only to a member who can manage the project, while the run variables do not already hold it. It saves
nothing: it says what `TZ` or `LANG` does, names the `use.timezoneId` or `use.locale` line a browser on Windows needs
and the environments whose own run variables set it over the project's, and opens the run variables setting with the
variable filled in, for you to save.

[Fails on CI, passes locally](/recipes/fails-on-ci) walks through it from the run page to the fix.

## Try it in the demo

<DemoExamples />

## Related

- [Failure evidence](./evidence): the State tab and the rest of a failure's evidence.
- [Backend logs](/guide/backend-logs#server-environment): what a server under test answers.
- [Flake Lab](./flake-lab): confirm a time zone or locale suspect by experiment.
- [CI & sharding](/guide/ci): the run metadata the reporter collects.
- [Fails on CI, passes locally](/recipes/fails-on-ci): from what differs to the config that pins it.
