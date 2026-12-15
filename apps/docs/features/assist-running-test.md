---
title: Assist a running test
description: "Send your clicks and keys to the page of a test running on your machine, from the desktop app, while the test goes on: one person at a time, shown to every viewer, the attempt kept out of flaky scores."
lang: en-US
---

# Assist a running test

<Needs desktop fixtures />

Some tests wait for a person while they run: a code sent to a phone, a captcha on a test server, a sign-in a test
account cannot script. **Assist** sends your clicks, the wheel and your keys on a watched worker's page to that page as
the test goes on, without stopping it. The test's own calls and your input play on the same page, so the `expect`
waiting for the code passes once you type it.

## Where it is

In the desktop app's [Local runs tray](./desktop-runs), once you [watch](./watch-running-test) a worker whose test
runs, and in its [Runs window](./desktop-runs-window) on a worker shown large, **Assist** shows in the head of its page, with `@piwitests/reporter` newer than 0.83.1. Pressed, the image takes
your input: a click on the image clicks the page at that point, and the keyboard goes to the page once a click took
it.

It goes to the page the test shows. A page you [pick](./watch-running-test#a-test-s-pages) in its place takes no
input, nor does an image of the page as it last showed.

## One person at a time

One person assists a test at a time. The tray says so under the worker's page (`You assist the test`), and the editor
service or the desktop app's server tells every tool that follows the run who assists it, so the tray reads
`Assisted by` and the tool's name when another one does. A stop the test comes to takes its own input through
[**Interact**](./watch-running-test#interact), and the running test takes yours again once the stop is answered.

## What ends it

**Assist** again, `Esc` on the image, watching the worker off, pinning another of its pages, or the test's end. What you hold down (a mouse button,
a key) is let go first, once the input sent before has reached the page. The next test of the worker is nobody's to
assist until someone presses **Assist** again.

## The assisted result

An attempt someone assisted carries a `piwi-assisted` annotation, on that attempt and on the retries after it. Its
result is kept with its status, and never reads as flaky, on the run's page or in the flaky scores: a pass after a
failed attempt someone helped says nothing of the test's own stability.

## A test that waits for you

A test can ask for a person, saying what they should do, through the `piwi` fixture of the
[capture fixtures](/guide/capture-fixtures):

```typescript
test("signs in with a code", async ({ page, piwi }) => {
  await page.getByRole("button", { name: "Send code" }).click();
  await piwi.waitForPerson("Type the code sent to the phone", { until: page.getByText("Signed in") });
});
```

The desktop app opens the [Runs window](./desktop-runs-window), or brings it forward, for a run started anywhere,
a terminal included. It shows that worker large, with the text and **Done**, its tile reads `Waits for you`, and the
app tells the system when its window is not in front. Assist it there, then let the
test go on. The wait ends once `until` shows, on **Done**, or at its `timeout` (10 minutes unless given, `0` for none),
which fails the test. It is a step named by its text, and its time does not count against the test's timeout.

Where nobody can answer, it fails the test at once with its text: in CI, and where no Runs window shows the wait (a
run of an editor's test runner, an unattended run, the desktop app closed).

## Limits

- **Local runs only.** A CI run's [live view](./live-view), and a run [shared live](./share-live) on the team
  instance, offer no **Assist**.
- **The desktop app.** Piwi Picker's Runs window and the editors offer no **Assist**, show no one assisting, and
  show no test that waits for you.
- **Playwright's mouse and keyboard.** Your input plays as a test's own calls play, on the page's viewport.

## Related

- [Watch a local test](./watch-running-test)
- [The desktop app's Local runs tray](./desktop-runs)
- [Runs window in the desktop app](./desktop-runs-window)
- [Who drives a stop](./runs-window#who-drives-a-stop)
