---
title: Locators in a trace
description: "Type a locator in the trace view and see what it matches on any action's page, with Playwright's own matching rules, and the accessibility snapshot of a match."
lang: en-US
---

# Locators in a trace

<Needs reporter />

The [trace view](./trace-view)'s **Locator** tab looks for a locator on the page the trace captured, the way Playwright
would look for it on that page: try a fix for a broken locator on the page it failed on, or see whether an element was
already there before the action that waited for it.

<figure>
  <img src="/screenshots/trace-locators.png" alt="The page and details of a failing checkout test's trace view on the Locator tab: the locator getByRole('textbox') typed in its field, its four matches outlined on the checkout page above, the first one solid and the others dashed, listed by role and name, and the first one's accessibility snapshot">
  <figcaption>Four text boxes match on the page after the click: the first one chosen, with its accessibility snapshot.</figcaption>
</figure>

## Find a locator on the page

Select an action, show its page as **DOM**, and open **Locator** in the details under it.

- **The field** starts with the selected action's own locator (`getByRole('button', { name: 'Pay now' })`), so the tab
  opens on what the action looked for. Type or paste any other; **Use the action's locator** brings it back.
- **The matches** are counted, outlined on the page and listed by their role and name, else their tag and text. The
  chosen one is outlined solid and the page scrolls to it; the arrows, or a click in the list, choose another. A hidden
  match is counted and listed, and not outlined. The first 50 are listed.
- **Another moment** (**Before**, **Action**, **After**) or another action looks again on the page shown, so you can
  see a locator match nothing before a click and one element after it.
- **`getByTestId`** reads the test id attribute the trace recorded, as the test did (see the **Metadata** tab).

The matching is Playwright's own: roles, accessible names, hidden elements, text, CSS that pierces open shadow roots,
`filter`, `and`, `or` and `nth`, as [Piwi Picker](./extension) evaluates them on a live page. What is not a locator
expression says so.

## The accessibility snapshot

Under the matches is the chosen element's accessibility snapshot, as `locator.ariaSnapshot()` writes it on that page:
its role, name and states, its text, and what it holds. **Copy** takes it, ready for `toMatchAriaSnapshot()`.

## Pick a locator

**Pick a locator**, above the page, opens the snapshot picker on the DOM shown: click an element to get the locators
that target it, ranked. Inside an embedded frame the picker outlines the frame, and a click picks the frame itself.

## Links

On the **Locator** tab, the address holds the locator
(`/test-run-cases/42/trace?action=call@13&tab=locator&locator=getByRole('button')`), so a link you copy opens the view
looking for it again.

## Limits

- **The DOM view only.** A screenshot or an accessibility tree holds no element to look in: **Show the DOM** brings
  the page back.
- **One document.** The page's embedded frames are rendered apart from it, so a locator that enters one
  (`contentFrame()`, `frameLocator()`) says the frame is out of reach.
- **The page as the trace captured it.** What the page's own scripts would have changed since is not there: the
  snapshot runs none of them.

## Try it in the demo

<DemoExamples />

## Related

- [Trace view](./trace-view): the actions, their pages and their details
- [Locator healing](./locator-healing): the locators Piwi ranks for a failing one
