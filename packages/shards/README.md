# @piwitests/shards

The balanced split of a sharded Playwright run, used by [Piwi](https://piwitests.dev): each test weighs its recent
duration, and the tests that share a lock, a serial describe or a file that is not fully parallel stay in one shard.

You do not call it yourself. Install it beside `@piwitests/reporter` and point the reporter's `shardTimings` option at
a timings file: each shard of the run then lists the suite, reads the file and computes the same split, with no
dashboard to ask.

```sh
npm install --save-dev @piwitests/shards
```

How the timings file is built and kept in CI:
[Balanced Playwright shards](https://piwitests.dev/features/test-selection#balanced-playwright-shards).

License: [FSL-1.1-MIT](LICENSE). The reporter, which is MIT, never bundles this package: it loads it from your project
when a shard computes its split.
