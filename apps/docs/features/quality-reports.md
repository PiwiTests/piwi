---
title: Quality reports
description: "The Analytics page as a document for readers who never open the dashboard: exports, report schedules, snapshots and the cost of a CI minute."
lang: en-US
---

# Quality reports

<Needs reporter />

A **quality report** is a document about the state of one or several projects over a period, written
for a reader who may never open the dashboard: a manager, a release owner, a client. It is not the
Playwright HTML report a run carries (the **run report**); it is the [Analytics](./analytics) page turned
into something you can send. This page covers the report: what it contains, exporting it, report schedules
and snapshots. The analytics dashboards a report renders are on [Dashboards](./dashboards).

## What a report contains

A report renders an [analytics dashboard](./dashboards) over a **scope**: the projects, branches,
environments, test filter and period of the analytics **Filters** block. Any saved analytics dashboard can be
exported and scheduled; four built-in ones are written for reports:

- **Executive**, for stakeholders, in plain words with no locators and no stack traces: a verdict,
  six headline numbers, the [pass rate](/guide/concepts#pass-rate) over time with the comparison period and your
  [timeline markers](./timeline-markers), what changed, what is being done (failure clusters fixed, assigned or
  ticketed, tests released from [quarantine](./flaky-tests#quarantine-with-a-way-out)). What changed names the metrics moving the wrong way, the
  projects failing run after run and the oldest open failure clusters, and leaves out what only engineers act on
  (timeouts, shared endpoints).
- **Engineering**, for the team that owns the suite: the executive report, then the flakiest tests,
  the failure clusters, wasted CI time, ownership, hand-back outcomes, regressions, CI time, the
  [combined coverage](./combined-coverage) trend (left out when no project in scope has coverage), the movers, the
  environments, the pass rate heatmap, the browser matrix and slow endpoints.
- **Team**, the engineering report for the tests one owner holds (`piwi:owner` or CODEOWNERS), offered
  when a test in scope has an owner.
- **Gaps digest**, the [Test Map](./scenario-gaps)'s weekly digest: the top five new gaps of each
  project, then open gaps by class and feature. A project that declined the Test Map is left out.

The engineering report ends with the same gap counts. **Overview**, the analytics page itself, can be
exported too.

Every report ends with a footer stating the scope, the branch and environment policies, the period and its
comparison, each metric's definition, and its limits: lists of tests reach back only as far as
[retention](/operate/storage#data-retention) keeps runs, and days are UTC.

### The verdict is built by rules

The opening sentence ("The pass rate on main fell 2.1 points to 95.8%, and 3 failure clusters were
fixed.") comes from fixed rules over the numbers, never from a model. Its tone is **good** at a pass rate
of 90% or more that did not drop by more than a point, **bad** under 50% or after a drop of 5 points or
more, **mixed** otherwise. When the [run success rate](/reference/metrics) is 20 points or more away from the pass
rate, a sentence says why. A trend draws every [timeline marker](./timeline-markers) a person created, and the three
automatic ones nearest its largest change.

## Exporting a report

Click **Quality report** on the Analytics page (the current scope) or on a project page (that project, last 30
days). The dialog previews the report; pick another dashboard or the language, then **Download**:

| Format | What you get |
|---|---|
| PDF | Vector text and charts, one numbered band per page, for a slide deck; text outside Western European characters prints as `?` |
| HTML | One self-contained file: inline charts, no script, no remote resource |
| Markdown | Tables, and a text sparkline (`▁▂▃▅▇`) under each series; pastes into Confluence, Jira or a pull request |
| Excel | An .xlsx workbook: a Summary sheet (the verdict, the headline numbers and their previous values), then a sheet per table named after its widget; numbers and dates are real cells, text never runs as a formula. Each section's **Excel** button downloads just that section |
| JSON | The report bundle itself, for scripts and BI tools |

A report grants no access: it covers only the projects its reader can open.

## Report schedules

A **report schedule** sends a quality report on its own. **Schedule…** on the Analytics page or in a
project page's menu opens the form with the filters on screen; **New schedule** on the **Quality
reports** page starts an empty one. A Contributor or above on the project, or an administrator, creates schedules.

<figure>
  <img src="/screenshots/report-schedules.png" alt="The Quality reports page: report snapshots and schedules">
  <figcaption>The Quality reports page: snapshots and schedules.</figcaption>
</figure>

- **When**: daily, weekly, every other week or monthly, at a time in the instance time zone (UTC when
  that setting follows each browser).
- **Which period**: the whole days since the previous report, so a weekly Monday schedule reports on
  Monday to Sunday; the first one covers the days since you created it. A period with no run is still
  sent, because a stopped pipeline is news.
- **Where**: email, Slack, Microsoft Teams or webhook [channels](./notifications). The first three carry a
  digest: the verdict and AI paragraphs, the first numbers and trend (an image in email), two lists, or a
  list-less dashboard's tables; a webhook gets the whole bundle as signed JSON. With **Share link** on, each report carries a
  [share link](./share-links#report-share-links) that opens it without an account.
  **AI narrative** adds paragraphs the AI model writes after the verdict, none while the schedule is muted.
- **Who receives it**: **Send to** lists each channel with its recipient (an address, the Slack or Teams
  channel its webhook posts to, a webhook's host, dashboard tabs) and whose it is: yours, global, or
  another person's. The schedules on the **Quality reports** page show the same, with each schedule's owner.

**Run now** sends the last complete period straight away; **Preview**, in the form, shows that report
before you save, as its email and as the full report, and sends nothing. **Mute** keeps the snapshots
and sends nothing; **Pause** stops the schedule. A failed firing retries once, 15 minutes later; the schedule shows
the failure until one succeeds. A section that could not be computed says so, and the rest is sent. Each firing covers the projects where its owner can write reports now (Contributor and above), and a report to someone's
own channel is dropped once they can no longer open every project it covers. A **global**
schedule covers every project, goes to global channels and needs an administrator.

<figure>
  <img src="/screenshots/report-schedule-preview.png" alt="The schedule form's preview: the email the Weekly executive report schedule would send now">
  <figcaption>Preview in the schedule form: the email the schedule would send now.</figcaption>
</figure>

The server checks schedules every five minutes; a firing missed while it was down happens at the next
check, for its own period. The [desktop app](./desktop) fires them while it runs; the demo
has no scheduler.


### Report snapshots

Every report sent is kept as a **report snapshot** with its numbers as they were: a report received in
March reads the same in June, whatever [retention](/operate/storage#data-retention) deleted since. The
**Quality reports** page lists them with how each was delivered, to read, download or
[share](./share-links#report-share-links). You see a snapshot
when you can open every project it covers. Snapshots go after `PIWI_RETENTION_REPORT_DAYS` days (365; 0
keeps them). Deleting a project deletes the snapshots about it alone and revokes the share links of every
snapshot that covers it.

<figure>
  <img src="/screenshots/report-snapshot.png" alt="A stored report snapshot: when it was generated and delivered, then the report: the verdict, the headline numbers, the pass rate over time, what changed and what is being done">
  <figcaption>A report snapshot: the report as it was generated.</figcaption>
</figure>

## Language

Reports come in English and French: by default the project's
[ticket language](./issue-tracking#language) over one project, else the instance locale. Test titles
and error messages stay as recorded.

## Cost of a CI minute

An administrator can give a CI minute a price in **Settings → Performance**: an amount and an ISO 4217
currency, such as 0.008 USD. `PIWI_CI_MINUTE_COST` (`"0.008 USD"`) pins it and makes the setting
read-only. Once set, every wasted-time number is followed by its cost, on the analytics page and in the
quality report; unset, only minutes show. The cost is one instance-wide value.

## From CI, an agent or a script

- The [`piwi report`](/reference/cli#report) command prints a report with an API key, so a scheduled CI
  job can post the Markdown every Monday:
  `npx @piwitests/reporter report --project checkout --period 7d --format md`.
  `--fail-on bad` makes it exit 1 on a bad verdict.
- The [MCP server](./mcp) offers `get_quality_report` (the bundle), `get_metric_trend` (one metric over
  time) and `compare_periods` (the headline numbers over two periods).
- The REST API renders, keeps and schedules reports. See the [API docs](https://piwitests.dev/demo/settings/api), or `/settings/api` on your
  instance.

## Turning reports off

Quality reports are an optional [capability](/operate/capabilities#declining-a-capability). Declining it in **Settings → Capabilities** hides
the *Quality report* and *Schedule…* actions and the *Quality reports* page, and drops `get_quality_report` from
the MCP tools; the analytics page and the metric tools stay, since analytics is core. A schedule or a
snapshot counts as use, so the capability stays on while one exists: delete them first.

## Try it in the demo

<DemoExamples />

## Related

- [Analytics](./analytics): the same metrics, explored on the page
- [Dashboards](./dashboards): a page of widgets kept for a team or a screen
- [Notifications](./notifications): the channels a scheduled report is sent through
- [Piwi CLI](/reference/cli#report): a report from CI or a script
