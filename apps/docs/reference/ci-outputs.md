---
title: CI outputs
description: "The step outputs, dotenv variables and JSON file the reporter writes after a CI run: the run URL, its status and its test counts."
lang: en-US
---

# CI outputs

The values the reporter hands to later steps of a CI job once the run lands, for each channel
[CI & sharding](/guide/ci#getting-the-run-url-back-out-of-ci) describes. Every channel is best-effort: a failure to
write one is logged, never fatal. The counts are of distinct tests: a test that timed out counts as failed, and a test
that passed on a retry counts as passed and flaky. They and the duration are those of the job's own Playwright process:
in a sharded run, each shard's job writes its shard's share, beside the run URL of the merged run.

## GitHub Actions step outputs

Written to `GITHUB_OUTPUT` of the step that runs Playwright: read them as <code v-pre>${{ steps.&lt;id&gt;.outputs.&lt;name&gt; }}</code>.

| Output | Value |
|---|---|
| `piwi_run_url` | The run's page on the dashboard |
| `piwi_run_id` | The run's id |
| `piwi_run_status` | `passed`, `failed`, `timedout` or `interrupted` |
| `piwi_failed_count` | Tests whose final attempt failed |
| `piwi_total_count` | Tests this job ran |
| `piwi_passed_count` | Tests that passed, flaky ones included |
| `piwi_flaky_count` | Tests that passed on a retry |
| `piwi_skipped_count` | Tests skipped |
| `piwi_did_not_run_count` | Tests that never started (a run stopped early, `maxFailures`) |
| `piwi_duration_ms` | This job's run length in milliseconds |
| `piwi_project_id` | The project's id |

The job summary shows the same counts on one line (`118 passed · 2 failed · 1 flaky · 4m 12s`) above the failed
tests, 20 at most with their links, the rest counted as "+N more".

## GitLab CI dotenv variables

Written to `piwi.env` (`PIWI_DOTENV_FILE` to change it), which a later job inherits once the job declares it as a
`dotenv` report:

| Variable | Value |
|---|---|
| `PIWI_RUN_URL` | The run's page on the dashboard |
| `PIWI_RUN_ID` | The run's id |
| `PIWI_RUN_STATUS` | `passed`, `failed`, `timedout` or `interrupted` |
| `PIWI_FAILED_COUNT` | Tests whose final attempt failed |
| `PIWI_TOTAL_COUNT` | Tests this job ran |
| `PIWI_PASSED_COUNT` | Tests that passed, flaky ones included |
| `PIWI_FLAKY_COUNT` | Tests that passed on a retry |
| `PIWI_SKIPPED_COUNT` | Tests skipped |
| `PIWI_DID_NOT_RUN_COUNT` | Tests that never started |
| `PIWI_DURATION_MS` | This job's run length in milliseconds |
| `PIWI_PROJECT_ID` | The project's id |
| `PIWI_CI_BUILD_URL` | The CI build's page, when the reporter detected it |

## The output file

Written where `outputFile` (or `PIWI_OUTPUT_FILE`) names, on any CI. The reporter removes it as a run begins, so a run
that reached no dashboard leaves none, never an earlier run's:

```json
{
  "runUrl": "https://piwi.example.com/test-runs/42",
  "runId": 42,
  "projectId": 3,
  "projectName": "checkout",
  "status": "failed",
  "ciBuildUrl": "https://github.com/acme/shop/actions/runs/123",
  "failedCount": 2,
  "totalCount": 124,
  "passedCount": 118,
  "flakyCount": 1,
  "skippedCount": 4,
  "didNotRunCount": 0,
  "durationMs": 252000,
  "failures": [
    {
      "title": "applies the discount code",
      "file": "tests/checkout.spec.ts",
      "retry": 1,
      "browser": "chromium",
      "repeatEachIndex": 0,
      "headline": "getByRole('button', { name: 'Pay' }) never became enabled",
      "url": "https://piwi.example.com/test-runs/42/locate?file=tests%2Fcheckout.spec.ts&title=applies%20the%20discount%20code&retry=1&browser=chromium"
    }
  ]
}
```

`failures` lists every test whose final attempt failed, with `url` the per-test link the log prints.

## Related

- [CI & sharding](/guide/ci): run the reporter in CI
- [CI merge gate](/features/merge-gate): read the output file to gate a merge
- [Reporter options](/reference/reporter-options): `outputFile` and the other options
