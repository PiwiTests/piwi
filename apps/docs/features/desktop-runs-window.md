---
title: Runs window in the desktop app
description: "The desktop app's Runs window: every worker of a Playwright run live as a tile, sized and paced to how it shows, one worker large with its controls, and the run's timeline of tests per worker."
lang: en-US
---

# Runs window in the desktop app

<Needs desktop fixtures />

The [desktop app](./desktop) shows a whole run in its Runs window: every worker's page live, side by side, and under
them the run's timeline. It opens as each run of tests you start in the [Local runs tray](./local-runs-tray) begins,
and **Runs window**, in the tray's head, opens it at any time. A run nobody attends, such as [Flake Lab](./flake-lab),
a bisect or a run with `--repeat-each`, does not open it.

## The tiles

Each worker is a tile, in the columns that show the tiles largest: its number, where it stands and its test, then its
page, the whole page fitted in the tile. A tile asks for 5 frames a second, at the size it takes on your screen, so a
small tile costs the run less than a large one; a tile scrolled out of sight gets no frames. The image dims while it
is not the page as it is now: between two tests, or across a step.

A click on a tile shows that worker large, as the tray shows a worker ([Desktop app runs](./desktop-runs)): its
controls, its page at 15 frames a second with its other pages to pin, and its layers. The other workers stay as small
tiles beside it, and **All workers** goes back to the grid. A test of the run that stops, at a breakpoint, a
`page.pause()` or a failure held at its line, shows its worker large while every worker shows as a tile.

## The timeline

Under the tiles, a row a worker and a bar a test, from its start to its end, or to now while it runs, in the color of
how it came out: passed, failed, flaky on a retry that passed, skipped, interrupted. Its tooltip names the test, its
project, its retry, how it came out and how long it took. A click on a row shows that worker large.

## The run shown

The window shows the newest run that goes on. While several go, **Run** picks the one shown. Once a run ended, the
window keeps it and its timeline, and says how it came out, until the next run begins. **Stop** stops the run shown as
the tray's **Stop** does. The window shows the runs of the app's own server: those the app starts, and the
[runs started in a terminal](./terminal-runs) that report to it.

## Settings

**Settings** set the frames a second of a tile and of the worker shown large, from 1 to 15, and whether the window
opens as each run begins. They apply at once, in every window of the app, and are kept for the next runs.

## Limits

- **The desktop app alone.** Piwi Picker's [Runs window](./runs-window), the editors and the team instance show one
  worker at a time.
- **Pages your reporter shows.** A spec without the capture fixtures shows no page in its tile, and a reporter older
  than the app's says to update it there.

## Related

- [Local runs tray](./local-runs-tray): each run the app starts, its output, **Stop** and **Run again**.
- [Desktop app runs](./desktop-runs): a worker's stops, its page and the code a stop makes.
- [Watch a local test](./watch-running-test): a test's page live in each of your tools.
