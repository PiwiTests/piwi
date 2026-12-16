---
title: Tests panel in the desktop app
description: 'The Tests panel of the desktop app’s Runs window: a linked folder’s Playwright tests as a tree, searched and filtered by their last result, run once or each time a file they reach changes, last failures first.'
lang: en-US
---

# Tests panel in the desktop app

<Needs desktop />

The [Runs window](./desktop-runs-window) of the [desktop app](./desktop) has a **Tests** panel at its left: the tests
of a folder linked to a project, which it runs once, or again each time a file they reach changes.

## The tree

The panel lists the tests as the folder's own Playwright lists them: a spec file, then its describes, then its tests,
and a test's projects when it runs in several. With several folders linked, **Project** picks one; **List the tests
again** lists them anew. The search box takes the [test search](/reference/test-search) language (`file:`,
`describe:`, `tag:`, `browser:` for a project), and the result filter keeps the tests that failed, passed or have not
run in this window. A dot shows each test's last result here. With the app connected to a team instance and the
folder linked to a team project, as [Compare with team instance](./compare-with-team#setting-it-up) sets up, the
filter also keeps the tests whose last result failed there, or else that are flaky there, and a ring marks each, on
every project of the test. **List the tests again** asks the team instance again too.

**Run**, on a file, a describe or a test, runs it in the [Local runs tray](./local-runs-tray), as a run you start
there, its failures held. It runs in the projects the panel shows of it: when the search or the result filter leaves
out some of its tests' projects, in each project shown alone, and **Run on change** keeps it in those.

## Run on change

**Run on change** runs a node again each time its spec file, or a file the spec imports, changes: a relative import,
or a path alias of the `tsconfig.json` nearest the file, as Playwright reads it. A package from `node_modules` is not
followed. A changed file of the application, in the linked folder, runs each test under the node whose
[code reach](./code-reach) ran it, by itself, when your runs record code reach.

- **The last failures go first.** The tests a change runs go in turns, by the project's results, this app's and the
  team instance's: those whose last result failed, then those [flaky](./flaky-tests) among their last ten results, three times without retries, as
  **Verify ×3** does, then the rest. Each turn is a run of its own, one run at a time; a node holding one such test
  goes in that test's turn, whole.
- **Changes gather.** The changes of a moment are read together, and a change while a run goes on joins the turn
  waiting for its tests. A turn whose run no window starts waits for the next change.
- **During a run**, under the tree, says what such a change does: **Queue changes during a run** waits for the run's
  end; **Stop the run on a change** stops it, as its **Stop** does, once Playwright has loaded the config, and its
  tests still watched go again first in their turn, with the change's. The setting stays with the project after
  **Stop all**.
- **These runs hold no failures.** **Stop all**, under the tree, ends Run on change for the folder; it also ends when
  the app quits.

## Limits

- **The desktop app alone.** The editors, and `npx piwi runs` without the desktop app, open the Runs window without
  the Tests panel.
- **Run on change follows imports and code reach.** A change to a package, a fixture file the spec does not import,
  a file outside the linked folder, or an application file no recorded run reached does not run the tests again.
- **The order reads the results by test.** A test that failed in one project puts its node in the first turn in every
  project. The team instance answers its first 2,000 such tests; its answer, or its refusal, is kept two minutes, and
  a turn waits three seconds at most for it. A spec it stores under several folders is matched by its path alone. A
  flaky test whose three runs pass leaves the flaky turn once its flaky result is past its last ten.

## Related

- [Runs window in the desktop app](./desktop-runs-window): the workers of the run each node starts, live.
- [Local runs tray](./local-runs-tray): each run the app starts, its output, **Stop** and **Run again**.
- [Flaky tests & quarantine](./flaky-tests): how a test's history makes it flaky.
- [Code reach](./code-reach): which tests ran a file of the application.
