---
title: Two-factor sign-in
description: "Ask for a code from an authenticator app at every Piwi sign-in, with recovery codes, a trusted browser for 30 days, an administrator's reset, and a requirement of administrators or everyone."
lang: en-US
---

# Two-factor sign-in

Two-factor sign-in asks for a code from an authenticator app at every sign-in, after the password or after GitHub or
Google, so a stolen password or a taken-over provider account alone does not open Piwi. Each person turns it on for
their own account, and an administrator can [require it](#requiring-it) of administrators or of everyone. It needs
[authentication](./authentication) on and `PIWI_SECRET_KEY` set, which keeps the authenticator's key encrypted in the
database.

## Turning it on

Under **Settings → Account → Two-factor sign-in**, **Turn on** shows a QR code and the key it holds. Scan it with any
authenticator app (one that reads six-digit, 30-second codes, as nearly all do), type the code the app shows, and Piwi
shows ten **recovery codes**, this once. Keep them apart from the app: each one signs in once in place of a code.
Turning it on signs out your other sessions, which were opened without a code.

<figure>
  <img src="/screenshots/two-factor-sign-in.png" alt="The Two-factor sign-in step: a Code field for the six digits of the authenticator app or a recovery code, a Remember this browser for 30 days checkbox, and Verify">
  <figcaption>The step every sign-in shows once two-factor is on.</figcaption>
</figure>

From then on, every sign-in shows a **Two-factor sign-in** step. Type the app's code, or a recovery code. A code is
accepted once. After ten wrong codes for an account within fifteen minutes, counting those typed on its Account card,
more are refused until the fifteen minutes end. The step lasts five minutes, after which you sign in again.

**Remember this browser for 30 days** skips the step on that browser until the 30 days pass, the password changes, or
two-factor is turned off or reset. A browser remembers one account: choosing it for another forgets the first.

## Recovery codes and turning it off

On the same card, **New recovery codes** replaces the ten codes, and **Turn off** turns two-factor off; each asks for
a current code or a recovery code, since an account that signs in through a provider has no password to ask for. The
card shows how many recovery codes are left; making new ones is the way to get more.

If `PIWI_SECRET_KEY` changes or is unset, the code step refuses authenticator codes and says so, since their key can
no longer be opened. Recovery codes still work: sign in with one, turn two-factor off, and turn it on again.

## Requiring it

Under **Settings → Users → Two-factor sign-in**, an administrator chooses who must have it: **Nobody** (the default:
each person chooses), **Administrators** or **Everyone**.
[`PIWI_AUTH_TWO_FACTOR`](/reference/configuration#piwi-auth-two-factor) (`optional`, `administrators` or `everyone`)
sets it instead, and the card then shows it locked. Requiring it needs `PIWI_SECRET_KEY`: without it the card offers
only Nobody, and the server does not start with the variable set to require it.

<figure>
  <img src="/screenshots/users-two-factor.png" alt="The Two-factor sign-in card of Settings → Users: a Required of select set to Nobody, with Administrators and Everyone as the other choices">
  <figcaption>Who must sign in with two-factor, under Settings → Users.</figcaption>
</figure>

Someone it names who has not turned two-factor on still signs in, then sees only **Turn on two-factor sign-in**: the
same QR code, code and recovery codes as the Account card, and **Sign out**. Every other page, and every other request
their session makes, waits until it is on. A page they already had open sends them there when it next loads what it
shows, or says to reload Piwi. Their API keys keep working. While it is required of them, their Account card has no
**Turn off**.

Whoever signs in first with an account's password can turn it on for that account, with their own app: change a
password someone else may know before requiring it. If `PIWI_SECRET_KEY` is unset later, those it names cannot turn it
on; set the key again, or set `PIWI_AUTH_TWO_FACTOR=optional`.

A shield beside an account in Settings → Users marks two-factor on, so you can see who has it before requiring it.

## Lost both

Someone who lost their authenticator and their recovery codes asks an administrator: under **Settings → Users**, the
row's **Reset two-factor sign-in** button turns it off for them. They then sign in without a code, and can turn it on
again; where it is required of them, they are sent to turn it on at once. The button shows only for an account that has it on, and not on your own row: you turn yours off from your
account, with a code. An instance whose only administrator lost both has nobody to reset it, so keep a second
administrator, or the recovery codes somewhere safe.

## What it does not cover

- **API keys** are credentials of their own: a key works without a code, one made before two-factor was turned on
  included. A person makes one while signed in, so after their code, or an administrator makes one for them.
- **MCP clients, the extension and the editors** connect through a page a signed-in browser approves, which passed the
  code.
- **The reporter's `username` and `password`** cannot pass the code: for an account with two-factor on, or one it is
  required of, give it an [API key](./api-keys) instead.

## What the audit log records

Turning two-factor on or off, an administrator's reset, new recovery codes and a change to who it is required of; each
sign-in names its second step (an authenticator code, a recovery code and how many are left, or a trusted browser), and
a wrong code is a failed sign-in ([audit log](./audit-log)).

## Related

- [Authentication](./authentication): signing in, providers and user accounts
- [API keys](./api-keys): what the reporter and scripts sign in with
- [Audit log](./audit-log): who turned it on or off, and each sign-in
