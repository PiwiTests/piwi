---
title: Two-factor sign-in
description: "Ask for a code from an authenticator app at every Piwi sign-in, with recovery codes, a trusted browser for 30 days and an administrator's reset."
lang: en-US
---

# Two-factor sign-in

Two-factor sign-in asks for a code from an authenticator app at every sign-in, after the password or after GitHub or
Google, so a stolen password or a taken-over provider account alone does not open Piwi. Each person turns it on for
their own account; it needs [authentication](./authentication) on and `PIWI_SECRET_KEY` set, which keeps the
authenticator's key encrypted in the database.

## Turning it on

Under **Settings → Account → Two-factor sign-in**, **Turn on** shows a QR code and the key it holds. Scan it with any
authenticator app (one that reads six-digit, 30-second codes, as nearly all do), type the code the app shows, and Piwi
shows ten **recovery codes**, this once. Keep them apart from the app: each one signs in once in place of a code.

<figure>
  <img src="/screenshots/two-factor-sign-in.png" alt="The Two-factor sign-in step: a Code field for the six digits of the authenticator app or a recovery code, a Remember this browser for 30 days checkbox, and Verify">
  <figcaption>The step every sign-in shows once two-factor is on.</figcaption>
</figure>

From then on, every sign-in shows a **Two-factor sign-in** step. Type the app's code, or a recovery code. A code is
accepted once, and ten wrong codes for an account lock its code step for fifteen minutes. The step lasts five minutes,
after which you sign in again.

**Remember this browser for 30 days** skips the step on that browser for that account, until the 30 days pass, the
password changes, or two-factor is turned off or reset.

## Recovery codes and turning it off

On the same card, **New recovery codes** replaces the ten codes, and **Turn off** turns two-factor off; each asks for
a current code or a recovery code, since an account that signs in through a provider has no password to ask for. The
card shows how many recovery codes are left; making new ones is the way to get more.

If the key in `PIWI_SECRET_KEY` changes, the authenticator codes stop working, since their key can no longer be
opened. Recovery codes still work: sign in with one, turn two-factor off, and turn it on again.

## Lost both

Someone who lost their authenticator and their recovery codes asks an administrator: under **Settings → Users**, the
row's **Reset two-factor sign-in** button turns it off for them. They then sign in without a code, and can turn it on
again. The button shows only for an account that has it on.

## What it does not cover

- **API keys** are credentials of their own: a key works without a code, as before. A person creates one while signed
  in, so after their code.
- **MCP clients, the extension and the editors** connect through a page a signed-in browser approves, which passed the
  code.
- **The reporter's `username` and `password`** cannot pass the code: for an account with two-factor on, give it an
  [API key](./api-keys) instead.

## What the audit log records

Turning two-factor on or off, an administrator's reset and new recovery codes; each sign-in names its second step (an
authenticator code, a recovery code and how many are left, or a trusted browser), and a wrong code is a failed
sign-in ([audit log](./audit-log)).

## Related

- [Authentication](./authentication): signing in, providers and user accounts
- [API keys](./api-keys): what the reporter and scripts sign in with
- [Audit log](./audit-log): who turned it on or off, and each sign-in
