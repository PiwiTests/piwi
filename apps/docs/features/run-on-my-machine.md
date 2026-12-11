---
title: Run on my machine
description: "Ask the desktop app or Piwi Runner on your own machine to run Playwright tests from the dashboard: who may ask, how an administrator turns it on, Connected apps, and why a requested run is yours alone."
lang: en-US
---

# Run on my machine

<Needs admin />

Run on my machine lets a signed-in person ask the desktop app or [Piwi Runner](./piwi-runner) on their own machine to
run tests they found on the dashboard; either one is enough. The instance carries the request; the app asks them before every run, in its own window, and runs the tests
in their own folder. The run it starts reports back to the instance as a **requested run**: theirs alone, and kept
out of everything the team sees.

## Experimental

**Experimental.** Run on my machine is off by default. The design is in the
[Run on my machine design record](https://github.com/PiwiTests/piwi/blob/main/proposals/run-on-my-machine.md).

## Turn it on

An administrator turns it on in **Settings → Capabilities → Off until turned on → Run on my machine → Turn on**, and
off the same way. It needs [sign-in](/operate/authentication) turned on: a request belongs to the person who made it,
so an instance without accounts refuses it. A project admin declines it for one project in **Project → Settings →
Capabilities**, which lists it while the instance has it on.

Turned off or declined, the instance refuses every request for that project, and a connected app receives none.

## Who may ask

- **Contributors and up** may ask (`run:request`), on the projects where they hold the role. A Contributor cannot
  submit a run with an API key, and need not: the app reports a requested run with a key for that one run.
- **Only a signed-in session** creates a request: never an API key, a CI job or an MCP client.
- **A request goes only to the person's own apps**, which take it only on projects where they may run tests.

## Connect the desktop app

In Piwi Desktop, open **Settings → Team instance**, enter the instance's address and click
**Connect**. The app opens the instance's page, which asks you to allow **Piwi Desktop** with the code the app shows.
The run dialog's **Open it in Piwi Desktop** link does the first step for you: it opens that page with the instance's
address filled in. The link connects nothing and carries no key; you still click **Connect**, and allow the app on the
instance's page.
Once allowed, the app keeps its key in the operating system's keychain (Keychain on macOS, Credential Manager on
Windows, the Secret Service on Linux), never in a file, and holds its connection to the instance open while it runs.
An app connects to one instance at a time. **Disconnect** removes the key from the keychain; the app stays listed in
the instance's Connected apps until you revoke it there. A key the instance revoked leaves the keychain too.

### On Linux, a keychain

On Linux the app keeps its key through the Secret Service, which the desktop session provides: GNOME Keyring on GNOME
and most other desktops, KWallet 5.97 or later on KDE, or KeePassXC with its Secret Service integration turned on. The
keyring must be unlocked, which logging in usually does; a locked one asks for its password when you connect. With no
provider running, as on a bare window manager or over SSH, **Connect** fails with "Could not keep the key" and the
keychain's error, and the app stays disconnected: start one of them, then connect again. A key kept by one provider
is not found by another.

Each project's folder is linked on this machine, per instance, when its first request asks, or beforehand on
**Settings → Team instance**, which lists them with **Unlink**. **Find it for me** looks where your runs came from, for the repository's clones and
in your code folders; a picked folder without the tests gets a better one offered.

## Ask for a run

The run button of a run (its failed tests, or all of them), an execution or a test (that test) lists your apps under
**Where** where the capability is on and you may ask: **Run on my machine**, or **Run on my machine or CI** with
[CI actions](./ci-actions). With an app picked, the dialog offers the run options of **Copy retry command**: headed,
trace, repeat each, workers and, when the tests ran in more than one, the Playwright project. A request holds at most
200 tests; a test with no recorded line is left out, and the dialog says how many.

## In the app

The request opens the desktop app's window, in front: the instance that asked, the project, the tests, the checks of
the linked folder, and the exact command. Nothing runs until you click **Run**:

- **The folder**: linked, with a Playwright config and `@playwright/test` installed, and every spec of the request
  inside it.
- **The browsers**: the folder's Playwright reads its config and says whether the browsers of the request's projects,
  and of the projects they depend on, are installed. A missing one names the command that installs it, such as
  `npx playwright install firefox`; run it in the folder, then click **Check again**. A project that runs a browser of
  the system (`channel: 'chrome'` or `'msedge'`) is not checked.
- **The commit**: the run's branch and commit against the folder's. On another commit, or with uncommitted changes, the
  tests are picked by their titles (`--grep`) rather than by their lines, which may have moved.
- **One run per folder**: while another run goes on in the folder, the request waits, and is checked again once it
  ends. A command takes at most 24,000 characters.
- **The [environment](./environments)** the request names, which an older app cannot apply, and the
  [run variables](./run-variables) of the project and the environment: listed among the checks; the command starts
  with them.

**Not now** declines it, or refuses it with the checks that failed, and the page says which. A request nobody answers
in the app within 10 minutes ends.

The app takes the command and a key for this one run from its own server, never from the page or the window. That key
starts one run within 30 minutes and nothing else. The run shows in the app's Local runs while it goes on.

## Follow and stop

Once sent, the dialog follows the request: waiting for your app, shown in the app, running, ended with its outcome,
and a link to its run. Until it ends, a row above the project's [runs](./ci-rerun#waiting-rows) shows it to you
alone. **Stop** ends it from the page: the app stops the run, or drops a request it has not run. **Run
again** sends the same tests with the same options. **Settings → Account → Your runs on my machine** lists your last 20
requests and their project, with **Stop** for one still going on. Quitting the app stops its requested runs. A run
that ends while the app's server restarts keeps its outcome. After a crash, the app ends the requests it lost:
unanswered ones are refused, runs end as errors.

## What leaves your machine

The run's results, as any run reports them: the tests, their steps, errors, attachments, traces and reports, sent to
the instance that asked and seen by you alone. For a requested run, the reporter sends no coverage, test manifest,
code reach or environment details, AI steps only replay, and the run stays out of the desktop app's own dashboard.

The app starts the run with `PIWI_REQUEST_INSTANCE`, the instance that asked, and `PIWI_REQUEST_TOKEN_FILE`, a file
only you can read that holds the key of that one run. The reporter and its workers send the run there with that key,
whatever server and credentials the config names. A file that is missing or holds no key turns the reporter off for
the run, and it says why; on macOS and Linux, so does a file others can read.

## Connected apps

**Settings → Account → Connected apps** lists the apps you connected from their own window: Piwi Picker, an editor, the
desktop app. Each shows when it connected and, for an app that runs tests, **Online now** while its connection is open
and it called the instance within the last two minutes, or else when it was last seen. **Revoke** disconnects one: the
instance closes the connection of an app that runs tests at once, and refuses its next call. An administrator sees the
same list for any user in **Settings → Users → API keys**. The keys these apps hold are not listed under API keys.

The instance sends a connected app each request as it is made, with the time it stops waiting, and the requests still
waiting each time the app connects again. When a waiting request is stopped, or another of your apps takes it, the
instance tells the others to drop it. An app can also ask for its requests instead, where a proxy cuts long connections.

## A requested run is yours alone

A requested run shows to the person who asked for it, and to nobody else:

- **Its own page** opens for you, and reads as not found for anyone else, as do its executions, attachments,
  traces and reports.
- **The test's recent executions** list it for you, marked **On your machine**. The test's pass rate, flaky score and
  history leave it out.
- **No list a project's members read** shows it: the project's runs, search, analytics, the MCP tools.
- **With sign-in turned off, or once its requester is deleted**, nobody sees it.

Run on a branch and a machine the team did not choose, it stays out of everything the team sees: no
failure clusters, flakiness, analytics or baselines; no notifications, pull-request comments or tracker writes; no
coverage, and it never sets the project's default branch. It is never kept forever: retention removes it, and you can
delete it yourself from its page.
Someone who holds `run:delete` on the project can delete it through the API without seeing it.

A [share link](./share-links) you make for one of its executions opens for whoever has the link, as any share link
does, so you can show a teammate what happened on your machine. It appears in the project's list of share links.

## Related

- [Desktop app](./desktop): the app that takes requests
- [Desktop app runs](./desktop-runs): the runs the desktop app starts and how you follow them
- [Share links](./share-links): showing one execution to someone without an account
