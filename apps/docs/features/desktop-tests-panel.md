---
title: Tests panel in the desktop app
description: 'The Tests panel of the desktop app’s Runs window: a linked folder’s Playwright tests as a tree under their folders, searched and filtered by their last result, run once or each time a file they reach changes, last failures first.'
lang: en-US
---

# Tests panel in the desktop app

<Needs desktop />

The [Runs window](./desktop-runs-window) of the [desktop app](./desktop) has a **Tests** panel at its left: the tests
of a folder linked to a project, which it runs once, or again each time a file they reach changes.

## The tree

The panel lists the tests as the folder's own Playwright lists them: the folders of their spec files, a spec, then its
describes, then its tests, and a test's projects when it runs in several. A folder holding one folder alone shows the
two as one row (`e2e/tests`). With several folders linked, **Project** picks one; **List the tests again** lists them
anew.

- **A click on a row folds or unfolds it**, and the arrow keys move through the tree, as the
  [keyboard shortcuts](/reference/keyboard-shortcuts#tests-panel) list. **Unfold all** and **Fold all** sit by the
  title. The panel keeps the rows left open for each project; a project shown the first time opens its folders.
- **A row's actions show under the pointer, on the row that holds the focus, and always on a touch screen**: **Open in
  the editor**, on any row but a folder, opens its spec at its line as the dashboard's file links do, then **Run on
  change** and **Run**. A right-click, or a long press, opens the same actions in a menu, with **Copy the title** on a
  test or a describe, **Copy the path** on any row but a folder, and, on a row with rows under it, unfolding or
  folding everything under it.
- **Each row says how it stands.** A dot shows a test's last result here and how long its last attempt took, its
  pauses left out; a spinner, a test a run of this window runs now, or a row holding one. Only the runs of the linked
  folder count, or of a folder in it or holding it: a run of another linked folder, or a job in a throwaway worktree
  (**Reproduce here**, a bisect step, a Flake Lab run), never marks this one's tests. A folder, a spec or a describe
  shows its worst result, its failed tests and how many tests it holds.
- **Drag the panel's edge to resize it**, or move it with the arrow keys once it has the focus; a double-click puts it
  back. In a narrow window the panel sits above the runs, and its bottom edge sets its height.

The search box takes the [test search](/reference/test-search) language (`file:`, `describe:`, `tag:`, `browser:` for
a project). The result chips keep the tests that failed, passed or have not run in this window, each counting the tests
the search keeps; a pressed chip pressed again shows every test. While the search or a chip leaves tests out, every row
is open but those you fold. With the app connected to a team instance and the folder linked to a team project, as
[Compare with team instance](./compare-with-team#setting-it-up) sets up, two more chips keep the tests whose last
result failed there, or that are flaky there, and a ring marks each, on every project of the test. **List the tests
again** asks the team instance again too.

**Run**, on a folder, a spec, a describe or a test, runs it in the [Local runs tray](./local-runs-tray), as a run you
start there, its failures held. It runs in the projects the panel shows of it: when the search or a chip leaves out
some of its tests' projects, in each project shown alone, and **Run on change** keeps it in those. **Run all** runs
every test of the folder; while the search or a chip leaves tests out, **Run shown** runs each folder, spec or
describe whose tests are all shown, and each other test shown. One run takes 500 cases at most, a case being a node
once for each project it runs in alone: run a folder or a search under it.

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

- **The desktop app alone.** The editors, and `npx @piwitests/reporter runs` without the desktop app, open the Runs window without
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
