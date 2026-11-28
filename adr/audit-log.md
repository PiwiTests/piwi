# Audit log

- Status: accepted
- Date: 2026-11-28

**Status.** Proposed and step 1 built on 2026-11-28: the `audit_events` table, the events of sign-in, passwords,
users, roles, groups, project access, API keys, MCP clients and the operator's token, Settings → Audit log, a
project's history in its Members section, the Excel export, the read routes, the retention variable, the demo and the
docs (`operate/audit-log.md`). Step 2 built the same day: the instance's settings pages, a project's settings,
environments, capabilities, URL patterns and bindings, credentials and people's own tokens, tracker connections and
notification channels. Left out, and planned nowhere: tags, report schedules, a person's own subscriptions and
dashboards, and a project created by its first run's upload. It widens section 10.2 of [roles-and-groups.md](../proposals/roles-and-groups.md), the access change log,
to every security event.

**Scope:** `shared/audit-events.ts` (actions, actor, filters, sentences), `shared/handlers/audit-events.ts` (write,
read, prune), the shared access handlers (`project-access.ts`, `groups.ts`, `role-bindings.ts`, `users.ts`), the sign-in,
password, MCP and operator routes and utilities, `server/utils/audit.ts`, the demo router, Settings and the project
Members section, and the docs.

**Goal:** an administrator can answer "who did this, when, and from where" for anything that changes who may sign in
or what they may do, and a project admin can answer "why can this person do that on my project, and since when".

---

## 1. What is recorded

One row per event in `audit_events`: the action (`category.verb`, the closed list `AUDIT_ACTIONS`), the actor (a user
and the API key the request came with, the operator, someone not signed in, or Piwi itself), the actor's username at
the time, the subject (a user or a group, with its name at the time), the project for an access change on one
project, small details (names, roles, counts) and the client's address.

- **Sign-ins and passwords:** sign-in (password, GitHub, Google), failed sign-in, sign-out, the setup of the first
  administrator, password changed, reset link asked for, password set from a reset or invitation link, email
  verified, provider linked and unlinked.
- **Users:** created (by an administrator or at a first provider sign-in), invited, changed (name, email, instance
  role), deleted.
- **Groups:** created, renamed or described, members changed, deleted. A membership changed from a user's page, or
  ended by a user's deletion, is a `group.members-changed` of each group it touches (`recordMembershipChanges`).
- **Project access:** one `access.changed` per binding given, changed or removed, computed by comparing the bindings
  the change reaches before and after it (`recordBindingChanges`), so the grid, a project's members, a user's projects
  and the API record the same way, and a deleted user's or group's bindings are recorded as removed.
- **API keys:** created and revoked, by name and prefix, the device flow's key included.
- **MCP clients:** a grant made as its code is redeemed (the user's consent), its end by the user (its key revoked
  from their settings), by the client, or by Piwi (code or refresh token replayed, refresh token expired, the nightly
  prune).
- **Operator:** limits set, notice set and cleared, administrator invited.

## 2. Decisions

- **Recorded after the change, never failing it.** Most of the handlers write in several statements outside one
  transaction, so the event is written once the change is made, and a failure to write it is logged
  (`[Audit] Could not record …`). Section 10.2's "same transaction" is dropped: a lost event is logged, and a change is
  never refused for its log.
- **The shared access handlers take the actor (`AuditActor`)** in place of the creator's id, and record their own
  events, so the server and the demo record alike. Events only the server makes (sign-in, passwords, MCP, operator)
  are recorded in its routes and utilities.
- **Never a secret.** Details hold names, roles and counts. An email change says the address changed. A failed
  sign-in names the account only when the typed text is one: other text may be a password typed into the wrong field.
- **The address is kept** (`PIWI_TRUST_PROXY` reads it as the rate limits do) for a person's request, shown to
  administrators only: a project's history leaves it and the API key out. A client application acting on its own (an
  MCP client redeeming its code, an app collecting its key) and Piwi keep none.
- **A project's history** holds the events about the project, the roles given or removed on all projects, and the
  members who joined or left a group holding a role there now.
- **A provider sign-in's failure is recorded only once the provider named an account**: before that, nothing ties
  the request to anyone, and the callback has no rate limit of its own. A sign-in the rate limit refuses is not
  recorded either.
- **What describes an event is read inside the recorder** (`recordAuditEvents` takes a function), so a failed read
  never fails the change either.
- **No foreign key on the API key**: a request may revoke the key it came through. The actor's user and the project
  keep theirs, set to null on delete; the names at the time stay in the row.
- **Retention:** `PIWI_RETENTION_AUDIT_DAYS`, 180 days by default, pruned by the nightly sweep.
- **Export** is client-side: the page reads the log in pages of 1,000 and writes a workbook (`renderXlsx`).
- **Read-only mode** lets sign-in, sign-out and the operator's routes through: they write their audit rows.

## 3. Step 2: settings, credentials, connections

- **Nothing is recorded when nothing changed.** Every event compares what it records before and after the change: a
  form saved as it was, or a list reordered, writes no row.
- **Instance settings** are one `settings.changed` per page saved (`area`), naming the fields whose values differ
  between the settings read before and after (`settingsChangedEvent`). The AI page records what it wrote even when it
  then refuses the request, since its fields are saved one after the other; the other pages check everything first.
- **A project's settings** are one `project.updated` naming the fields the request sent whose values differ
  (`projectSettingsSnapshot`, `recordProjectUpdated`), with the fields they change in turn (the live view's pause, the
  default environment an environment copy carries), never a run variable's value; its capabilities, URL patterns and
  bindings name their section (`saveProjectSection`), and its environments have events of their own. They carry the
  project, so its history shows them.
- **Credentials** are about the credential: service, host, the fields changed and `secret` when it was replaced, and
  whether everyone's own tokens went with the change; a person's own token saved or removed names whose. A credential
  made, rotated or deleted by another form (a connection's token, an AI role's key, a Slack channel's bot token, the
  delete of a connection or channel) records the same events (`recordCredentialSaved`, `deleteCredentialIfUnused`), so
  a credential's history is whole. Moving the tokens of older releases into credentials at startup records nothing.
- **Connections and channels** are about the connection or channel, naming the provider and host, or the type and
  whether it is everyone's: never a token, a secret or a webhook address.
- **Done when** a change of each kind appears once in the log with its actor, nothing appears for a save that changed
  nothing, and a project admin sees their project's settings changes in its history: `tests/unit/audit-events.test.ts`.
