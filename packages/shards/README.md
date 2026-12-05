# @piwitests/shards

The balanced split of a sharded Playwright run, used by [Piwi](https://piwitests.dev): each test weighs its recent
duration, and the tests that share a lock, a serial describe or a file that is not fully parallel stay in one shard.

You do not call it yourself. Install it beside `@piwitests/reporter` and point the reporter's `shardTimings` option at
a timings file: each shard of the run then lists the suite, reads the file and computes the same split, with no
dashboard to ask.

```sh
npm install --save-dev @piwitests/shards
```

A timings file holds, for each test and Playwright project, its recent durations and how many of them needed a retry
(`{ kind: 'timings', version: 1, tests: [{ project, file, suitePath, title, durationsMs, retried, lastSeen }] }`).
Every shard of a run with `shardTimings` set writes its record to `piwi-shards/`, the tests it ran with their
durations, from which the next file is built. The option:
[`shardTimings`](https://piwitests.dev/reference/reporter-options#shardtimings).

License: [FSL-1.1-MIT](LICENSE). The reporter, which is MIT, never bundles this package: it loads it from your project
when a shard computes its split.
