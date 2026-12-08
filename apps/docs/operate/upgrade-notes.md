---
title: Upgrade notes
description: "What particular Piwi upgrades change in the data an instance already holds on their first start, and what an administrator does about it."
lang: en-US
---

# Upgrade notes

Most upgrades only migrate the database schema ([what every start does](./upgrading#what-happens-when-a-new-version-starts)).
The ones below also change the data an instance already holds on their first start, or need an administrator to fix
something first.

## Project roles

On the upgrade that adds project roles, a migration turns each Reporter account into a Member with the Maintainer role
on the projects it could open, and each User account into a Member with the Viewer role, so nobody gains or loses a
right (see [Project access](./project-access#project-roles)). A database from before project access existed gets the
same roles on all projects, as that upgrade granted.

## Email addresses unique ignoring case

On the upgrade that makes email addresses unique ignoring case, a migration first looks for users whose addresses
differ only by letter case (`Bob@corp.com` and `bob@corp.com`), such as a second account an OAuth sign-in created for
someone who already had one. Piwi never merges accounts on its own: if it finds any, the migration fails like any
other ([what that does](./upgrading#what-happens-when-a-new-version-starts)) with an error that says so, lists the
user ids on PostgreSQL, and changes nothing. Fix it in the database, then restart:

```sql
-- The users that share an address
SELECT id, username, email FROM users
WHERE lower(email) IN (SELECT lower(email) FROM users GROUP BY lower(email) HAVING count(*) > 1);

-- For every user but one of each address
UPDATE users SET email = NULL, email_verified = 0 WHERE id = <id>;
```

When one is an account an OAuth sign-in created by mistake, clear its address, then delete it from **Settings →
Users** once the server runs: the person's next sign-in with that provider links their original account, if it verified
its address.

The same upgrade refuses invite, password reset and verification links emailed before it: send them again.

## Automatic markers

On the upgrade that marks a tooling version once per branch and environment, and reads two builds of one app version
as one version, the first start brings the stored [automatic markers](/features/timeline-markers#automatic-markers) in
line with those rules, once, in the background, after the runs have their environments:

- It deletes a _Playwright_ or _Reporter_ marker whose run is a private, Flake Lab, probe, bisect or reproduction run,
  or whose run, compared again with the runs stored before it on its branch and environment, brings no new version. A
  marker whose branch and environment have no earlier run left to compare with stays.
- It deletes a _Server_ marker whose every change is an app version that differs only after its first `+`.
- When no marker of the environment names a version a deleted tooling marker named, it marks that version again on the
  first run that brought it to its branch, if any did.

Manual markers, incident markers and an automatic marker someone edited stay. With `PIWI_AUTO_MARKERS=false`, or in a
project that declines the markers capability, the tooling markers stay too. The log gives the counts:
`Automatic markers brought in line with the marker rules: N removed, M added`.

## Related

- [Upgrading](./upgrading): how to upgrade safely, and what every start does
- [Backup & restore](./backup-restore): the backup to take before an upgrade
- [Timeline markers](/features/timeline-markers#automatic-markers): the rules of the automatic markers
