# Faster Playwright runs without a fork

- Status: accepted
- Date: 2026-11-15

## Context

A Playwright suite in CI pays on every test for defaults that only some tests need: a trace, a screenshot and a video
recorded for every test and thrown away when it passes, a new browser context per test, animations played at their
real speed, a backoff between the checks of every assertion, a sign-in through the form per test, and third-party
scripts that hold the `load` event. [Flashwright](https://github.com/xcodebeast/flashwright), an Apache-2.0 fork of
Playwright 1.64.1, changes several of these defaults inside Playwright and reports 3.5× on its benchmark. A fork means
leaving `@playwright/test`, its browsers and its upgrades.

The question was how much of that a package can reach on stock Playwright, what it costs in test isolation, and how to
tell a real gain from noise.

## Decision

1. **A package, not a fork.** `@piwitests/turbo` (MIT, released with the monorepo) wraps a config with
   `withOptimizations(config, options)` and gives tests a `test` from `@piwitests/turbo/test`. It contains no Playwright
   or Flashwright code; the techniques it takes from Flashwright are credited in its README.
2. **Presets first, levers second.** `safe` changes nothing a test observes and only lowers costs the config already
   has; `fast` adds reduced motion, instant animations and context reuse; `max` adds the experimental hooks but
   `keepStaticCache` and `skipStabilityWait`. The first is the hook whose mistake nothing reports: a response it keeps
   that should have been cleared reaches the next test as it was, which then runs on stale content without a sign of
   why, where the other hooks throw or only cost time. The second lost clicks on an element that moves as it appears,
   in 5 of 168 runs of one test, and left `max` on 2026-11-29. A project names either once its own pages fit its
   limits. An option named beside a
   preset wins, and one left `undefined` keeps the preset's value.
3. **Public levers**: `trace`, `lightTraces`, `failureScreenshots`, `videoOnRetry`, `reducedMotion`,
   `instantAnimations`, `reuseContext` and `compileCache`. `signIn` and `blockRequests` need the suite's own paths and
   URLs, so no preset sets them.
4. **Experimental hooks** wrap Playwright's server inside the test worker: `fastScreenshots`, `retryIntervals`,
   `failFast`, `skipStabilityWait`, `fastReset`, `fastStackTraces`, `screenshotMatches`, `keepStaticCache`,
   `earlyInjection`, `fastTraces` and `fastActions`. They install only on the Playwright versions they were tested
   with, check the shape of every internal they wrap, and throw instead of falling back.
5. **Context reuse is Playwright's own `reuseContext` plus a reset of what it leaves**: offline mode, extra headers,
   permissions, geolocation and Cache Storage. A pair of end-to-end tests per kind of state a test can leave checks the
   next test starts without it, under Playwright's reset and under `fastReset`. Reuse stays in `fast` although it costs
   a suite of very short tests; the docs say when to turn it off.
6. **A command for the start: `piwi-turbo`.** Playwright loads its own modules before it reads the config, so no
   config reaches the runner's start. `piwi-turbo` runs Playwright's CLI in its own process once it has set up Node's
   compile cache and a V8 code cache of Playwright's modules, written as each process exits so it holds the functions
   the run compiled, for the runner and the Node processes it forks. For `test`, it also starts a spare worker that
   loads Playwright's bundles while the runner starts and stands in for the first worker fork, unless the fork's
   options, the Node options, the folder, or a variable Node reads at start or Playwright read while the spare loaded
   have changed by then. The spare also launches the headless Chromium the last run's first worker launched from the
   folder, with the options it recorded when they hold no credential, and the worker's first launch takes it when it
   asks for the same options and the variables the browser reads are unchanged. It changes the command, not the
   config, so it sits outside the presets. With `--warm`
   first, a daemon keeps one such runner loaded between commands, prepared for the caller's terminal, and gives a
   `test` command to it only when the variables the runner read as it loaded, the folder it read and Node's start-up
   variables are the caller's, its terminal included; requests carry a token from a file only the user can read.
7. **Keep only what measures well.** Every lever was measured before it shipped, and what did not pay was removed
   rather than documented. The list below is the record of what was tried.

### How it was measured

- **The package's benchmark** (`packages/turbo/bench`) runs whole commands, interleaves the configurations in the
  rounds of a balanced Latin square, and compares each with a baseline round by round, with a bootstrap interval. It reports wall time, the CPU
  time of every process (Chromium included), peak memory (PSS), artifact size, and where the test time went. Its
  reference workload is an orders console with a slow API, third-party scripts, animations and a 1,200-row table,
  tested by 42 tests.
- **Piwi's own suite**: one CI shard (shard 1 of 5: 242 tests at first, 244 by the last series), run as its CI runs
  it, 4 or 5 runs per configuration, with a local change to its fixtures that was not committed: turbo's `test` under
  Piwi's capture fixtures.
- **Flashwright's benchmark suites** (generated workloads such as 15 trivial tests, TodoMVC, a shop with saved
  sign-in and a slow API, and an inventory page of about 8,500 elements), run with Flashwright's own harness from its
  repository and an adapter kept outside this repository: 5 or 6 interleaved runs per configuration, each reported as
  its median against stock Playwright. Below, "1.20× vs 1.01×" compares a change with the build before it, both
  against stock.
- **Profiles**, for what remained: V8 CPU profiles (`--cpu-prof`) of the runner and the worker, timestamped CDP logs
  (`DEBUG=pw:protocol`) and Chromium traces.

The review before the first release found two flaws in the package's benchmark. Its CPU column left out Chromium's
renderers: the browser process exits before its zygotes, which the kernel then hands to PID 1 with every renderer's
CPU, and the full reference run measured 37 s of the at least 85 s its processes used. And with an even number of
configurations, its rotating rounds never changed their order. The benchmark now runs the command under a subreaper
and follows a balanced Latin square; the reference-workload figures below were measured again with it, but for the
one noted. On Piwi's suite only `max` as a whole was measured again (below): the earlier series' CPU figures are left
out.

### What shipped, and what it measured

| Lever | Measured |
|---|---|
| `signIn`, `blockRequests` | Reference workload: each took a run from 81 s to 48 s, measured before the benchmark's fixes. With trace `retain-on-failure`, reduced motion and four workers (`tuned`): 80 s to 16 s, CPU 84 s to 30 s, peak memory +39%. |
| `reducedMotion` | Reference workload: −3.9% wall, −46% CPU, −76% artifacts. |
| `lightTraces` | Reference workload, which traces every test: −3.0% wall, −46% CPU, −97% artifacts. |
| `trace: 'on-first-retry'`, `failureScreenshots` | Piwi's suite, measured before the benchmark's fixes: −13% wall with reduced motion, then −5% with failure screenshots. |
| Presets `safe`, `fast` | Reference workload against an unoptimized setup: −4.3% wall and −6.9% CPU; −5.8% and −53%. |
| `compileCache` | A single-test run started about 55 ms sooner with the cache set from the config, and 143 ms with `NODE_COMPILE_CACHE` set in the environment, which also reaches the runner. |
| `piwi-turbo`, caches | Flashwright's suites with `max`, one worker, median of 5 runs (6 for one test) whose first starts with an empty cache: one trivial test 1,179 to 902 ms, 15 trivial tests 1,792 to 1,470, TodoMVC 4,458 to 4,296, Shop 6,431 to 6,086, Inventory 12,180 to 11,798. |
| `piwi-turbo`, spare worker | The same runs, against the caches alone: 902 to 722 ms, 1,470 to 1,307, 4,296 to 4,128, 6,086 to 5,865; Inventory unchanged (11,798 and 11,805). On a one-test run with a page, outside the harness (10 rounds): 1,295 ms stock, 907 with the caches, 651 with the spare. |
| `piwi-turbo`, early browser | One test that opens a page, `max`, 8 alternating runs: 600 to 542 ms; with `--warm` after a 1.5 s pause, 352 to 307 ms. A fresh process launches the headless shell in 40 to 48 ms, and creates its first context and page in 35 to 126 ms, which the early browser leaves to the test. |
| `screenshotMatches` | A passing `toHaveScreenshot` of a 1280×720 page spent about 40 ms of its 81 ms decoding the capture and the baseline. Median of 15 assertions: 81 ms stock, 88 ms with `fastScreenshots`, 39.5 ms with `screenshotMatches` (the stock capture has the baseline's bytes), 33.5 ms with both once the store knows the capture; on a page of gradients, 132, 101.5, 82 and 35 ms. Flashwright's screenshot suite, 15 tests against one baseline: `max` 3,658 ms without it and 3,019 ms with it (stock 4,611, 5 runs). |
| `keepStaticCache` | Piwi's own dashboard, built for production (a 490 KB entry script, 283 static responses on its home page, two public logos with a `Last-Modified` date only, requested with its cookie), 11 tests that each load its home page with a reused context: median page load 404–450 ms with Playwright's reset and 328–342 ms with the hook, over four rounds. A rule that took a cookie on the request as a sign of content tied to the user kept nothing there: the logos cleared the cache every time. |
| `piwi-turbo --warm` | The prototype, on Flashwright's suites with `max` after an untimed pause of 1.5 s before each run (5 runs, 6 for one test): one test 776 ms without it and 485 ms with it (stock 1,333, Flashwright 438); 15 trivial tests 1,460 and 1,119; on the app suites the saving, about 200 to 300 ms per command, was within run-to-run noise. As shipped, one test after the same pause (median of 8): 539 and 212 ms, and 773 and 431 ms for a test that opens a page. |
| `retryIntervals` | Reference workload: −6.0% wall, lower in all five rounds, for +3.2% CPU. |
| `fastScreenshots` | Flashwright's screenshot suite: `max` 1.34× against 1.14× without it. No measurable change on the reference workload, where screenshots are 2% of the test time. |
| `failFast` | Reference workload, red run of six failing assertions: −22% (25.2 s to 19.6 s), with the same failures and no false one. |
| `skipStabilityWait` | One worker: TodoMVC 1.11× vs 1.03×, Shop 1.20× vs 1.10×, Inventory 1.06× vs 0.99×. It lost a click on a button of a dialog that slides in, in 5 of 168 runs of one test of the shop suite (below). |
| `fastReset` | noop 0.93× vs 0.83×, TodoMVC 1.41× vs 1.21×, Shop 1.28× vs 1.27×. |
| `fastStackTraces` | noop 1.04× vs 0.96×, TodoMVC 1.37× vs 1.30×, Shop 1.28× vs 1.29×. The server's stack at each evaluation left out, on top: TodoMVC 5,082 to 4,761 ms, SVGOMG 2,128 to 2,044 ms (5 runs each). The errors prepared for each call's timeout (two a call, for the instrumentation before and after it, and a third for a call with a timeout) and each command's failure, on Playwright 1.65.1: a profile of a test of 3,600 fills, clicks and assertions gave 370 ms to the commands' errors, of 6.2 s not spent waiting for the browser; on TodoMVC they were under 1% of a run. A command's error keeps one frame, without which Playwright leaves its message out of its stack: 40 frames deep under an async chain, making one took 2.8 µs, against 1.4 µs with no frame and 20 µs with 200. Each part alone, on and off in alternation over 30 rounds of 150 `locator.isVisible()` calls, two runs: 1.2 and 2.5% less time per call for the commands, 0.6 and 4.9% for the timeouts, within the 5% the same call varies by from run to run; nothing measurable on a fill. |
| `fastReset`, the tab's second reset left out | On Flashwright's TodoMVC, Playwright's reset of a reused context took 31 ms, 17 of them in the tab's own reset: a second load of `about:blank`, then the viewport and media applied again, then the mouse moved away. Without the first two when the test changed neither, left no fake clock or WebAuthn credentials installed (their scripts leave the context only after its reset loaded `about:blank`, so that document still runs them), and the next test asks for the same context options: 14 ms, and the suite (one worker, 5 runs, `max`) 4,285 to 4,148 ms. |
| `earlyInjection` | Same app, one tab: the first fill after a navigation took 25 ms and the next 6 ms, the difference being Playwright creating its injected script in the document's utility world. Created as soon as the document's utility context exists: 9 to 11 ms, with the navigation 2 to 8 ms longer. TodoMVC (as above) 4,148 to 3,860 ms. |
| `fastTraces` | TodoMVC with `trace: 'retain-on-failure'` and no retries, so every test records: 6,030 to 5,303 ms (5 runs, `max`). The DOM snapshot after each call, and before most, left in flight, on top: 5,000 to 4,617 ms, and SVGOMG traced the same way 2,240 to 2,104 ms (5 runs each). |
| `fastActions` | Per action on a static page, on Playwright 1.65.1 without the wait for a still element, as with `skipStabilityWait` (median of 100 actions, three rounds): a fill 3.19 to 2.78 ms (8 commands to 5), a click 5.17 to 4.41 ms (17 to 14); Flashwright 2.58 and 3.63 ms. A suite of 15 tests of 40 fills, 40 clicks and 40 assertions each (one worker, 5 runs, `max`): 8,778 to 7,539 ms (stock 23,062, Flashwright 6,037). TodoMVC: 3,349 to 3,109 ms (stock 6,315, Flashwright 2,265). SVGOMG, which makes few actions: 1,542 and 1,531 ms. An action that waits for an element sends the command that reads the lookup behind each of its lookups, one more than stock for each that finds nothing: a click on an element that appeared after 700 ms made five such lookups and sent 2 commands more than stock. |
| Per-test calls on a reused context (below) | `max`: noop 1.20× vs 1.01×, TodoMVC 1.44× vs 1.38×, Shop 1.32× vs 1.29×. |
| Context reuse in `fast` | TodoMVC 1.16× vs 0.99×, Shop 1.12× vs 1.07×, Inventory 1.02× vs 1.03×, trivial tests 0.91× vs 0.95×. |

The per-test calls came out of the profiles. Instant animations opened a CDP session on the kept tab for every test
with the Animation domain on; a reused context's sessions stay attached between tests, so they piled up, each
receiving every animation event. The rate is now set once per tab, with the domain off, through a session that stays
attached for the tab's life (a detach resets the rate). `fastReset` skips Playwright's mouse move away from a tab no
pointer acted in, a move that waits for the next frame.
`fastStackTraces` came from the same profiles: Playwright captures a 50-frame stack on every API call, and
source-map-support cloned and looked up a source map for every frame, those of Node and `node_modules` included. A
later profile of the test worker on TodoMVC found it waiting on the browser 63% of the time, and most stacks formatted
coming from the server: each evaluation in a page races its context's destruction, and the race formats a stack of the
server's frames (7 to 20 of them) through source-map-support as it starts, about five per API call. The client gives
an error that reaches the test the test's own frames, so that stack is left out where the other hooks already reach
Playwright's server classes.

As merged, after the review's fixes, each against stock on Flashwright's suites (5 runs):

| Suite | `max` | `max` without `fastReset` | `fast` | `fast` without reuse |
|---|---:|---:|---:|---:|
| 15 trivial tests | 1.14× | 1.02× | 0.91× | 0.95× |
| TodoMVC | 1.52× | 1.38× | 1.16× | 0.99× |
| Shop | 1.36× | 1.32× | 1.12× | 1.07× |
| Inventory | 1.10× | 1.07× | 1.02× | 1.03× |

On Piwi's own suite, as merged: one CI shard of 244 tests with its CI settings (two workers, the built server, two
retries), 5 interleaved rounds, each change the median of the per-round ratios against stock. `max` here included
`keepStaticCache`:

| | stock | `max` | `max` through `piwi-turbo` |
|---|---:|---:|---:|
| Wall time | 178 s | 137 s (−29%) | 126 s (−30%) |
| CPU time, every process | 518 s | 359 s (−32%) | 350 s (−33%) |
| Peak memory (PSS) | 3.2 GB | 5.6 GB (+79%) | 6.3 GB (+92%) |
| Flaky tests, over 5 runs | 0 | 3 | 1 |

Summed across the workers, navigation went from 121 s to 65 s, actions from 102 s to 74 s and the creation of browser
contexts from 6.8 s to 0.3 s. `piwi-turbo`'s saving, about half a second per process start, is within the noise of a
two-minute run: most of the 11 s between the two `max` medians is their flaky runs, each of which waited out a 30 s
assertion. The four flaky results were one test, which failed its first attempt in 4 of the 10 `max` runs and in none
of stock's: its page asked for a branch's newest coverage in the second between the server marking the branch's
earlier commit superseded and storing the newer commit's totals (issue #1464). A reused context with its static assets
cached loads the page fast enough to land in that window; a new context did not. At the run's peak, sampled by
process, the two Chromium renderers held 3.3 GB: with a reused context, each worker keeps one page, and so one
renderer, for the whole run. What `piwi-turbo` adds to the peak was not broken down.

Measured again on 2026-11-28, once `keepStaticCache` had left `max` and main had moved to Playwright 1.65.1: the same
shard, by then 258 tests, 3 interleaved rounds, with `fast` beside `max` to tell the hooks from the levers:

| | stock | `fast` | `max` |
|---|---:|---:|---:|
| Wall time | 177 s | 160 s (−10%) | 259 s (+46%) |
| CPU time, every process | 510 s | 464 s (−10%) | 456 s (−11%) |
| Peak memory (PSS) | 3.8 GB | 5.2 GB (+36%) | 5.2 GB (+36%) |
| Tests failing their first attempt, over 3 runs | 0 | 0 | 3 |

In each of its three rounds `max` failed one test's first attempt, which waited out the test's 120 s timeout and passed
on retry. Two further runs of `max` passed, in 149 s and 159 s; in the second, on the benchmark's harness, the test time
summed across the workers was 295 s against 296 s for `fast`. On this suite the hooks add nothing measurable to `fast`.
Navigation, its largest category (118 s of 329 s), moved with neither preset (116 s and 115 s), where the earlier `max`,
with `keepStaticCache`, had taken it from 121 s to 65 s: most of the earlier gain was the kept cache's. The hooks do
what they measure per call (through the suite's own fixtures, a click took 34 ms with `fast` and 8.4 ms with `max`, the
wait for a still element gone), but the suite's time is its app's. The docs name `fast` as the preset to start from on
such a suite.

The failing test is always the same, at the same step: `dashboards.spec.ts` clicks a row's menu button and no menu item
appears. It failed in 3 of 5 runs of the shard with `max` and in none of 6 with stock or `fast`; alone, repeated 24
times, and with the spec files before it, it passed with `max`. A probe in the page, run on the shard, showed a race in
the test: the list is server-rendered, and the test clicked the button with no wait for hydration. On four failing
attempts the click reached the page 108 to 134 ms after its `load` event, while Nuxt was hydrating, which ended 390
and 510 ms after `load` in the two attempts that recorded it. Stock and `fast` have the same race and win it by 10 to
93 ms (four runs): their click reached the page 344 to 446 ms after `load`. In the `fast` run whose calls were logged,
it waited 220 ms behind the ARIA snapshot that Piwi's capture fixtures take of the row; in the `max` run, the click
was sent 43 ms after it started, ahead of that snapshot. No single hook is behind it:
without `skipStabilityWait`, and without `earlyInjection`, the attempt failed the same way. The test now waits for
hydration, and two runs of the shard with `max` passed, the click after it in both.

Flashwright's whole matrix on the same day, on a 4-CPU machine: stock, `max` through `piwi-turbo`, and Flashwright
1.64.1-flashwright.12, stock and turbo on Playwright 1.65.1, 5 alternating runs each, one worker unless said:

| Scenario | Stock | turbo `max` | Flashwright |
|---|---:|---:|---:|
| todomvc | 7,499 ms | 4,246 ms (1.77×) | 3,196 ms (2.35×) |
| todomvc, 4 workers | 3,887 ms | 2,559 ms (1.52×) | 1,989 ms (1.95×) |
| svgomg | 3,018 ms | 1,845 ms (1.64×) | 1,522 ms (1.98×) |
| svgomg, 4 workers | 2,228 ms | 1,727 ms (1.29×) | 1,374 ms (1.62×) |
| shop | 8,662 ms | 5,761 ms (1.50×) | 4,367 ms (1.98×) |
| shop, 4 workers | 4,250 ms | 3,187 ms (1.33×) | 2,305 ms (1.84×) |
| inventory | 11,647 ms | 11,091 ms (1.05×) | 6,184 ms (1.88×) |
| inventory, 4 workers | 5,250 ms | 4,761 ms (1.10×) | 2,941 ms (1.79×) |
| noop | 2,049 ms | 1,345 ms (1.52×) | 884 ms (2.32×) |
| interaction | 2,875 ms | 1,565 ms (1.84×) | 1,116 ms (2.58×) |
| assertion | 2,456 ms | 1,676 ms (1.47×) | 1,056 ms (2.33×) |
| navigation | 2,636 ms | 1,643 ms (1.60×) | 1,126 ms (2.34×) |
| setup | 2,556 ms | 1,443 ms (1.77×) | 941 ms (2.72×) |
| backend | 3,714 ms | 2,290 ms (1.62×) | 1,673 ms (2.22×) |
| failure | 6,079 ms | 2,130 ms (2.85×) | 2,319 ms (2.62×) |
| broken | 6,715 ms | 4,198 ms (1.60×) | 2,340 ms (2.87×) |
| screenshot | 4,347 ms | 2,038 ms (2.13×) | 1,877 ms (2.32×) |
| capture | 3,729 ms | 2,144 ms (1.74×) | 1,819 ms (2.05×) |

One `max` run of the shop suite at four workers failed a test, which Flashwright's and stock's runs did not: a click
on a button of a dialog that slides in 20 px as it opens. The button was pressed where it stood and released 5 ms
later, once the dialog had moved, beside it: the page got a click on the dialog, not on the button. The test failed
in 5 of 168 runs with `max` and in none of 96 with `skipStabilityWait` off, the wait that hook leaves out being the
one that lets the dialog arrive.

`skipStabilityWait` left `max` for it, and the matrix was run again the next day, when the machine ran every engine
slower (stock's TodoMVC 7,911 ms against 7,499): no run of `max` failed, and its geometric mean over the 18 cells is
1.58× stock, against 1.59× with the hook the day before and 2.32× for Flashwright. The cells made of clicks lost the
most (interaction 1.84× to 1.49×, shop 1.50× to 1.36×), and the others moved within what the same cell varies by
between the two days, as Flashwright's did (2.18× to 2.32× overall):

| Scenario | `max` with `skipStabilityWait`, 11-28 | `max`, 11-29 | Flashwright, 11-29 |
|---|---:|---:|---:|
| todomvc | 1.77× | 1.74× | 2.86× |
| todomvc, 4 workers | 1.52× | 1.48× | 2.03× |
| svgomg | 1.64× | 1.57× | 2.20× |
| svgomg, 4 workers | 1.29× | 1.35× | 1.81× |
| shop | 1.50× | 1.36× | 2.02× |
| shop, 4 workers | 1.33× | 1.34× | 1.89× |
| inventory | 1.05× | 1.08× | 1.99× |
| inventory, 4 workers | 1.10× | 1.12× | 1.85× |
| noop | 1.52× | 1.64× | 2.49× |
| interaction | 1.84× | 1.49× | 2.69× |
| assertion | 1.47× | 1.66× | 2.19× |
| navigation | 1.60× | 1.55× | 2.53× |
| setup | 1.77× | 1.80× | 2.71× |
| backend | 1.62× | 1.55× | 2.60× |
| failure | 2.85× | 2.69× | 2.56× |
| broken | 1.60× | 1.52× | 3.09× |
| screenshot | 2.13× | 2.35× | 2.46× |
| capture | 1.74× | 1.86× | 2.36× |

The same day, the presets on the four suites of the package's README, without `piwi-turbo` (one worker, 5 alternating
runs, Playwright 1.65.1), each against stock: `fast` 0.89×, 1.20×, 1.14× and 0.99× on the 15 trivial tests, TodoMVC,
Shop and Inventory, and `max` 1.16×, 1.54×, 1.28× and 1.04×.

Where the rest of an action's time goes, measured after `fastActions` on the same machine: one raw `Runtime.evaluate`
round trip with Chromium takes 0.19 ms and `Input.insertText` 0.4 ms, where `page.evaluate(() => 1)` takes 0.59 ms,
`locator.isVisible()` 0.87 ms and a fill 2.8 ms. A fill's three remaining round trips are about a third of it; the rest
is Playwright's own work in Node and in the page, which no other way of sending commands removes. A browser started with
`--single-process`, with no process hop per command, was no faster (a fill 3.21 against 2.43 ms). A passing assertion is
one command on stock Playwright as on Flashwright, and one that waits is polled at `retryIntervals`: nothing was left to
take there. A mouse move is answered at the browser's next frame, 16.7 ms, which bounds a hover whatever is sent.

### Tried and dropped

- **A new tab for each test in place of the reset of the old one**, as Flashwright's recycled context does: the reset
  took 27 ms, but the next navigation 82 to 90 ms instead of 30, in a renderer that had compiled nothing yet.
- **The injected script created early in both worlds**: the navigation took 13 ms longer than with the utility world
  alone, for no shorter first call; the main world is not where actions and assertions run. Running one selector query
  as well, to compile the paths an action takes, changed nothing measurable.
- **Chromium's protocol pipe in CBOR** (`--remote-debugging-pipe=cbor`), with a codec of its own: five fills and
  presses on TodoMVC took 77 ms in place of 80.5, navigations and evaluations no measurable time less. Not worth a
  protocol codec to maintain.
- **Native code** (Rust, Go, or TypeScript compiled ahead of time) for Playwright's Node side: the test worker waited
  on the browser 63% of a profiled TodoMVC run, and what it ran was protocol dispatch, JSON and stack formatting,
  which the hooks above already cut where a test cannot tell. Not pursued.
- **Loading the next test's page before it starts**, as Flashwright's `preloadPages` does, prototyped outside the
  package: two kept contexts take turns, the idle one reset with Playwright's own reset while the other runs a test,
  then sent to the URL the previous test opened first, and the next test's first `goto` to that URL takes the loaded
  page. TodoMVC at one worker (5 interleaved runs): 4,538 ms with reuse, 4,302 ms with the preload, 22 of 24 tests
  taking it; Flashwright's preload, on the same runs, 3,636 to 3,022 ms. The reset and first navigation went from
  1,819 to 742 ms over the suite, but the test bodies from 1,645 to 2,973 ms, the background reset and load
  competing with the running test for the CPU; one context per test, created while the test before ran, took
  longer still (a new context loads the app in a cold renderer). A version that keeps a test's semantics would also
  have to discard the page when the test calls anything before its first navigation, undo what the early load
  stored, and hide its network and console events. Not shipped.

- **Differential DOM snapshots in traces**, from a fork of Playwright, shipped for a while as a vendored Apache-2.0
  script: no clear difference on the reference workload (+0.8%) or on Piwi's suite (−2.5% wall, interval −8.5% to
  +3.7%). Removed with the script and its license files.
- **Blocking images, fonts and media by resource type**: +12% CPU. Removed; blocking third-party URLs stays.
- **Running the longest test files first**: at four workers, Inventory 1.02× against 0.91× in one run and no change on
  TodoMVC, Shop and SVGOMG. The same build without it measured 0.91× and 1.02× on Inventory in two runs, so the one
  gain sits inside that spread. Not shipped.
- **`fastReset` that closes the tab after each test**: TodoMVC 1.14× against 1.29× with Playwright's reset. A new page
  per test costs most of what reuse saves.
- **`fastReset` that clears storage through CDP while the test's page is still loaded**: one TodoMVC test failed in 1
  of 6 runs, because the app saved to storage after the clear. `DOMStorage.clear` cannot reach session storage without
  a frame of its origin ("Frame not found").
- **`fastReset` that moves the tab to `about:blank` before clearing**: correct, but Playwright's reset navigates there
  again, and the gain was gone (noop 0.93× against 0.95×, TodoMVC 1.31× against 1.33×).
- **`fastReset` that seals the storage of the frames still on the visited origins before Playwright's reset** (clears
  their session storage and stops their writes), clears the rest in the reset's storage step, and hands a test that
  left an origin to Playwright's reset: it measured noop 0.93× against 0.83×, TodoMVC 1.41× against 1.21×. Review
  found that `Storage.clearDataForOrigin` with `local_storage` clears the tab's session storage too, also for an origin
  it left. The merged version clears everything in the reset's storage step, after its navigation, with no seal and no
  fallback.
- **Keeping `failFast`'s page script in a reused context for its life**: two round trips a test fewer, but a later test
  without `failFast` kept the wrapped timers and requests. Added for each test again.
- **Clearing Cache Storage as a test ends**: the test's page, or a service worker caching what Playwright's reset
  loaded, could write to it again before the next test, and a test that closed its last page left no page to clear it
  from. It is cleared as the next test starts, after Playwright's reset.
- **Skipping the page reset's second navigation to `about:blank`**: about 1.5 ms per test. The context reset navigates
  before it uninstalls a test's fake clock, whose init script then runs in that first `about:blank` document, which a
  next test that calls `setContent` without navigating would use. Not done.
- **Launch flags against the reset's mouse move** (`--disable-frame-rate-limit`, `--disable-gpu-vsync`): a move on
  `about:blank` takes one frame, 16.7 ms median, with or without them in headless Chromium, which has no switch left
  for frame-aligned mouse input.
- **A context pool**, in place of context reuse: while a test runs, the worker creates the context and page of the
  next test out of sight of Playwright's artifacts recorder, and hands them out as the next test starts, so every test
  still gets a new context with no reset. Traces, failure screenshots and isolation came out right. Against stock, on
  Flashwright's suites (5 runs): `fast` 1.14× with the pool against 1.00× with reuse on 15 trivial tests, 1.15×
  against 1.09× on the shop, but 1.05× against 1.18× on TodoMVC and 1.02× against 1.07× on the inventory page; `max`
  with the pool came out lower on three suites of four (TodoMVC 1.18× against 1.56×). Not profiled; the likely causes
  are that a new context loads the app again in a new renderer each test, where a reused tab keeps it, and that
  creating the next context competes with the running test for the CPU. Not shipped.
- **Clearing Cache Storage from a document of each origin** instead of through a CDP session: no measurable change on
  four suites (noop 0.89× vs 0.90×, TodoMVC 1.18× vs 1.16×, Shop 1.07× vs 1.08×, Inventory 0.95× vs 0.94×).
  Reverted to the simpler CDP session.

- **The workers' code cache switched on from the config**, which would have kept `playwright test` as the command:
  one trivial test 1,296 against 1,234 ms with `max` alone, 15 trivial tests 1,809 against 1,871. No measurable
  change: the saving is in the runner, which loads Playwright before any config.
- **A cheaper end of run for the HTML reporter**: it reads, hashes and copies every attachment, and copies the trace
  viewer, as the run ends. That took 82 ms of a 17 s run of the reference workload with a trace of every test (42
  traces, a 9.1 MB report), and 13 ms (46 ms with a trace) of a one-test run. Not worth a hook.
- **Returning before the teardown**: a one-test run spends about 65 ms between its last test's end and its exit. Most
  of it, about 52 ms, is Playwright stopping its workers, which it does before the reporters end and print the
  summary; a command that returned sooner would leave the summary out. What follows the reporters is about 13 ms.
- **`keepStaticCache` judging from Playwright's responses alone**: a request the page made just as its test ended could
  leave its response in the cache. One still in flight at the reset was never judged; and one the page started while the
  reset navigated it to `about:blank` was answered and cached by the browser, but its document, being replaced, never
  announced it, so Playwright never reported it (only the browser's `Network.requestWillBeSentExtraInfo` and
  `responseReceivedExtraInfo` carried it). The isolation pair for a response arriving 20 ms after its test failed in 12
  of 45 runs in a tight loop. A first fix also cleared the cache for a request not finished and one announced only by
  those events, on the tab's session alone; a review then found a fetch aborted as its headers arrived still cached
  unseen, while an open `EventSource`, an unread body and every request of a worker (announced on the worker's session)
  cleared the cache at each reset. A second review found three more gaps: a favicon was recognized by its last URL, so
  one that redirected to an icon elsewhere was kept unseen (Playwright reports no event for a favicon, whatever its
  hops); a service worker's sessions went unwatched; and no isolation pair held the check for a request still waiting. A
  third found that a favicon still loading at the reset was judged by no rule, since Playwright reports no request for
  it, and that a favicon's hops were judged with the method of the hop that named it, so a favicon posted to and
  redirected to a reusable GET was kept. The reset now clears the cache for a request still waiting for its response;
  for a response the browser received over the network that no page, worker or service worker received, read from every
  session of Playwright's network managers; for a request any of whose URLs ends in `/favicon.ico` (Playwright reports
  no event from that hop on) until Chromium reports it finished or failed, and after when the browser could serve one of
  its hops again to any of the methods it used; and while a service worker runs whose network goes unwatched. Those
  events are Chromium's, so other browsers always clear. The rules for a request still waiting, for favicons and for an
  unwatched service worker each have an isolation pair that fails without them. TodoMVC, whose assets are small, gains
  nothing from the hook: 3,968 ms with `max` alone and 4,042 ms with the hook named (5 interleaved runs, within their
  spread of 3,968 to 4,400 ms). A request a document starts in `pagehide`, `unload` or `visibilitychange` as the reset
  replaces it shows in none of those events, and its response, still being written when Playwright's reset clears the
  cache, is dropped by that clear and kept without it. That case stays a documented limit of the hook, and the reason
  `max` leaves it out.
- **`keepStaticCache` reading each response in the test's process**: a `response` listener on the context makes
  Playwright send every response of the run to the worker's client, 291 for one load of the dashboard, and that cost
  as much as the kept cache saved (median page load 412–486 ms with it, 424–472 ms without). The hook records the
  responses in Playwright's server instead.
- **Probing an element through `evaluateAll`**, in Piwi's capture fixtures: one locator resolution in place of the
  probe's own `locator.evaluate`, which takes 6–8 protocol commands. Locator healing cost 204 ms per test before and
  208 ms after, over three rounds of the reporter's capture benchmark alternating the two builds: the test does not
  wait on those commands.
- **A larger young generation** (`--max-semi-space-size=64`) for the runner and its workers: single-test runs came out
  slower.
- **A split of the shards by duration**, in turbo: Playwright splits a sharded suite by test count, and on Piwi's
  own suite split in five the shards took 193, 184, 251, 185 and 160 s (2026-11-28, one run of each split). With
  Playwright's shard weights set from the test time each shard recorded, they took 202, 215, 197, 184 and 183 s; with
  whole spec files spread by their recorded test time, the longest first, each shard run from a `--test-list` file,
  184, 193, 193, 182 and 194 s: the slowest 23% shorter. Not built in turbo: the reporter's `balanceShards` splits by
  the durations the dashboard recorded, keeping together the tests that share a lock, a serial describe or a file that
  is not fully parallel, and the guide links it. A suite that reports to no dashboard, as Piwi's own E2E job, has no
  such split.

## Consequences

- **The hooks tie the package to the Playwright versions they were tested with** (1.64.1 and 1.65.1). A new version
  needs the hooks' end-to-end suite and the benchmark before it joins `TESTED_VERSIONS`; `PIWI_TURBO_ALLOW_UNTESTED=1`
  lets a user try one. The first update, to 1.65.1, changed no internal a hook wraps but one event a hook relied on:
  Playwright now reports a request as failed once its document is gone, so a keepalive request still on its way no
  longer counted as waiting for `keepStaticCache`, and its isolation pair failed. The hook reads the requests still
  pending from Chromium's own events instead. The other 246 tests of the suite passed unchanged.
- **Context reuse widens what a test can leak to the next one.** The isolation pairs cover storage of every kind,
  Cache Storage a page or a service worker writes after the test, permissions, headers, offline mode, HTTP
  credentials, routes, init scripts, bindings, CDP sessions and what they emulate, the clock, the viewport, media,
  pages, service workers, hover state and animation speed; a new kind of state needs a new pair. The browser keeps the
  HTTP credentials it sent to an origin for the context's life, and `fastReset` does not see mouse input a test sends
  through its own CDP session.
- **Context reuse trades memory for time.** Each worker keeps one page, and so one renderer, for the whole run: on
  Piwi's suite, whose pages are large, each grew to about 1.6 GB, and `max` raised the run's peak memory by 79%. A
  suite whose machines are short of memory turns `reuseContext` off.
- **`fast` is slower than stock on a suite of very short tests**, where Playwright's reset of a context (three
  navigations and a mouse move that waits for a frame) takes longer than a new context. Without the experimental hooks
  turbo cannot shorten that reset.
- **The gap to Flashwright narrows on short runs only.** Flashwright measured 1.8× to 3× stock on its suites here,
  turbo's `max` 1.1× to 1.5×. Per run of 15 trivial tests, most of the remaining CPU difference was Node loading
  Playwright's bundles: 409 against 189 ms in the runner and 283 against 138 ms in the worker. A package cannot change
  how Playwright is bundled; `piwi-turbo` caches the compiled bundles and loads the first worker's ahead. In the
  series that measured it (stock 2,074 ms for 15 trivial tests and 1,152 ms for one), it took `max` from 1.16× to 1.59×
  stock on the 15 tests and from 0.98× to 1.59× on one, where Flashwright measured 2.3× and 3.1×. Its saving is per
  command, so a long suite gains a few percent. Starting it through `npx` adds about 200 ms (`npx playwright
  --version` 770 to 932 ms against 564 to 690 ms with `node`, 3 runs each).
- **An early browser is used only when nothing it was launched with has changed**: the launch options, and the
  variables the browser reads (time zone, locale, home and temporary folders, display, fonts, proxies, certificates,
  paths) with every Playwright and Selenium variable but the runner's own (`PLAYWRIGHT_FORCE_TTY`, `PW_TEST_*`).
  Other variables are not compared, so a config that loads a `.env` file keeps the early browser; a variable the
  browser reads that the list misses reaches it with the value the spare started with. Its launch is not a step of the
  `browser` fixture, and a worker that never launches closes it after a minute. The record is read only from a cache
  folder no other user can write to, and removed when the first launch is one an early browser cannot stand in for or
  the worker launches nothing.
- **`piwi-turbo` helps only the runs that go through it**: IDE extensions and tools that start `playwright`
  themselves do not. The spare worker relies on Playwright's worker entry (`lib/worker/workerProcessEntry.js`), the
  options of its worker fork and the variables it adds (`PLAYWRIGHT_TEST`, `FORCE_COLOR`, `DEBUG_COLORS`); when one of
  them differs, Playwright forks as usual. The code cache replaces `Module.prototype._compile` for Playwright's own
  files, with a `require` built as Node builds it.
- **`failFast` sees only what its tracker counts**: requests, timers, frames, sockets, workers, channels, animations,
  media, and pending crypto, storage, decoding and WebAssembly work in every page of the context. It must stay off for
  a test that changes the page from its own Node code while an assertion waits, or a page that waits on another
  browser context or a prompt. The hooks gain little on a suite whose time is mostly waiting on its API.
- **`earlyInjection` creates the injected script before the page's own scripts run**: its listeners on the window come
  before the page's, which a page sees only when an action's hit-target check stops an event, and a document no call
  reaches pays for the script. A selector engine or test id attribute registered after the navigation and before the
  first call gets a new script at that call, as Playwright creates it then.
- **`fastTraces` keeps a trace's snapshots in the page's order, not across pages**: a deferred snapshot's request
  reaches its page before the next call's on the same protocol session, and the calls that reach a page another way
  wait for it. A call on another page of the trace, such as a popup that changes its opener, is not ordered with it.
  A snapshot still in flight after 3 s, the time Playwright gives one, no longer holds any call.
- **`fastStackTraces` leaves Playwright's internal frames out of the server's own errors**: a race's, a call's timeout
  and, on Chromium, a failed command's, which keeps one. The test's error reads the same, but a trace and Playwright's
  debug log show the server's error with its message and without them, and code that captures stacks while a race, a
  call or a command starts (an `async_hooks` init callback, a promise library with long stack traces) gets none for
  that moment, one frame for a command. The task a call runs captures its own stacks as
  stock: the limit is back before it starts. Where Playwright shows its internal frames (`PWDEBUGIMPL`, its own tests),
  all three keep their stack.
- **`fastTraces`' script bodies part retires at Playwright 1.66**: Playwright itself stops fetching the bodies of
  the scripts a trace omits from 1.66 (microsoft/playwright#44078). When 1.66 joins the tested versions, the hook's
  shape check fails on the changed recorder, and that part is removed rather than adapted.
- **`failureScreenshots` applies to the tests on turbo's `test`**: a spec on `@playwright/test`'s keeps Playwright's
  capture, and Piwi's capture fixtures over turbo's `test` lose their screenshot of the page a failed test last acted
  on unless it is off.
- The benchmark lives in the repository, not in the npm package.
