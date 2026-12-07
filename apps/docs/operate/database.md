---
title: Database
description: "SQLite by default or PostgreSQL for a shared instance, how to switch between them, what happens to a database another build ran, how it gives space back, and where retention and backups are covered."
lang: en-US
---

# Database

Piwi stores runs, test cases, executions, clusters and settings in a relational database. Two backends
are supported: **SQLite** (the default, zero configuration) and **PostgreSQL** (for multi-user or
high-concurrency deployments). Both are exercised by the project's CI on every commit, and migrations
run automatically on startup either way.

Test artifacts — HTML reports, traces, attachments — do **not** live here; they go to
[file storage](./storage).

## SQLite (default)

Nothing to configure. The database file is created at `.data/piwi.db` when the server starts, inside the
directory you mounted as `/app/.data` (container) or the working directory you ran from (`npx`).

Set `PIWI_DATABASE_PATH` to put it somewhere else. Its directory must already exist — Piwi creates `.data/`
itself only when `PIWI_DATABASE_PATH` is unset:

::: code-group

```bash [Docker]
docker run -p 127.0.0.1:3000:3000 -v $(pwd)/.data:/app/.data -e PIWI_DATABASE_PATH=/app/.data/custom.db phenx/piwitests-server:latest
```

```bash [.env]
PIWI_DATABASE_PATH=/custom/path/database.db
```

:::

SQLite allows one writer at a time. Piwi queues its own writes, and waits up to 5 seconds for a lock
held by another process (a script, a second server). That is ample for a team's test volume — a run
submission is a short burst of writes — but if you see `database is locked` under load, move to PostgreSQL. Run one dashboard
replica with either database: the SSE event bus is in-process ([Deployment](./deployment#resource-requirements)).

## PostgreSQL

Set `PIWI_DATABASE_URL` and Piwi uses PostgreSQL instead of SQLite, creating and migrating every table
on startup. PostgreSQL **14+**.

```bash
PIWI_DATABASE_URL=postgresql://user:password@localhost:5432/piwi_dashboard
```

`PIWI_DATABASE_PATH` is ignored while `PIWI_DATABASE_URL` is set. A ready-to-run Compose stack with a
`postgres:17-alpine` service is in the
[deployment guide](./deployment#docker-compose-with-postgresql).

To try it locally against a throwaway server:

```bash
docker run -d -p 5432:5432 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=piwi_dashboard postgres:17-alpine
```

### Connections

An instance opens **at most 10 connections** to PostgreSQL, and only as its queries need them. Set
`PIWI_DATABASE_POOL_MAX` to change that number, for instance below 10 on a server whose role is limited to fewer
connections:

```bash
PIWI_DATABASE_POOL_MAX=4
```

A `max` in the connection string (`?max=4`), then postgres.js's own `PGMAX`, set it too; `PIWI_DATABASE_POOL_MAX` wins
over both. A value that is not a whole number of at least 1 is left out, and one above 1,000 is lowered to 1,000, each
with a warning in the server's log.

### JIT compilation

Each connection turns PostgreSQL's JIT compilation off (`jit=off`, sent as the connection opens). With it on,
PostgreSQL compiles every query whose estimated cost passes `jit_above_cost`, at each run. The queries that read each
test's latest results leave out the runs that never count toward its history (Flake Lab and probe runs, bisect steps,
reproductions, private runs and incidents), and their estimate grows with the tests times those runs, which accumulate
while retention is off: with 300 tests and 20,000 such runs, resolving a test selection takes 812 ms with JIT and
40 ms without.

A connection pooler may not pass the parameter on. PgBouncer refuses it unless `jit` is in its
`ignore_startup_parameters`, and then drops it. When a connection with the parameter is refused and one without it is
accepted, Piwi keeps the second and logs a warning. Either way JIT then follows the server's setting, which you can
turn off for Piwi's database alone:

```sql
ALTER DATABASE piwi_dashboard SET jit = off;
```

## A database that ran another build

Releases only ever add migrations, in date order. A database that also ran a build from outside the
releases (a development branch, a preview image) can hold migrations this version does not ship, and
be missing some it does. On startup Piwi logs `The migration history of this database does not match
this build`, lists what differs, and repairs it in a single transaction:

- the migrations the database lacks are applied, including any dated before the latest one it ran;
- tables, columns, indexes and constraints the other build already created are kept, completed with
  the columns this version declares, and indexes are rebuilt from this version's definition;
- a unique index this version does not declare is dropped, since it would reject rows Piwi writes;
- the result is checked against the schema this version expects, then the migrations the other build
  recorded are removed from the history.

The log ends with `Migration history repaired` and the next start is a normal one. If the result would
still differ from the expected schema — a column only the other build has, `NOT NULL` without a
default, for instance — nothing is changed, and it fails like any migration
([what that does](./upgrading#what-happens-when-a-new-version-starts)) with `Migration
history repair failed` and the difference it found: restore a backup, or start from an empty database.

A database that is only **ahead** of this version, as after starting an older version on it, gets a
single warning, `applied migration(s) are not in this build`, and nothing else: see
[Downgrading is not supported](./upgrading#downgrading-is-not-supported).

## Switching backends

There is **no migration path between SQLite and PostgreSQL** — pointing an instance at a new backend
gives you an empty dashboard, not a converted one. Switch before you accumulate history you care
about, or accept starting fresh. Your file storage is unaffected either way.

## Retention and backups

- **Retention** — the nightly sweep prunes runs older than `PIWI_RETENTION_DAYS`, off by default. See
  [Data retention](./storage#data-retention).
- **Backups** — SQLite has an online-consistent backup recipe, PostgreSQL uses `pg_dump`. Both, plus
  what to copy alongside the database, are in [Backup & restore](./backup-restore).
- **Upgrades apply migrations automatically and they are forward-only.** Read
  [Upgrading](./upgrading) before bumping a version tag.

## Space reclamation

Deleting runs removes rows and stored files, but giving the pages they used inside the database back to the
filesystem depends on the backend:

- **SQLite with incremental auto-vacuum**, which every database Piwi creates has — the cleanup endpoint and the
  nightly retention sweep give the free pages back by themselves, 4 MB at a time with a checkpoint after each step:
  the write-ahead log (`piwi.db-wal`) grows by about 4 MB while no other connection holds it open for a read, and
  requests go on between the steps.
- **SQLite without auto-vacuum** (created by an older version: `PRAGMA auto_vacuum` reports `0`) — later writes reuse
  the free pages, but the file keeps its size. **Settings → Storage → Database space** shows the file's size and its
  free space, and **Compact the database** runs a full `VACUUM` once the move of the stored steps below has finished:
  it rewrites the file without the free pages and turns incremental auto-vacuum on, so the database reclaims space by
  itself from then on. The server answers no request while it runs, health checks included, and it needs free memory
  and disk about the size of the data that stays: 1.3 s and 155 MB for a 1.2 GB file holding 154 MB of data, about
  10 s per gigabyte that stays. A liveness probe or a proxy timeout shorter than that restarts the server mid-way,
  which rolls the compaction back, or reports a failure while it finishes. The cleanup API runs the same `VACUUM`, on
  the same condition, after its delete with `{ "olderThanDays": ..., "vacuum": true }`.
- **PostgreSQL** — freed space is reused by PostgreSQL's autovacuum; no manual action is needed.

The recorded steps of each test execution are stored gzip-compressed in a table of their own, about 14 times smaller
than as JSON text. On SQLite, steps still stored as JSON text in the executions' table are moved there at startup, in
the background and newest first, up to 200 executions and 8 MB of steps at a time with requests going on in between:
20,000 executions holding 1.2 GB of steps took 12 s. With incremental auto-vacuum, the freed space then goes back to
the filesystem (36 s for 1 GB), at the next start when a restart cuts the move or that step short; without it,
compacting the database gives it back. On PostgreSQL, steps stored as JSON stay where
they are.

## Related

- [Configuration reference](/reference/configuration#database) — every `PIWI_DATABASE_*` and retention variable
- [Storage & retention](./storage) — where reports, traces and attachments go
- [Deployment](./deployment) — Compose and Kubernetes, and [one-click deploy](./one-click-deploy) templates
- Changing the schema is a contributor task, not an operator one:
  [CONTRIBUTING.md](https://github.com/PiwiTests/piwi/blob/main/CONTRIBUTING.md)
