# Company sign-in with OpenID Connect

**Status.** Proposed on 2026-12-24. Nothing is built.

**Summary.** Piwi signs people in with a password, Google or GitHub. A company that manages its accounts in Microsoft
Entra ID, Okta, Keycloak, Authentik or another identity provider cannot use them: each person needs one more password,
and leaving the company does not close their Piwi account. This proposal adds one generic **OpenID Connect** (OIDC)
provider, named by its issuer URL and configured with environment variables like the two that exist, then the groups it
sends, then the option to turn passwords off.

## Problem

- **Platform teams refuse a tool with its own passwords.** Sign-in through the company's provider is usually a
  condition for installing a shared tool, ahead of any feature.
- **Nothing closes an account.** An administrator deletes each leaver's Piwi account by hand.
- **Rights are set twice.** Teams that exist as groups in the provider are created again as Piwi
  [groups](roles-and-groups.md).

## What exists

- **Two providers, written in code.** `getProviderConfig` (`apps/application/server/utils/oauth.ts`) holds the
  authorization, token and user info addresses of Google and GitHub, their scopes, and `mapUser`, which reads a profile.
  The state, the PKCE verifier, the link intent and the return path travel in cookies that last 10 minutes.
- **Everything after the profile is shared**: the allowlists, `findOrCreateOAuthUser` and `resolveProvisioningAction`
  (link by an email verified on both sides, or create a Member with no project role), the audit events, the read-only
  refusals, and `finishFirstStep`, which asks for Piwi's own second factor.
- **An account holds one provider identity**: `users.oauth_provider` and `users.oauth_provider_id`, unique together.
- **The login page** shows a button per name in `config.public.oauthProviders`, each written by hand
  (`app/pages/login.vue`).
- **Groups from a provider are designed, not built**: [roles-and-groups.md](roles-and-groups.md), section 10.3, leaves
  room for `groups.external_source = 'oidc-claim'` and names a generic OIDC provider as its prerequisite.

## Decisions

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **One OIDC provider per instance**, beside Google and GitHub, under the name `oidc`. Its callback is `/api/auth/oauth/oidc/callback`, so the routes and the cookies stay as they are. The login and account pages list their providers by hand (`login.vue`, `settings/account.vue`) and each gains it. An identity provider that brokers others (Keycloak, Entra ID) covers a company that has several.                                                                           |
| D2  | **The issuer URL is the only address configured.** The others come from `<issuer>/.well-known/openid-configuration`, read when first needed, kept in memory for an hour, and refused when its `issuer` differs from the configured one. The issuer must use `https`, except on `localhost`.                                                                                        |
| D3  | **The authorization code flow with PKCE and a nonce**, never the implicit flow. The ID token's signature, `iss`, `aud`, `exp` and `nonce` are checked, with the provider's published keys.                                                                                                                                                                                         |
| D4  | **A library checks the token**: `openid-client`, certified by the OpenID Foundation, for the `oidc` provider alone. Signature and claim checks are where a hand-written client fails unseen. Google and GitHub keep the code they have.                                                                                                                                            |
| D5  | **The identity is the issuer with the `sub` claim, never the email.** Changing the configured issuer therefore matches nobody by `sub`. `oauth_provider_id` stores `<issuer>#<sub>`.                                                                                                                                                                                               |
| D6  | **An email links an account only when the provider says it is verified** (`email_verified: true`), as today. Entra ID sends no such claim by default, so `PIWI_OAUTH_OIDC_TRUST_EMAIL=true` lets an operator vouch for a provider whose addresses only their company sets. Its description warns against a multi-tenant issuer, where another tenant chooses its users' addresses. |
| D7  | **Piwi keeps no provider token**, as today. It reads the ID token once, at sign-in, and the user info endpoint only when the ID token carries no email.                                                                                                                                                                                                                            |
| D8  | **Piwi's second factor still applies** when an account or the instance asks for it, whatever the provider did ([two-factor-sign-in.md](../adr/two-factor-sign-in.md), D1).                                                                                                                                                                                                         |
| D9  | **SAML is not planned.** Every provider named here speaks OIDC, and a SAML-only one can sit behind Keycloak or Authentik.                                                                                                                                                                                                                                                          |

## Steps

Each step ships alone, with its docs (`operate/authentication.md`), its variables in the registry and its tests.

### 1. Sign in

Variables, in the family that exists so the domain allowlist applies as it is:

| Variable                        | Meaning                                                              |
| ------------------------------- | -------------------------------------------------------------------- |
| `PIWI_OAUTH_OIDC_ISSUER`        | The issuer URL. Turns the provider on, with the two below            |
| `PIWI_OAUTH_OIDC_CLIENT_ID`     | The client id                                                        |
| `PIWI_OAUTH_OIDC_CLIENT_SECRET` | The client secret                                                    |
| `PIWI_OAUTH_OIDC_NAME`          | The button's words: _Sign in with Acme_. Default: _Sign in with SSO_ |
| `PIWI_OAUTH_OIDC_SCOPES`        | Default `openid email profile`                                       |
| `PIWI_OAUTH_OIDC_TRUST_EMAIL`   | Takes the provider's email as verified (D6). Default `false`         |

A configuration that does not work (an unreachable issuer, a mismatched one) leaves the button and says why at the
sign-in and in the server log, without stopping the server.

**Done when.** A team signs in with Entra ID, Okta and Keycloak, each tried by hand once with the docs' own steps, and
a Playwright test signs in, links and is refused against a small OIDC server started by the suite: a wrong issuer, a
wrong audience, an expired token, a reused nonce and an unverified email.

### 2. Groups

Section 10.3 of [roles-and-groups.md](roles-and-groups.md), with its source `oidc-claim`:

- `PIWI_OAUTH_OIDC_GROUPS_CLAIM` (default `groups`) names the claim. A Piwi group can be tied to one of its values, and
  each sign-in sets the person's membership of every tied group.
- `PIWI_OAUTH_OIDC_ALLOWED_GROUPS` refuses the sign-in of a person in none of them, as the GitHub organization allowlist
  does.
- Entra ID sends group ids, not names, and leaves the claim out past 200 groups. The sign-in then says that the groups
  could not be read and changes no membership.

**Done when.** A person added to a group in the provider holds that group's project roles after their next sign-in, and
loses them after the sign-in that follows their removal.

### 3. Company sign-in only

`PIWI_AUTH_PASSWORD_LOGIN=false` hides and refuses password sign-in, password reset and invites with a password. An
administrator who still has a password keeps it for `PIWI_AUTH_PASSWORD_LOGIN=true` and a restart, which is the way back
in when the provider is down.

**Done when.** With the variable off, no route opens a session from a password, and the docs give the way back in.

## Security notes

- **A person removed in the provider keeps an open Piwi session up to 7 days, and their API keys.** Step 1's docs say so.
  Two answers are open: a shorter session for provider accounts, or the provider's back-channel logout.
- **The callback stays bound to one browser**: the state and the nonce are in its cookies, and the provider sends
  people back only to the address registered with it. That address comes from `PIWI_SITE_URL`, which step 1 requires.
- **The issuer comes from the environment only**, never from a request or a setting an administrator types, so the server
  fetches no address a user chose.

## Out of scope

Several OIDC providers, SAML, SCIM provisioning, and turning a provider's group into an instance administrator.

## Open questions

1. **`openid-client` or the platform's own cryptography (D4).** The library is one more dependency in the server image;
   without it, about 150 lines of checks are Piwi's to keep right. This proposal recommends the library.
2. **The session after a removal**: is a shorter session for provider accounts worth signing in more often?
3. **Step 3 in the first release?** Some companies require it from the start; it is small once step 1 exists.
