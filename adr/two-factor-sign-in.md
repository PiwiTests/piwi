# Two-factor sign-in

- Status: accepted
- Date: 2026-11-28

**Status.** Proposed on 2026-11-28, and step 1 built the same day: codes, recovery codes, the code step at every
sign-in, a trusted browser and an administrator's reset (`operate/two-factor-sign-in.md`). Step 2 built the same day:
the requirement of Settings → Users and `PIWI_AUTH_TWO_FACTOR`, the setup page (`/two-factor-setup`) a person it names
is sent to, and the shield marking who has it on. Passkeys (D2) are left for a change of their own, planned nowhere
yet.

**Scope:** the sign-in routes (`server/api/auth/login.post.ts`, the provider callback in `server/utils/oauth.ts`), a
new `user_two_factor` table, the routes under `server/api/auth/two-factor/` and `server/api/users/[id]/two-factor`,
the sign-in page, Settings → Account and Settings → Users, the audit log's events, and the docs
(`operate/two-factor-sign-in.md`, linked from `operate/authentication.md`).

**Goal:** a person can protect their account with a code from an authenticator app, an administrator can require it
of administrators or of everyone, and a stolen password or a taken-over GitHub or Google account alone no longer opens
Piwi.

---

## 1. What a person does

- **Turn it on** (Settings → Account → Two-factor sign-in): Piwi shows a QR code and the secret it holds, the person
  scans it into any authenticator app (TOTP: 6 digits, 30 seconds, SHA-1, as RFC 6238 and every app read it) and types
  the code it shows. Piwi then shows ten recovery codes, once.
- **Sign in**: after the password, or after GitHub or Google, Piwi asks for the code. A recovery code works in its
  place, once. **Remember this browser for 30 days** skips the step on that browser until the 30 days pass, the
  password changes, or two-factor is turned off or reset.
- **New recovery codes**, or **turn it off**: each asks for a current code (or a recovery code), since an account
  signed in through a provider has no password to ask for. Turning it off is refused while the instance requires it of
  the person (step 2).
- **Lost device**: an administrator resets the person's two-factor from Settings → Users; the person signs in with
  their password or provider and turns it on again.

## 2. How it is built

- **One row per person in `user_two_factor`** (cascade on the user): the TOTP secret sealed with `PIWI_SECRET_KEY`
  (`encryptSecret`, as every stored secret, so turning it on answers 409 without the key), when it was confirmed (an
  unconfirmed row is a setup in progress, replaced by the next one), the last time step a code was accepted for (a code
  is accepted once), the SHA-256 of the person's id and each unused recovery code (80 random bits each, out of reach of an
  offline search, the id making each person's a search of its own), and a random `trust_id`.
- **A sign-in that needs the code opens no session.** The password check, or the provider's callback, sets a sealed
  `__Host-piwi_two_factor` cookie for five minutes, sealed with a key of its own so that it never reads as a session (the user, their session epoch, the first step's method) and answers
  `{ twoFactor: true }`, or redirects to `/login?step=code`. `POST /api/auth/two-factor/verify` takes the code from that
  cookie's holder, accepts the current time step and one on either side, opens the session, and records `auth.sign-in`
  with the second factor used. Wrong codes have limits of their own: ten per account and twenty per address in fifteen
  minutes, shared with turning it on, new recovery codes and turning it off. The account's limit holds whatever the
  address, since someone who has the password must not be able to try codes from many.
- **A trusted browser** holds a sealed `__Host-piwi_trusted` cookie for 30 days naming the user and their `trust_id`,
  sealed with a key of its own too.
  A new `trust_id` (password changed, two-factor turned off, reset or turned on again) forgets every trusted browser.
- **Nothing else changes for API keys and MCP clients.** A key is its own credential, made by a signed-in person; an
  MCP client's grant and an app's key are approved in a signed-in browser, which passed the code.
- **The reporter's password sign-in** answers what to do for an account with two-factor: use an API key.

## 3. Step 2: the requirement

- **Settings → Users → Two-factor sign-in**: required of nobody (the default), of administrators, or of everyone
  (`app_settings`, `two-factor-requirement`). `PIWI_AUTH_TWO_FACTOR` (`optional`, `administrators`, `everyone`) pins
  it. Setting it without `PIWI_SECRET_KEY` is refused (409 `SECRET_KEY_NOT_CONFIGURED`), since nobody could turn
  two-factor on; the server refuses to start with the variable set to require it without the key, or set to any other
  value.
- **Someone required to have it who has not turned it on** is signed in, but every request of their session is refused
  with 403 `TWO_FACTOR_SETUP_REQUIRED` except turning it on (`requireAuth`'s `beforeTwoFactorSetup`), reading who is
  signed in and signing out; `getCurrentUser` reads such a session as nobody. `/api/auth/me` and the password sign-in
  answer `twoFactorSetupRequired`, and the dashboard takes them to `/two-factor-setup` until they have. Their API keys
  keep working. The requirement is read once per ten seconds at most, and again as soon as it is saved. Read-only mode
  lets turning it on through, the one thing such a person can do.
- **Turning it on ends the account's other sessions** (`sessionEpoch`) and issues the current one again: a session
  opened with the password alone, such as one someone else opened while it was required, stays shut once it is on.
- **Settings → Users shows** who has two-factor on, with a shield beside the account.

## 4. What the audit log records

`auth.two-factor-enabled`, `auth.two-factor-disabled`, `auth.two-factor-reset` (by an administrator, naming whose),
`auth.recovery-codes-generated`; `auth.sign-in` names the second factor (`code`, `recovery-code`, `trusted-browser`)
and a recovery code's use the codes left; `auth.sign-in-failed` records a wrong code (`wrong-code`). The requirement's
change is a `settings.changed`.

## 5. Decisions

| #   | Decision                                                         | Rejected                                                                                                         |
| --- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| D1  | The code is asked after every first step, a provider's included  | Trusting the provider's own second factor: the requirement could then be met with none                           |
| D2  | Authenticator codes and recovery codes only                      | Passkeys in the same change: a larger change, with its own browser testing; later, as a change of their own      |
| D3  | A trusted browser for 30 days, forgotten on a password change    | Asking at every sign-in: sessions last seven days, so a person on their own browser would type a code every week |
| D4  | The secret is sealed with `PIWI_SECRET_KEY`                      | A key derived from `PIWI_AUTH_SECRET`: rotating the session secret would then lock everyone out                  |
| D5  | The requirement is an administrator's setting a variable can pin | A variable alone: an instance owner without shell access could not set it                                        |

**Done when** a person turns two-factor on, signs in with a password through the code step, with a code and with a
recovery code once and not twice, the cookies of the step and of a trusted browser sign nobody in as a session, an
administrator resets it (`tests/two-factor.spec.ts`), a provider's sign-in takes the same first step
(`finishFirstStep`, `tests/unit/two-factor.test.ts`; the suite has no provider to sign in with), and an instance
requiring it of administrators sends an administrator without it to the setup (`tests/two-factor.spec.ts`, on a
server of its own, so the requirement reaches no other spec).
