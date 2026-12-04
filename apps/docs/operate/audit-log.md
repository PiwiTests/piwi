---
title: Audit log
description: "Read who signed in, who changed a password, who gave, changed or removed access, and who changed settings, credentials and connections on your Piwi instance, with the address each change came from."
lang: en-US
---

# Audit log

The audit log records who signed in, failed to sign in or signed out, who changed a password, and every change to
users, roles, groups, project access, API keys, MCP clients, settings, credentials, tracker connections and
notification channels: who made it, when, and from which address. Administrators read it under **Settings → Audit
log**, and a project's admins read the history of their project's access and settings in its Members section.

Without [authentication](./authentication) nobody signs in: the log still records each change, made by someone not
signed in.

## What is recorded

| Kind                   | Events                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sign-ins and passwords | a sign-in with a password, GitHub or Google; a failed sign-in; a sign-out; the setup of the first administrator; a password changed, a reset link asked for, a password set from a reset or an invitation link; an email address verified; a sign-in provider linked or unlinked; two-factor sign-in turned on, off or reset, new recovery codes, and a wrong code |
| Users                  | created by an administrator or at a first provider sign-in, invited, changed (name, email address, instance role), deleted                                                                                                                                                                                                                                         |
| Groups                 | created, renamed or described again, members added or removed (from the group, a user's page, or a user deleted), deleted                                                                                                                                                                                                                                          |
| Project access         | each role given, changed or removed, on one project or on all projects: from the permission grid, a project's Members, a user's projects or the API, and the roles a deleted user or group held                                                                                                                                                                    |
| API keys               | created or revoked, by their name and prefix, the key a connected app receives included                                                                                                                                                                                                                                                                            |
| MCP clients            | allowed by a user to act for them; disconnected by that user, by the client, or by Piwi when its authorization code or an old refresh token is presented again or its refresh token expires                                                                                                                                                                        |
| Settings               | an instance settings page saved (AI, AI context limits, source control, auto-heal, pull request feedback, timeout hygiene, wasted waits, CI cost, localization, default dashboard, capabilities, the two-factor requirement), naming the fields that changed                                                                                                       |
| Projects               | created, its settings changed (naming the fields, never a run variable's value), its capabilities, URL patterns, issue tracker or test management binding changed, an environment created, changed or deleted, the project deleted                                                                                                                                 |
| Credentials            | created, changed (naming the fields, and its secret when replaced), deleted, by name, service and host, from the Credentials page or by a token typed for a connection, an AI role or a Slack channel; a person's own token saved or removed                                                                                                                       |
| Connections            | a Jira or Zephyr Scale connection created, changed (naming the fields), removed (with its credential when asked), its webhook token set or removed                                                                                                                                                                                                                 |
| Notification channels  | created, by type and whether it is everyone's, or deleted (with its credential when asked), never its token or webhook address                                                                                                                                                                                                                                     |
| Operator               | what was changed with the operator token                                                                                                                                                                                                                                                                                                                           |

Each event names who made it: a user, with the API key they used while that key exists; the operator; someone not
signed in (a failed sign-in, the setup, a reset link asked for); or Piwi itself.

An event keeps names, roles and counts, never a password, a token, a key or its hash. A change of email address says
that the address changed, not what to. A failed sign-in names the account only when what was typed is an account's
username or email: other text is not kept, since it may be a password typed into the wrong field. A sign-in the rate
limit refuses is not recorded, nor a provider sign-in that fails before the provider names an account.

## Addresses

Every event a person's request made keeps the address it came from, read the way the sign-in rate limits read it: the
connecting address, or, with `PIWI_TRUST_PROXY=true`, the last address of `X-Forwarded-For`, the one your reverse
proxy adds. Behind a proxy, set it, or every event names the proxy ([production checklist](./production-checklist)).
What a client application does on its own (an MCP client collecting its tokens, an app collecting its key) and what
Piwi does keep no address. Only administrators see the addresses.

## Reading the log

<figure>
  <img src="/screenshots/audit-log-settings.png" alt="Settings → Audit log filtered to sign-ins and passwords: sign-ins with a password, a failed sign-in for a wrong password, a password change and the first administrator's setup, each with its time, who made it and the address it came from">
  <figcaption>Settings → Audit log, filtered to sign-ins and passwords.</figcaption>
</figure>

Filter by kind of event and by period; **Show older events** reads the next page. **Export** saves every event the
filters keep as an Excel workbook, its times in UTC, with who, the address, the sentence the page shows, the action's
name and the project.

The same log is in the API, for an administrator's key (`users:manage`), with filters by kind, action, person,
subject, project and period: see the [API reference](https://piwitests.dev/demo/settings/api).

## Project history

**Project → Settings → Members** ends with **Project history**, newest first: every role given, changed or removed on that
project or on all projects, whoever made the change and from wherever (the section, the grid, a user's projects, the
API), the roles a deleted user or group held, the members who joined or left a group that holds a role there now,
and every change of the project's settings and environments.
Its Project admins (`project:members`) read it, without the addresses and the API keys.

## Retention

The nightly retention sweep deletes the events older than `PIWI_RETENTION_AUDIT_DAYS` days, 180 by default; 0 keeps
them forever ([configuration reference](/reference/configuration#piwi-retention-audit-days)).

## Limits

- **It starts with the upgrade that adds it.** Changes made before are not in it.
- **It is a table of Piwi's database**, so whoever can write to the database can change it. Export it, or read it
  through the API, to keep a copy elsewhere.
- **A change of settings names its fields, not their values.** A settings, project, environment, credential or
  connection event lists the fields that changed; the [credential log](./credentials#the-log) records every use of a
  credential.
- **Not every change is recorded.** Tags, report schedules, a person's own subscriptions and dashboards, and a project
  created by its first run's upload are not.
- **A failure to record an event never undoes the change.** It is written once the change is made, and a failure to
  write it is logged in the server's output.

## Try it in the demo

<DemoExamples />

## Related

- [Authentication](./authentication): signing in, and the instance roles
- [Access, roles and groups](./project-access): the roles and groups the log records changes of
- [API keys](./api-keys): the keys whose creation and revocation it records
- [Credentials](./credentials): the log of every use of a credential
