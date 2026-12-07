# Steps in their own table

How Piwi stores each execution's recorded steps outside `test_runs_cases`, compressed, so that a query reading any
other column of an execution stops reading the steps with it. It covers the new table, its one encoding, the readers
and writers that move to it, the background pass that moves the steps already stored, and how a SQLite database gets
the freed space back.

**Status.** Proposed 2026-12-07. The steps table, its reads and its writes are built (step 2 of the [plan](#plan)):
new executions store their steps there, and every reader falls back to the inline column. The move of the stored steps
on SQLite and the space it frees (step 3) remain; PostgreSQL, measured, keeps its stored steps inline. Whether the
inline column is dropped is D73 of [1.0-stabilization.md](1.0-stabilization.md). It builds on two pieces of
[#1801](https://github.com/PiwiTests/piwi/pull/1801), merged the same day: `reclaimSpace` frees pages in steps of
100 MB with a checkpoint between them, and the run page loads step events only when its Timeline tab opens. That pull
request also reads the run browsers and the usual durations from the unique index, without the row, which removes two
of the worst cases measured below; this record fixes the rest. It answers
[#1795](https://github.com/PiwiTests/piwi/issues/1795) and [#1798](https://github.com/PiwiTests/piwi/issues/1798),
with a different design (see [Alternatives](#alternatives-considered)).

## Summary

`test_runs_cases.steps` holds an execution's steps as JSON text, 62 KB per row on average in a large database, and it
sits tenth of about forty columns. In SQLite, a row that large spills into a chain of overflow pages, and reading any
column stored after `steps` (`browser_name`, `created_at`, `parallel_index`, `step_events`...) can read the whole chain
first. In a database without auto-vacuum, a page that reads 1,000 executions reads 62 MB to show a few MB of data. And
the steps take most of the file: 2.5 GB of a 5.5 GB database in [#1795](https://github.com/PiwiTests/piwi/issues/1795).

The steps move to a table of their own, **`test_runs_case_steps`**: one row per execution, keyed by its id, holding
the steps compressed with gzip. Every reader goes through one helper, which reads that table first and the inline
column second, so rows not moved yet stay readable. New executions are written there only. On SQLite, a background
pass started after startup moves the stored steps in batches of 200, and a database created with incremental
auto-vacuum then gets the freed pages back in steps. The steps shrink about 14 times: 2.5 GB becomes about 175 MB.

## The problem

Measured on 7 December 2026 with SQLite 3.45.1 (the app's libSQL), on a database built from the real migrations:
20,000 executions over 20 runs, steps taken from 511 real results captured through the reporter, 1.19 GB of steps,
59 KB per row. Each cell gives the warm time and the bytes the process read (`rchar`), the two figures that transfer to
another disk. "After" is this design: steps moved, step events inline, measured once `incremental_vacuum` had run.

| Query                                         | Without auto-vacuum | Incremental auto-vacuum | After         |
| --------------------------------------------- | ------------------- | ----------------------- | ------------- |
| Distinct run and browser of 20 runs           | 227 ms, 1.25 GB     | 48 ms, 130 MB           | 27 ms, 82 MB  |
| Run and browser of 20,000 executions          | 251 ms, 1.25 GB     | 53 ms, 130 MB           | 37 ms, 82 MB  |
| Usual durations (`runUsualDurations`)         | 254 ms, 1.14 GB     | 61 ms, 125 MB           | 51 ms, 78 MB  |
| One run page (`getTestRun`, 1,000 executions) | 22 ms, 62.5 MB      | 12 ms, 6.7 MB           | 11 ms, 4.3 MB |
| One execution's steps, decoded and parsed     | 0.4 ms, 47 KB       |                         | 0.5 ms, 12 KB |

- **Without auto-vacuum, the cost grows with the database, not with what a page shows.** Databases created before
  Piwi set incremental auto-vacuum stay that way: a full `VACUUM` alone does not change the mode.
- **With incremental auto-vacuum, the gain on reads is smaller** (1.1 to 1.8 times warm): SQLite finds the next overflow
  page in the pointer map without reading it, when the chain is contiguous. These databases were filled in one go; a
  database that has lived through deletions and `incremental_vacuum` has scattered chains and sits between the two
  columns. That was not measured.
- **Without auto-vacuum, the move was measured with step events moved too**: 18 to 45 ms and 54 MB for the first three
  rows, 9 ms and 2.8 MB for the run page. Steps alone were measured only with incremental auto-vacuum.
- **#1801 covers the first and third rows** without this change: they now read the unique index alone. Every other
  query that reads a column after `steps` still pays, and new ones will.
- **Without auto-vacuum, cold reads gain only after a full `VACUUM`.** The leaves of `test_runs_cases` stay
  scattered among the freed pages until a `VACUUM`: the cold run page went from 40 ms to 42 ms after the move, and to
  11 ms after a `VACUUM`. With incremental auto-vacuum, the cold distinct browsers went from 1,444 ms to 876 ms after
  `incremental_vacuum`.
- **Space is the gain every SQLite database gets**: 1.19 GB of steps take about 83 MB once compressed.
- **PostgreSQL does not have the read problem**: `steps` is `jsonb`, stored out of line and compressed (TOAST) past
  2 KB, so a read of another column never touches it.

## What this rests on

- **`reclaimSpace`** (`server/utils/retention.ts`) runs `incremental_vacuum` in steps of 100 MB with a passive
  checkpoint between them, so the WAL stays near 100 MB instead of growing to the size freed (1.14 GB in one step).
- **The startup passes** of `server/database/index.ts` (`backfillAnalyticsRollups`, `backfillTraceResourceLinks`)
  start after the database opens, without blocking it, and mark their completion with an app setting. The demo runs its
  own when its database opens, the rollups backfill among them (`app/demo/db.client.ts`).
- **Step events load on demand** (`GET /api/test-runs/:id/step-events`), so the run page's main read leaves them out.
- **Async compression on the server** (`zlib` through the thread pool), as `compressResource` and `buildCompressedZip`
  do since #1801.

## Design

### The steps table

```
test_runs_case_steps
  execution_id  integer / bigint  primary key, references test_runs_cases.id on delete cascade
  steps         blob / bytea      not null, gzip of the steps' JSON text
```

- **One row per execution, or none.** An execution with no steps has no row; the row is the steps, nothing else.
- **`steps` is the last column**, so any column added later is read without it.
- **Both dialects get it**, through `schema.sqlite.ts` and `schema.pg.ts` and generated migrations. The migrations
  create the table only: they copy nothing.
- **Deleting an execution deletes its steps** through the foreign key. The demo's sql.js database does not enforce
  foreign keys, so the paths the demo shares that delete executions by hand (`app/demo/api/test-runs.ts`,
  `shared/handlers/projects.ts`, `shared/handlers/import-runs.ts`) delete the steps rows of the same runs first
  (`deleteStepsOfRuns`); the retention sweep runs on the server alone and relies on the cascade.

### One encoding

- **gzip, level 6, everywhere.** On the real steps it compresses 14.3 times, at 4.7 to 6 ms per MB, and decompresses at
  1.1 to 1.3 ms per MB. It is the one codec Node and every browser read natively, which the demo needs.
- **No encoding column.** gzip data starts with the bytes `1f 8b`; a later codec is told apart by its own magic number,
  as the trace resource pool does (`decodeResource`).
- **One module, `server/utils/execution-steps.ts`, encodes and decodes**, through the web streams API
  (`CompressionStream('gzip')`, `DecompressionStream`), which Node and the demo's service worker both have: the server
  and the demo write the same bytes, and Node runs the compression on its thread pool. On the real steps it ran about
  1.7 times slower than calling `zlib` directly, for the same output. Nothing else compresses or parses stored steps.

### Reading

- **`readExecutionSteps(db, executionIds)`** returns a map from execution id to its steps (or `null`). It selects, in
  chunks, the packed steps from `test_runs_case_steps` and, only for an execution without a row there, the inline
  column, in one query:

  ```sql
  SELECT trc.id, s.steps AS packed, CASE WHEN s.execution_id IS NULL THEN trc.steps END AS inline
  FROM test_runs_cases trc LEFT JOIN test_runs_case_steps s ON s.execution_id = trc.id
  WHERE trc.id IN (...)
  ```

  A row in the steps table always wins over the inline value: that is the rule the move relies on. `readStepsOf` reads
  one execution's, and `hasStepsSql` is the condition "has steps in either place" for a query that filters on it.

- **Every reader moves to it** (the inventory at the time of writing):
  - server: `branch-failures.ts`, `locator-usages.ts` (three reads), `ai-context.ts` (two),
    `integrations/documents.ts`, `video-actions.ts`, `probes.ts`, `run-videos.ts`, `url-patterns.ts`, `perfetto.ts`,
    `flaky-classify.ts`, `execution-bug-report.ts`;
  - shared handlers: `failure-clusters.ts`, `test-cases.ts` (four reads);
  - demo: `app/demo/api/diagnosis-context.ts` (two reads).
- **No whole-row select of `test_runs_cases`.** The ones in `server/utils/mcp/tools.ts` (three) and
  `shared/handlers/test-cases.ts` (five) read `executionColumns` (every column but the inline steps), or
  `readExecution`, which adds the steps read through the helper. A whole-row select would return `null` steps for
  every moved execution, silently.
- **A test keeps it that way**: `tests/unit/execution-steps-access.test.ts` scans `server`, `shared` and `app` and
  fails on `testRunsCases.steps` or the steps table outside `execution-steps.ts` and the schemas, and on a select of
  every column of `test_runs_cases`.

### Writing

- **New steps go to the steps table only**; the inline column is never written again (`steps: null`).
  - `persistRunCases` (`server/utils/persist-run-cases.ts`), after its insert, stores through `saveBatchSteps` the
    steps of every execution of the batch that has none yet, found by the unique `(run, case, repeat, retries,
    browser)` key: those the insert created, and those an earlier request stored without reaching its steps, so a
    batch sent again repairs them, as `settleFinalAttempts` repairs the final attempts. It compresses only those, 8 at
    a time: each open gzip stream holds about 256 KB of zlib state. Between the insert and that write, a new
    execution reads with no steps.
  - The demo's ingest (`app/demo/api/reporter.ts`) does the same through the shared module.
- **`hideSecretShapesInStoredErrors`** (`server/utils/error-secrets-backfill.ts`) keeps reading and rewriting the
  inline column alone: it hides secrets in the errors stored before ingest hid them, and the steps table holds only
  steps ingest has hidden. The access test names it as the one exception.
- **`map-wire-case.ts` keeps the steps as an array**: compression happens where the row is written, never on the wire.

### Moving the stored steps

A startup pass, `moveInlineSteps`, beside `backfillAnalyticsRollups`, on SQLite and in the demo:

- **Skipped once done**: the app setting `executionSteps.moved` holds the date it finished. Until then, each start
  resumes from the data itself: a row whose inline `steps` is not null has not moved.
- **Batches of 200 executions, newest first**, so the runs people open most read fast soonest. Each batch reads its
  rows' ids and inline steps (`WHERE id < :cursor AND steps IS NOT NULL ORDER BY id DESC LIMIT 200`; the null check
  reads the record header, not the overflow chain), compresses them outside any transaction, then in one short write
  transaction inserts the steps rows with `ON CONFLICT DO NOTHING` and sets the inline column to null for those ids.
  A steps row written meanwhile by an ingest is kept, as the reader would.
- **A pause between batches** (`setImmediate`, then a few milliseconds), so requests and ingests take the write lock
  in between. Measured per batch of 200: the write lock held 4.2 ms at the median and 39 ms at most, and the WAL at
  most one batch (5.4 MB), with no reader holding an old snapshot.
- **Started after the startup pass that rewrites steps** (`hideSecretShapesInStoredErrorsOnce`), so the two never run
  on the same rows at once.
- **On a failure, the pass logs and stops**; the next start resumes it.

The move was measured with zstd level 9: 1.19 GB in 13 s, 85 % of it compressing. gzip-6 compresses about twice as
fast, so the same move should take less; step 3 measures it again with the codec it ships.

### Getting the space back

- **On a SQLite database with incremental auto-vacuum**, the pass calls `reclaimSpace` once it has moved everything:
  1.11 GB freed in 8.7 s with the WAL at 105 MB at most. The nightly retention sweep calls it too, so an interrupted
  reclaim finishes there.
- **On a SQLite database without auto-vacuum** (created before Piwi set it), the freed pages are reused by later writes
  but the file keeps its size until a full `VACUUM`: `DELETE /api/admin/cleanup` with `vacuum: true`. After the move,
  that `VACUUM` rewrites only what is left (1.9 s, RAM and WAL about 115 MB in the measure, against 6 s and 1.4 GB of
  RAM before the move): it builds the new file in memory, so it needs about as much RAM as the data that stays. The
  docs (`apps/docs/operate/database.md`) say when to run it.
- **That `VACUUM` also turns incremental auto-vacuum on** (`PRAGMA auto_vacuum=INCREMENTAL` just before it, which only a
  `VACUUM` applies to an existing database), so the database reclaims space by itself from then on, as a new one does.
- **PostgreSQL** reuses the space through autovacuum; nothing to do.

### The demo and the seed

- **The seed keeps writing steps inline.** Its load-time rebase shifts every step's `startTime` with SQL
  (`shiftJsonMs`), which cannot reach inside compressed data. The demo then runs `moveInlineSteps` when its database
  opens, as it runs the rollups backfill: the seeded steps are compressed in the browser (a few MB), and the move and
  the inline fallback stay exercised by every demo visit.
- **`app:seed:dev` loads the seed inline too**, so the next dev server start runs the move on it.
- **The demo's ingest writes to the steps table**, as the server's does.

### PostgreSQL

- **The same table and the same code paths**, so a reader never asks which dialect it runs on. New executions store
  gzip `bytea` instead of `jsonb`: on the same steps gzip compressed 14.4 times and pglz 8.5 times, so new rows take
  less room.
- **The stored rows stay inline.** Measured on PostgreSQL 16 with 4,000 executions built from the real steps (129 MB
  of JSON), half inline and half in the steps table, read through the helper (warm, median):

  | Read                     | `jsonb` inline (pglz) | gzip `bytea` |
  | ------------------------ | --------------------- | ------------ |
  | One execution's steps    | 0.61 ms               | 0.94 ms      |
  | 500 executions' steps    | 73 ms                 | 119 ms       |
  | Stored size of the 2,000 | 7.6 MB                | 4.5 MB       |

  The steps table saves 40 % of the steps' space there and reads them about 1.5 times slower (decompressing in
  JavaScript, and `bytea` travels as hex text). No read of another column gains, since TOAST keeps `jsonb` out of the
  row already. So the move does not run on PostgreSQL: its stored steps stay inline and are read through the fallback,
  and new executions use the steps table, so both dialects share one write path.

## Decisions

- **D1. A table of their own, not `case_payloads`.** `case_payloads` saves space by sharing identical text between
  executions of a project; steps carry timestamps and durations, so no two executions share them, and a payload row
  would add a hash and a project id for nothing. The database guide's rule for large per-case text is updated to name
  the steps table as the place for an execution's steps.
- **D2. `step_events` stays inline.** They are small (690 bytes per row, compressing only 3.2 times): a run page that
  read them from the new table and decompressed them took 36 to 40 ms warm for 1,000 executions, against 11 ms with
  them inline. #1801 already loads them on demand.
- **D3. gzip, not zstd.** zstd level 9 compresses 17 times against 14.3, but no browser decompresses it, and the demo
  would need a decoder bundled to store 16 % less.
- **D4. A background move in batches, not a migration.** A migration that copies the steps and drops the column in one
  transaction held the write lock for 7.6 s, grew the WAL to 1.31 GB and the file by 2.53 GB at its peak on 1.19 GB of
  steps (about 5.3 GB of extra disk for the reporter of #1795), before any `VACUUM`. In batches, startup is not delayed,
  the WAL stays at one batch and the disk never grows.
- **D5. The inline column stays until 1.0 decides.** Once the move has run, it is null in every row, which costs one
  byte of record header. Dropping it is a table rewrite in SQLite, and safe only once the move has finished on every
  database: D73 of [1.0-stabilization.md](1.0-stabilization.md).
- **D6. A SQLite database without auto-vacuum is converted, and shows what it would free.** The full `VACUUM` an
  administrator runs turns incremental auto-vacuum on, and the storage settings page shows the free pages a `VACUUM`
  would return, so the space comes back once and by itself afterwards.

## Alternatives considered

- **Steps as `case_payloads` rows** (#1795): see D1.
- **Rebuild `test_runs_cases` without the two columns** (#1798): the one-transaction cost of D4, on the whole table, at
  startup or in a migration.
- **Keep the steps inline, compressed**: the row shrinks to a few KB, but 12 % of the real steps still take more than a
  4 KB page once compressed, and every column after `steps` keeps paying for whatever stays in the chain.
- **Move `steps` to the end of the table**: SQLite cannot reorder columns without rebuilding the table, and a column
  added later would land after it again.
- **No compression**: the move alone gives the reads the same speed, but frees no space (1.22 GB of steps take
  1.22 GB in the new table), and the write lock per batch of 200 was 73 ms at the median instead of 4.

## Plan

1. **This proposal.** Built with step 2, in one pull request.
2. **Steps table, reads and writes.** Built. Schema and generated migrations in both dialects; `execution-steps.ts`
   (codec, `readExecutionSteps`, `readExecution`, the write helpers); every reader and writer listed above; the
   whole-row selects; the access test; the demo's ingest and its deletes; the database guide's rule. Readers fall back
   to the inline column, so stored data is untouched. PostgreSQL measured: its stored steps stay inline.
3. **The move and the space.** `moveInlineSteps` on SQLite and in the demo, `reclaimSpace` at its end, the
   `executionSteps.moved` setting, the full `VACUUM` turning incremental auto-vacuum on, the free pages on the storage
   settings page, the docs page on space reclamation, and the move measured again with gzip on a large database. It
   moves this record to `adr/`.

## Open questions

- **Drop the inline column, and when?** D73 of [1.0-stabilization.md](1.0-stabilization.md).
- **Store new PostgreSQL steps inline again?** The steps table costs PostgreSQL about 1.5 times the read time for 40 %
  less space. If a measure of a real PostgreSQL instance shows the reads matter more, ingest could keep `jsonb` there,
  at the cost of a write path per dialect.

## Measurements

Benchmark of 7 December 2026, on a 4-core VM, SQLite 3.45.1 (libSQL), 20,000 executions, 1.19 GB of steps.

| Measure                                   | Value                                                           |
| ----------------------------------------- | --------------------------------------------------------------- |
| Real steps per execution (511 captured)   | 31 KB mean, 15 KB median, 92 KB p90, 192 KB max                 |
| gzip-6 on the real steps                  | 14.3x; 4.7 to 6 ms per MB to compress, 1.1 to 1.3 to decompress |
| Bytes read per execution, column after it | 62.5 KB without auto-vacuum, 4.1 KB after                       |
| Move, batches of 200 (zstd-9)             | 13 s; write lock 4.2 ms median, 39 ms max; WAL at most 5.4 MB   |
| Move with a reader holding a snapshot     | WAL 127 MB (everything written since the snapshot)              |
| `incremental_vacuum` in one step          | 1.13 GB freed in 8.4 s; WAL 1.14 GB                             |
| `incremental_vacuum` in steps of 100 MB   | 8.7 s; WAL 105 MB                                               |
| Full `VACUUM` after the move              | 1.9 s; RAM and WAL about 115 MB                                 |
| One transaction, copy then `DROP COLUMN`  | 7.6 s write lock; WAL 1.31 GB; 2.53 GB of extra disk            |
