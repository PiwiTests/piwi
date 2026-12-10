---
title: Clue rules
description: "Every rule that can produce a clue on a failing execution, its strength and when it fires, and the stories that chain several clues into one sentence."
lang: en-US
---

# Clue rules

A **clue** is a one-line finding a deterministic rule draws from the evidence Piwi already stores for a failing
execution; no model is involved. This page lists every rule, the stories that chain them, how the
[**Most likely**](#most-likely) line picks what it shows, and the order in which the [**Next**](#next-step) line picks
its action. The same clues are handed to the [AI diagnosis](/features/ai-diagnosis) as evidence to confirm or refute.
Where clues appear on the page: [Failure evidence](/features/evidence#clues).

## Rules

Each rule emits at most one clue (two for a failed request), with a strength and a citation to the evidence section it
came from. The **failure window** is the timeline's default view: from 10 seconds before the failed step to 2 seconds
after it.

| Rule | Strength | Fires when |
|---|---|---|
| Failed request before the failure<br>`failed-request-before-failure` | strong | A request returned 5xx, or failed without a response (the clue names the browser's error, such as `net::ERR_CONNECTION_RESET`), in the 10 seconds before the moment of failure. |
| Request no server answered<br>`request-answered-by-route` | medium for an error response, else weak | No server sent the response to a request that ended in the 10 seconds before the moment of failure: the test's own route fulfilled it, or a cache or a service worker served it. A 5xx answered this way is this clue, not a failed request. |
| Slow request overlapping the failure<br>`slow-request-overlapping-failure` | medium | A request slower than `PIWI_AI_SLOW_REQUEST_MS` (default 1,500 ms) was still in flight during the failed step. |
| Console mentions the target<br>`console-mentions-target` | strong for an error or an uncaught page error, medium for a warning | A console entry in the failure window names the failing locator or route. |
| Dialog open at the failure<br>`dialog-open-on-failure` | strong | A browser dialog (`alert`, `confirm`, `prompt`, `beforeunload`) closed in the failure window, so it was open when the action ran. Needs Playwright 1.63 or later. |
| Backend error attached<br>`backend-error-attached` | strong | A request in the failure window carries an error-level [backend log](/guide/backend-logs). |
| Element renamed<br>`element-renamed` | strong | [Locator healing](/features/locator-healing) found the element under a new identity, or flagged the stored name as stale while still recommending a fix. |
| Page structure changed near the failing locator<br>`page-structure-changed` | strong when the locator never resolved, else medium | The [page diff](/features/evidence#page-diff) against the last green sample shows the element the locator names was removed or renamed. |
| Element present but blocked<br>`element-present-but-blocked` | strong | The call log says the element resolved but was disabled, hidden, not visible, inert or covered by another element, and the ARIA snapshot still shows it. |
| Locator matched nothing<br>`locator-matched-nothing` | strong when [locator healing](/features/locator-healing) names, from the failure-time ARIA snapshot, the element the page had instead, else medium | The call log says the locator never found an element, and no clue says the element was renamed or removed, the page was the wrong one, a lock holder failed or a request around the failure was slow, failed, erred on the backend or got an error no server sent: a locator written wrong, as in a test being written, or an element that never showed. A crash or a failed navigation is not one. A flaky test's clue names no replacement. |
| Wrong page<br>`wrong-page` | strong | The page ended on a login, sign-in, auth, error, 404 or not-found route, or somewhere other than the last navigation the test asked for. The end URL comes from the captured app state, else from the last navigation step. |
| Worker pollution<br>`worker-pollution` | medium | The previous test on the same worker failed, timed out or was interrupted. |
| Previous lock holder failed<br>`lock-holder-failed` | strong | The execution that held the same [lock](/reference/test-metadata#test-locks) just before this test, in this run, failed or timed out. |
| Lock held on two shards<br>`lock-cross-shard` | medium | A lock this test held overlapped in time with a holder on another shard. Locks serialize only within one `playwright test` process. |
| Timeout budget<br>`timeout-budget` | medium; weak when the failed step itself spent the time waiting for a locator that matched nothing | The failed step used at least 80 % of the test timeout, or the execution used at least 95 %. |
| Environment changed<br>`environment-changed` | medium when the browser, channel, viewport, locale, timezone, base URL or environment label changed, else weak | The environment differs from the same test's last green run in the same environment. Tool versions and color scheme alone stay weak. |
| Browser-specific<br>`browser-specific` | medium | The same test passed on at least one other browser in this run. |
| Known flake suspect<br>`known-flake-suspect` | strong when a [Flake Lab](/features/flake-lab) experiment reproduced the suspect, else weak | This failure shows one of its test's [suspects](/features/flaky-tests#suspects), when it shows several, the one an experiment reproduced, else the highest ranked: a slow or failed route, a runner time zone or locale, a test alongside or just before, load or a browser. The detail gives this failure's value and the suspect's counts, and, once reproduced, the arm against its control ("3 of 4 under delay GET /api/cart 5.4 s, against 0 of 10 without"). |

Clues are ranked by strength, then by membership of the story, then by how close they sit to the moment of failure, and
the list is capped at eight. An earlier fix that regressed is not a clue: the execution's **Cluster** line carries it.

## Stories

When several clues form a known combination, they are chained into one **story** sentence at the strongest member's
strength. The first combination that matches, in this order, wins:

| Story | Clues it chains | Example sentence |
|---|---|---|
| Blocked by a pending request | element present but blocked, with a slow or failed request, and the console clue when present | *The button "Pay" stayed disabled because POST /api/checkout/quote was still in flight (28 s).* |
| Renamed | element renamed and page structure changed | *The button the locator names was renamed from "Pay" to "Pay now" since the last pass.* |
| Removed | page structure changed, without element renamed | *The button "Pay" is no longer on the page since the last pass.* |
| Wrong page | wrong page, with a failed request or an open dialog | *The test ended on /login instead of /checkout after the request.* |
| Polluted worker | worker pollution, and the lock holder clue when present | *The previous test on this worker failed and left state behind.* |
| Backend error | backend error attached, with a failed or slow request | *POST /api/orders failed on the server.* |
| Timing | timeout budget and slow request | *The step used 92 % of the timeout waiting on /api/search.* |

When no combination matches, there is no story, and the strongest clue stands alone.

## Most likely

The **Most likely** line of the [situation block](/guide/first-failure#_2-most-likely-why) shows one explanation,
chosen by one rule on the execution page and the cluster page alike:

1. a story graded strong or medium;
2. else the cluster's completed [AI diagnosis](/features/ai-diagnosis), whoever wrote it;
3. else a weak story;
4. else the top clue, in its own words.

With none of them, the line is absent. It carries the story's or the clue's strength (*Strong*, *Medium*, *Weak*), or
the diagnosis's confidence (*Diagnosed, high confidence*), and how many clues agree: the story's members (*3 clues
agree*), all the clues when the top clue leads and others exist, or, under a diagnosis, the clues supporting it
(*supported by 2 clues*).
A story or a clue marks the evidence its clues cite; a diagnosis cites sections, not rows. When the
[Next](/features/fix-plans#the-next-step) step's change comes from a diagnosis that Most likely does not show, its line
names that diagnosis and its summary.

## Next step

The **Next** line of the execution page and the cluster page shows one action, picked by one policy from what the page
knows. The first match wins:

1. open a **blocking** failure;
2. **open the run** when the run stopped before the test;
3. **mark resolved** a verified-but-open cluster, unless the diagnosis verified the fix and its patch still applies at
   the fix's commit (the patch comes first, with *Mark resolved* in its menu), or one whose ticket is Done and that
   stopped failing;
4. **open the fix commit** of a resolved cluster whose verified fix put the diagnosed patch in the code, or read the
   diagnosis when Piwi cannot link the repository's host;
5. **replace the locator** when [healing](/features/locator-healing) has one;
6. **apply the diagnosed patch**, or follow the diagnosis when its patch is stale, unchecked, missing or already
   landed;
7. **see what changed** when a fix regressed (ahead of the diagnosis once a verified fix landed the patch);
8. **verify the flake fix** under the condition a [Flake Lab](/features/flake-lab) experiment reproduced;
9. **reproduce the flake** under its top untested suspect;
10. **compare attempts** on a retry pass or a newly flaky test;
11. **re-run in CI** for a crash or failed navigation (with
    [`run:control`](/operate/project-access#what-each-role-can-do));
12. **diagnose with AI**;
13. else **reproduce locally**.

What each action copies and offers: [Fix plans](/features/fix-plans#the-next-step).

## Related

- [Failure evidence](/features/evidence#clues): where the clues appear, with the evidence they cite
- [Your first failure, explained](/guide/first-failure): the situation block the **Most likely** line belongs to
- [Glossary](/guide/concepts#story): the story
