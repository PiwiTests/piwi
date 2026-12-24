---
title: Setup & teardown time
description: "How long a run's globalSetup and globalTeardown took, and which step of them is slow: named with piwiStep, drawn above the run's workers, and followed across runs."
lang: en-US
---

# Setup & teardown time

<Needs reporter />

A run's duration starts at its tests. What the config does before them (seeding a database, signing in, building) is
not in it, and Playwright reports nothing of it: a setup that went from ten seconds to a minute shows only in the CI
job's total. Piwi measures the config's `globalSetup` and `globalTeardown`, and the steps you name in them.

## Where it shows

- **The run's header** gives the three times in place of the run's duration: **Setup 5.6s · Tests 50s · Teardown 570ms**.
  The duration moves to its **Details**.
- **The run's [Timeline](./slow-tests#the-run-s-timeline)** draws a **Run** row above the workers: the setup, the tests
  as a whole, the teardown, and the end of the reporters listed before Piwi's. The named steps are under it, one below
  the other when they ran at the same time. Click a phase to zoom in on it: a long setup leaves its tests little room.
- **The project's Performance tab** draws a line for each in the [duration trends](./slow-tests#duration-trends), and
  the `get_performance_trend` [MCP tool](/reference/mcp-tools) returns them (`setupDuration`, `teardownDuration`).
- **The [Perfetto trace](./offline-export#perfetto-trace)** of a run has a thread for the phases and one for the steps.

<figure>
  <img src="/screenshots/run-phases.png" alt="A run's Timeline: a Run row above the workers with the global setup, the tests and the global teardown, and under it the steps that reset the database, seed the catalog and sign the users in">
  <figcaption>The Run row: most of the global setup goes into seeding the catalog.</figcaption>
</figure>

A sharded run has a setup and a teardown per shard, so a **Run** row per shard. The header and the trend give the
longest, since the shards go through theirs at the same time.

## What it takes

[`wrapConfig`](/guide/reporter) measures both. With [`createGlobalSetup`](/guide/reporter#global-setup-phase) alone,
Piwi measures the setup passed as its second argument and the teardown function that setup returns. With neither, the
named steps still show, without the setup and teardown around them.

## Name the steps

Call `piwiStep` from a global setup, a global teardown or another reporter. Its promise resolves to what the function
returns; a function that throws leaves its step failed, and the error goes on to Playwright:

```typescript
// global-setup.ts
import { piwiStep } from '@piwitests/reporter'

export default async function globalSetup() {
  await piwiStep('Seed the catalog', () => seedCatalog())
  await piwiStep('Sign in the test users', () => signIn())
}
```

For work measured elsewhere, pass its `duration` in milliseconds instead of a function. The step ends now, unless
`startedAt` (a `Date` or epoch milliseconds) says when it began; `status: 'failed'` marks one that failed:

```typescript
piwiStep('Build the app', { duration: 41_200 })
```

## Limits

- **In a test, a hook or a fixture**, `piwiStep` runs the function and records nothing: use Playwright's `test.step`.
- **A reporter listed after Piwi's** names the steps of its end too late: list Piwi last.
- **A step named before the run begins**, in the config file or in a reporter's constructor, is left out.
- **A step measured elsewhere** can begin before the run. The timeline leaves out one that ended more than 30 minutes
  before the run or began more than 30 minutes after it, as another machine's clock may say.
- **A setup or a teardown that is stopped**, by an error, <kbd>Ctrl</kbd>+<kbd>C</kbd> or `globalTimeout`, is shown as
  failed, up to the moment it stopped.
- **Starting and stopping a `webServer`** is not measured.
- **A run reported by `merge-reports`** has none of these times: other processes ran its setup.
- A run keeps its last 500 steps, each title cut to 200 characters, with what may be a secret hidden.
- A setup or a teardown under 10 ms is left out, unless it failed or a step ran in it.

## Try it in the demo

<DemoExamples />

## Related

- [Slow tests & wasted time](./slow-tests): where the time of the tests themselves goes
- [Reporter](/guide/reporter#global-setup-phase): how a run registers before its global setup
- [CPU, memory & disk](./cpu-memory-disk): what the run cost the machine
