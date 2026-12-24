/**
 * Single source of truth for every inline-help hint shown by `HelpHint`.
 *
 * Keying by a stable dotted topic id keeps copy consistent and auditable, makes
 * future i18n trivial, and turns a missing/typo'd key into a compile-time error
 * at the call site (the `help` prop is typed as `HelpTopicKey`).
 *
 * Copy rules: 1–2 sentences, sentence case, American English. The text is
 * Markdown (rendered by `renderHelpMarkdown`): wrap identifiers, commands and
 * patterns in `code`. When a hint can't stay short, lead with one sentence and
 * break the rest into a `- **Label** — …` list, one line per array entry
 * joined with `\n`. The `doc` field
 * is a docs page + optional `#anchor` passed through `docsUrl()`; omit it when
 * no docs section exists yet (text-only hint). The optional `recipe` links the
 * recipe that answers the question the block raises, labeled with that
 * question. The `envVars` field lists the
 * `PIWI_*` environment variable(s) that override the setting; it is typed as
 * `PiwiEnvVarName[]` so a typo is a compile error (see `shared/piwi-env-vars`).
 *
 * Shared so the server reads it too (the assistant's `explain_setting` tool);
 * `app/utils/help-content.ts` re-exports it, so the app auto-imports it.
 */
import type { PiwiEnvVarName } from '#shared/piwi-env-vars';

export interface HelpTopic {
  /** Optional bold heading shown at the top of the popover. */
  title?: string;
  /** 1–2 sentence explanation, in Markdown. */
  text: string;
  /** Docs page + optional `#anchor` (passed to `docsUrl()`); omit if none. */
  doc?: string;
  /**
   * The recipe that answers the question this block raises, shown under
   * "Learn more" as a second link labeled with the recipe's question.
   */
  recipe?: { question: string; doc: string };
  /**
   * `PIWI_*` environment variable(s) that override this setting (env always
   * wins; the UI shows the field read-only when set). Listed in the popover so a
   * system admin knows which env var backs this setting. Omit for settings that
   * are not env-overridable (DB-only, informational, etc.).
   */
  envVars?: PiwiEnvVarName[];
}

export const HELP_TOPICS = {
  // ── Issue tracking ──────────────────────────────────────────────────────
  'integrations.create-issue': {
    title: 'Create issue',
    text: 'File a Jira issue from this failure, with the fix plan as its body. Piwi links it to the failure’s cluster as its known issue, so the key shows on the cluster page, on every execution of the cluster, in the inbox, Slack, email and PR comments. Filing again for the same cluster, from its page or one of its executions, names the issue already filed until that issue is Done or unlinked; then it files a new one, and a Done issue stays linked. A filing Jira refused shows beside the ticket on both pages, with Jira’s reason. The modal offers to link an existing issue instead.',
    doc: 'features/issue-tracking#what-it-does-exactly',
  },
  'integrations.required-fields': {
    title: 'Required Jira fields',
    text: 'Fields the Jira project requires for this issue type, beyond what Piwi fills (summary, description, labels, assignee). A value set in the project settings fills every issue filed from the project; the create modal shows each one, and a create that would leave one empty is refused before Jira is called. A field Jira fills by default reads “Jira’s default” while empty and never holds the create back. You can also set any optional field, such as components or a parent, in the settings for every issue or in the create modal with Add a field for one. The fix and reopen transitions can require fields too, such as a resolution: set them under each transition.',
    doc: 'features/issue-tracking#required-jira-fields',
  },
  'integrations.known-issue': {
    title: 'Known issue',
    text: 'The tracker issue this cluster is tracked by: the newest Jira issue, or issue on a connected tracker, linked to it. Linking or filing another keeps the earlier one linked, and the new one takes its place. Its key and status show on the cluster page’s Issue line, at the end of an execution’s Cluster line, and wherever the cluster is listed.',
    doc: 'features/issue-tracking#the-key-travels',
  },
  'integrations.run-scope': {
    title: 'Runs that write to the ticket',
    text: 'The runs whose results comment on, move or update a tracked issue: the fix, regression and still-failing notes, the transitions and the description updates.\n\n- **Branches** — names or `*` patterns (`release/*`)\n- **Default branch** — the project default branch, whatever it is named\n- **Environments** — the project’s environments, or typed keys and `*` patterns, each matching an environment’s key or an alias, ignoring case\n\nNothing named means every run. A run from an editor, a lab run, a bisect step or a reproduction never writes, nor does a developer run of part of the suite.',
    doc: 'features/issue-automation#the-runs-that-write',
  },
  'integrations.auto-create': {
    title: 'Automatic creation',
    text: 'After each run, Piwi files an issue for each failure that meets a rule, counting only the runs the rule names.\n\n- **Occurrences, Runs** — how often it failed, and in how many distinct runs\n- **Days** — how long since the first occurrence counted\n- **Test tags** — only failures of tests carrying one of them\n\nA failure that is snoozed, looks flaky, is already tracked or that an open issue already carries the labels of is never filed, and the daily cap holds. Preview shows what the rules file before you save.',
    doc: 'features/issue-automation#automatic-creation',
  },
  'integrations.test-management': {
    title: 'Test management binding',
    text: 'Matches this project’s tests against the test cases of a project in Zephyr Scale Cloud. A finished CI run of the whole suite is sent as one test run, one result per test case key.\n\n- **Dry run** — on for a new binding; a run’s page shows what would be sent and nothing reaches Zephyr Scale\n- **Where a test’s case key comes from** — its tags, its external ID, or both\n- **Catalog** — the keys, names and statuses of the project’s test cases, read daily and with Refresh catalog\n- **Mapping summary** — how the last complete run’s tests map onto that catalog',
    doc: 'operate/zephyr-scale#bind-a-project',
  },
  'integrations.test-management-run-name': {
    title: 'Test run name',
    text: 'The name a test run in Zephyr Scale Cloud gets for each Piwi run. It must contain `{runId}`, so each run has its own name.\n\n- `{branch}`, `{environment}` — where the run happened\n- `{runId}` — the Piwi run number\n- `{commit}`, `{date}`, `{ciBuild}` — the commit, the day and the CI build of the run',
    doc: 'operate/zephyr-scale#the-test-run-name',
  },

  // ── Home ──────────────────────────────────────────────────────────────
  'home.project-health': {
    title: 'Project health',
    text: 'Every project at a glance — run history bars and a tendency badge, starred projects first (the star beside a name), so you can immediately see which project needs attention. Only full runs count, and a run in progress counts once it ran to its end: an interrupted or cancelled run shows in the bars and counts nowhere else.',
    doc: 'features/ui-overview#home',
  },
  'home.get-started': {
    title: 'Reporter setup',
    text: 'Every path ends in the same setup: `wrapConfig` around your Playwright config and the capture fixtures in your specs. The reporter entry alone keeps your runs; the two add the failure evidence, the network and console capture and locator healing.',
    doc: 'guide/getting-started#_2-connect-your-suite',
  },
  'home.failure-inbox': {
    title: 'Failure inbox',
    text: "A queue of the failures you still owe a decision. Switch queues to focus — new since you last looked, mine, needing a ticket, regressions, fixes that didn't hold, quarantines ready to release, merge suggestions. Failures seen in developers' local runs and never in CI stay out until you show them. Triage from the row or the keyboard: j / k move, x select, r resolve, i ignore, q quarantine, a assign, s snooze, l link, c create issue, o open.",
    doc: 'features/failure-inbox',
  },
  'home.flake-lab': {
    title: 'Flake Lab queue',
    text: 'Flaky tests the Flake Lab can move forward: a reproduced flake whose fix waits for a verify, then a flaky test whose top suspect no experiment has tested. Run the command from the project root, or from the code lens in your editor.',
    doc: 'features/flake-lab#from-the-editor-and-the-failure-pages',
  },
  'cluster.state': {
    title: 'Cluster state',
    text: 'One sentence with one verb for where this cluster stands — still failing, fixed and verified, fixed while the diagnosed patch still applies at the commit of the fix (the change may not be in the code yet), stopped failing, regressed, resolved, ignored, snoozed or quarantined — with the single action that reconciles it, unless the Next line offers it. Triage sets the status, a note and the assignee; Snooze hides it from the inbox without changing the status.',
    doc: 'features/failure-clusters#the-state-line',
  },
  // What changed, when the configuration is what is missing.
  'cluster.scm-no-commit': {
    title: 'Commit not recorded',
    text: 'The runs record no commit, so Piwi has no range to read. The reporter reads the commit from the Git checkout the tests run in (`collectScmInfo`, on by default): run them from a clone of the repository.',
    doc: 'guide/source-control#troubleshooting',
  },
  'cluster.scm-no-repository': {
    title: 'Repository unknown',
    text: 'The runs record their commits but no repository URL, so Piwi cannot list the commits in this range. The reporter takes the URL from the `origin` remote of the checkout the tests run in; until it has one, **More actions › Copy git log** lists the range in your own clone.',
    doc: 'guide/source-control#troubleshooting',
  },
  'cluster.scm-unsupported-host': {
    title: 'Host not supported',
    text: 'Piwi reads commits from GitHub, Bitbucket, GitLab and the self-hosted GitLab hosts you list. For another host, **More actions › Copy git log** lists the range in your own clone.',
    doc: 'guide/source-control#troubleshooting',
    envVars: ['PIWI_SCM_GITLAB_HOSTS'],
  },
  'cluster.scm-fetch-failed': {
    title: 'Changes not read',
    text: 'Piwi knows the range, but the host did not return its commits: a private repository needs an SCM credential (the project’s **Source control** settings, or **Settings → Source control**). On the desktop app, run `git fetch` in the linked folder.',
    doc: 'guide/source-control#troubleshooting',
  },
  'cluster.scm-host-error': {
    title: 'Host error',
    text: 'Piwi asked the host for the commits in this range with the SCM credential set, and the host answered with the error the line shows. A 403 or a 404 means its token cannot read this repository: give it read access to the repository contents. A rate limit or a server error passes with time: open the cluster again later. Until then, **More actions › Copy git log** lists the range in your own clone.',
    doc: 'guide/source-control#troubleshooting',
  },

  // ── Analytics ─────────────────────────────────────────────────────────
  'analytics.insights': {
    title: 'Insights',
    text: 'Auto-generated findings over the selected period — missed targets, pass-rate drops, failing streaks, stale clusters, wasted CI time, a growing time to fix, a shrinking suite, a growing quarantine, one owner holding most open failure clusters. Ranked by severity; click one to jump to the source.',
  },
  'analytics.portfolio': {
    title: 'Portfolio health',
    text: 'Every project over the selected period: pass rate with its change vs the previous period, flaky volume, open failure clusters, and the latest run. Worst health sorts first.',
  },
  'analytics.heatmap': {
    title: 'Pass rate heatmap',
    text: 'Each cell is the pass rate of one project over one time bucket (its tests that passed over those that passed or failed): green at 90% or more, amber from 50%, red below 50%, gray when no test passed or failed. A cell is one UTC day, or a wider bucket on long periods.',
  },
  'analytics.wasted-time': {
    title: 'Wasted CI time',
    text: 'Minutes that produced no signal: time inside wait steps plus time executing attempts that ended failed or timed out. The strongest argument for fixing slow waits and flaky tests.',
  },
  'analytics.flaky-leaderboard': {
    title: 'Flakiest tests',
    text: 'The tests that passed on a retry in the period, across all projects, sorted by impact: the CI minutes they wasted and the runs they flaked in. The flake rate is the share of their runs that needed a retry.',
    doc: 'features/flaky-tests#flaky-test-detection',
  },
  'analytics.cluster-landscape': {
    title: 'Failure clusters',
    text: 'Open failure clusters across all projects — the biggest and oldest unresolved root causes. Clusters outlive run retention, so this works on long horizons.',
    doc: 'features/failure-clusters#how-failures-are-grouped',
  },
  'analytics.regression-velocity': {
    title: 'Regression velocity',
    text: 'How much new breakage each period introduces: tests that passed in a baseline and now fail (regressions), plus tests that turned flaky. Rising bars mean quality debt is accumulating.',
    doc: 'features/flaky-tests#regression-signals',
  },
  'analytics.suite-growth': {
    title: 'Suite growth',
    text: 'How many tests the suite has over time (the highest test count one run reported in each bucket), and the share of them skipped or not run. A growing suite whose skipped share grows too is adding tests nobody runs.',
    doc: 'reference/analytics-widgets#which-way-it-is-going',
  },
  'analytics.coverage-trend': {
    title: 'Coverage trend',
    text: 'The share of executable lines the suites ran together (the unit-test reports uploaded for each commit and the Playwright runs), at the commit whose coverage arrived last in each bucket, summed over the projects in scope. Kept per day, so it outlives the reports it came from.',
    doc: 'features/combined-coverage#over-time',
  },
  'analytics.flaky-debt': {
    title: 'Flaky debt',
    text: 'Whether flakiness is going down: flaky occurrences per run in each bucket (from the daily rollups, so over any window), the distinct tests that passed only on a retry (from the stored runs, so only as far back as retention keeps them) and the tests in quarantine at the end of each bucket.',
    doc: 'reference/analytics-widgets#which-way-it-is-going',
  },
  'analytics.time-to-fix': {
    title: 'Time to fix',
    text: 'How fast failures get fixed: failure clusters opened and fixed per bucket, the median and 90th-percentile time from first failure to fix over the clusters fixed in the period, the share of those fixes that held, and the open clusters by age. Failure clusters outlive run retention, so this reaches as far back as they do.',
    doc: 'reference/analytics-widgets#where-the-pain-is',
  },
  'analytics.ownership': {
    title: 'Ownership',
    text: 'One row per owner: the open failure clusters assigned to them, and the flaky tests and wasted CI minutes of the tests they own (their `piwi:owner` annotation), with the median time to fix of the clusters they fixed. The Unowned row holds everything nobody is assigned to or owns. Test counts reach back only as far as retention keeps runs.',
    doc: 'reference/analytics-widgets#where-the-pain-is',
  },
  'analytics.environment-comparison': {
    title: 'Environment comparison',
    text: 'Test pass rate and run success per environment (the `environment` your runs report), side by side with their change against the comparison period, and the pass rate of each over time, so a staging that is green while production is not stands out.',
    doc: 'reference/analytics-widgets#detail',
  },
  'analytics.movers': {
    title: 'Movers',
    text: 'The tests that changed against the comparison period: those that became flaky or stopped being flaky, and those whose average passing duration grew or shrank by more than 25 %, or whose 95th-percentile passing duration grew by more than 25 % while the average held. Read from the stored runs, so both periods reach back only as far as retention keeps them; each direction lists its top tests, at most 25.',
    doc: 'reference/analytics-widgets#detail',
  },
  'analytics.browser-matrix': {
    title: 'Browser matrix',
    text: 'Pass rate per project × browser, so a suite that is green on one browser but failing on another (a browser-specific bug) stands out immediately. A test that passed on a retry counts as passed, and a skipped one in neither term.',
  },
  'chart.export': {
    title: 'Chart export',
    text: 'Copy as PNG puts the chart, with its title, on the clipboard as an image to paste into a slide or a document; a browser that cannot copy images downloads the PNG instead. Download Excel saves the numbers behind the chart as a workbook, one row per bucket or group, with numbers and dates in their own cell types and text that never runs as a formula.',
    doc: 'features/dashboards#exporting-a-chart',
  },
  'analytics.stats': {
    title: 'Headline numbers',
    text: 'Numbers from the metric catalog across every project in scope, each with its change against the comparison period. Green and red say whether the change is good news for that number, not whether it went up.',
  },
  'analytics.metric': {
    title: 'Metric over time',
    text: 'One metric from the catalog bucketed over the period. The faint line is the comparison period, bucket for bucket; the vertical lines are timeline markers.',
  },
  'analytics.verdict': {
    title: 'Verdict',
    text: 'One or two sentences built by fixed rules from the pass rate, its change, the failure clusters fixed and still open, and the wasted CI time. Never written by a model, so it only repeats numbers shown elsewhere on the page.',
  },
  'reports.narrative': {
    title: 'AI narrative',
    text: 'Adds three paragraphs written by the configured diagnosis model after the verdict of each report, from the report’s numbers only and labeled as generated. The rule-based verdict and the numbers stay; without a model, or when its answer cites a number the report lacks, the verdict stands alone. Spends tokens once per report, and none while the schedule is muted.',
    doc: 'reference/analytics-widgets#where-things-stand',
  },
  'analytics.progress': {
    title: 'Fixes and triage',
    text: 'Failure clusters fixed in the period and whether the fixes held, open clusters assigned or linked to a ticket, tests quarantined and released, and auto-heal pull requests opened.',
  },
  'analytics.handbacks': {
    title: 'Hand-back outcomes',
    text: 'What became of what Piwi handed back in the period: locator heals now used in the code, auto-heal pull requests merged or closed, AI diagnoses rated and confirmed by the fix, merges the gate blocked or that were merged anyway, and flaky tests Flake Lab proved fixed. Counted per project and day, so branch and environment filters do not narrow it, and a rate needs ten ratings, pull requests or fixes before it is given. A kind whose capability a project declined leaves that project out.',
    doc: 'features/analytics#hand-back-outcomes',
  },
  'analytics.scenario-gaps': {
    title: 'Scenario gaps',
    text: 'Open gaps of the Test Map by class and by feature, the gaps closed in the period, accepted gaps whose test was never written, and open resilience findings. Counts only, never a coverage percentage. A project that declined the Test Map is left out.',
    doc: 'features/scenario-gaps',
  },
  'analytics.new-gaps': {
    title: 'New scenario gaps',
    text: 'The Test Map’s weekly digest: the top five new open gaps of each project created in the period, highest exposure first.',
    doc: 'features/scenario-gaps',
  },
  'analytics.list': {
    title: 'List',
    text: 'The top items matching the scope: the latest runs of the period, the open failure clusters with the most occurrences, the flakiest tests, or the highest-scored open scenario gaps. Each one opens its page.',
    doc: 'features/dashboards#widgets',
  },
  'analytics.markers': {
    title: 'Timeline markers',
    text: 'The timeline markers of the period, the ones the trends draw: every marker when one project is in scope, across projects only releases, infrastructure changes and incidents.',
    doc: 'features/timeline-markers',
  },
  'dashboards.widget-scope': {
    title: 'Widget scope',
    text: 'A widget can replace the dashboard’s period (a Last 7 days number on a quarterly dashboard) and narrow its filters (only some projects, a selection, test tags, browsers). It never widens them, so what a dashboard covers can be read off its Filters block.',
    doc: 'features/dashboards#periods-and-filters-per-widget',
  },
  'dashboards.hidden-projects': {
    title: 'Hidden projects',
    text: 'A dashboard grants no access: every widget is computed for the projects you can open. The projects of this dashboard’s scope you cannot open are counted here and never shown.',
    doc: 'features/dashboards#sharing-and-access',
  },
  'dashboards.default': {
    title: 'Default dashboard',
    text: 'Analytics opens the dashboard you picked in this browser, else the one an administrator set for everyone, else Overview. A saved dashboard must be shared to be the default for everyone.',
    doc: 'features/dashboards#your-default-dashboard',
  },
  'dashboards.sharing': {
    title: 'Sharing a dashboard',
    text: 'A shared dashboard is listed for every signed-in user; only its owner and administrators change it, everyone else duplicates it. Sharing needs the Maintainer role or above on at least one project, and shows nobody a project they cannot open.',
    doc: 'features/dashboards#sharing-and-access',
  },
  'reports.schedule': {
    title: 'Report schedule',
    text: 'A quality report sent on a schedule, daily, weekly, every other week or monthly, to email, Slack, Microsoft Teams or webhook channels. Each firing covers the whole days since the previous one, compared with the period before or a year earlier, and is kept as a snapshot. A period with no run still sends, so a stopped pipeline shows. Team sends the engineering report for one owner’s tests; Gaps digest is the Test Map’s weekly digest.',
    doc: 'features/quality-reports#report-schedules',
    envVars: ['PIWI_TIME_ZONE'],
  },
  'notifications.teams': {
    title: 'Microsoft Teams channel',
    text: 'Posts an Adaptive Card to a Teams channel. In Teams, open the channel’s Workflows, pick the template "Send webhook alerts to a channel" and paste the URL it gives here; a legacy connector webhook still works while Microsoft keeps it. Events, digests and quality reports all get a card.',
    doc: 'features/notifications#microsoft-teams',
  },
  'reports.share-link': {
    title: 'Share link per report',
    text: 'Each report this schedule generates gets its own read-only share link, which the email, the Slack and Microsoft Teams messages and the webhook’s body carry, so a reader without an account opens the report in one click. The link expires a week after the next report arrives. Slack and Teams also show the trend as an image through it. Needs share links enabled on the instance, `PIWI_SECRET_KEY` set (the link travels encrypted to each channel), and the right to create share links on every project the schedule covers.',
    doc: 'features/share-links#report-share-links',
    envVars: ['PIWI_SHARE_LINKS_ENABLED', 'PIWI_SHARE_LINK_MAX_TTL_DAYS', 'PIWI_SECRET_KEY'],
  },
  'share-links.badge': {
    title: 'Status badge',
    text: 'An SVG image of the test pass rate, the branch policy and the period ("tests on main · 97.8% · 7 d") that rides on this share link, for a README or a wiki page. It stops resolving with the link.',
    doc: 'features/share-links#status-badge',
  },
  'dashboards.live-links': {
    title: 'Live dashboard links',
    text: 'A read-only page of this dashboard for a wall screen or a bookmark, with nobody signed in. It is computed at every view with your project access and reloads every minute; it dies when it expires, is revoked, or you lose access to the dashboard or its projects. It never serves evidence files.',
    doc: 'features/share-links#live-dashboard-links',
    envVars: ['PIWI_SHARE_LINKS_ENABLED'],
  },
  'reports.snapshots': {
    title: 'Report snapshots',
    text: 'Every quality report generated, scheduled or by hand, stored with its numbers as they were, so a report received months ago reads the same today whatever retention deleted since. You see the snapshots whose every project you can open.',
    doc: 'features/quality-reports#report-snapshots',
    envVars: ['PIWI_RETENTION_REPORT_DAYS'],
  },
  'reports.export': {
    title: 'Quality report',
    text: 'The scope on screen as a document for someone who does not open the dashboard: a rule-based verdict, headline numbers, the trend, what is being done and the risks. Executive keeps to plain words; Engineering adds flaky tests, clusters and detail; Overview is this page. Download it as PDF, HTML, Markdown, Excel or JSON.',
    doc: 'features/quality-reports',
  },
  'analytics.period': {
    title: 'Period',
    text: 'Which days the page covers: a rolling window, a calendar week, month, quarter or year, a custom range, the time since a timeline marker, a release cycle (between two release markers) or a sprint. Rolling periods count whole UTC days; calendar periods follow your time zone.',
    doc: 'features/analytics#periods',
  },
  'analytics.comparison': {
    title: 'Compare with',
    text: 'The reference every change on the page is measured against: the previous period of the same length, the previous calendar unit, release cycle or sprint, the same period a year earlier, or nothing.',
    doc: 'features/analytics#comparison-and-buckets',
  },
  'analytics.granularity': {
    title: 'Buckets',
    text: 'How the trends and the heatmap cut the period: automatic (about 31 buckets), daily, weekly or monthly. Buckets start at UTC midnight.',
    doc: 'features/analytics#comparison-and-buckets',
  },
  'analytics.branch-policy': {
    title: 'Branch policy',
    text: 'Default branch counts runs on each project’s default branch, so a broken feature branch does not move the trends; a run whose branch is unknown counts only in a project that never reported a branch. All branches counts everything; picking branches by hand overrides both.',
    doc: 'features/analytics#branch-policy',
  },
  'analytics.environment-policy': {
    title: 'Environment policy',
    text: 'Default environment counts runs of each project’s default environment, and every environment of a project that has none; a run with no environment counts only in those. All environments counts everything; picking environments by hand overrides both.',
    doc: 'features/analytics#environment-policy',
  },
  'analytics.test-filter': {
    title: 'Test filter',
    text: 'Narrow every number to some tests: a selection (resolved by key in each project), test tags, or browsers. It means the tests that match today, with their whole history, and it counts from stored executions, so it reaches back only as far as retention keeps runs.',
    doc: 'features/analytics#test-filter',
  },
  'analytics.slow-endpoints': {
    title: 'Slow endpoints',
    text: 'Backend calls captured during tests, aggregated across all projects by route: p50/p90 latency, error rate, and how many projects hit each one — a shared endpoint regressing shows up here first.',
    doc: 'features/slow-tests#network-and-web-vitals',
  },

  // ── Projects list ─────────────────────────────────────────────────────
  'projects.tag-filter': {
    text: 'Filter projects by tag. Selecting several tags uses OR logic — a project matching any of them is shown.',
  },
  'projects.table': {
    title: 'Projects',
    text: 'Every project that has reported results, with its latest run, pass rate and activity. Click a row to drill in.',
    doc: 'features/ui-overview#projects',
  },
  'project.import': {
    title: 'Importing past runs',
    text: 'Upload the archives Playwright writes to blob-report/ to backfill runs from before you adopted Piwi. One archive becomes one run, complete with traces and screenshots, and re-uploading the same archive changes nothing. Imports are silent by design — no notifications, AI diagnosis or regression signals, so a backfill never pages the team about months-old failures.',
    doc: 'guide/importing-runs',
    envVars: ['PIWI_IMPORT_MAX_BYTES'],
  },

  // ── Project detail ────────────────────────────────────────────────────
  'project.runs-trend': {
    title: 'Run trend',
    text: 'One stacked bar per run, newest on the right — failed anchored at the bottom, passed on top — following the page’s filters. A growing red base marks where things broke; skipped tests take two greys, the stronger one for test.fixme(). Hover a bar for the counts, click it to open the run.',
    doc: 'features/ui-overview#project-detail',
  },
  'project.flaky-tests': {
    title: 'Flaky tests',
    text: 'Tests that fail intermittently across runs. Impact estimates wasted CI time; the score (0–100) rates severity and root cause explains why.',
    doc: 'features/flaky-tests#flaky-test-detection',
    recipe: { question: 'Cut costly flakiness', doc: 'recipes/flaky-cleanup' },
  },
  'project.failure-grid': {
    title: 'Failures by run',
    text: 'The tests that failed or were flaky in the most of the last runs, one square per test and run. Failures scattered across the grid read as flakiness; a full column, as a run that broke for every test (an environment, a deploy).',
    doc: 'features/failure-clusters#failures-by-run',
  },
  'project.flake-lab': {
    title: 'Flake Lab tests',
    text: 'Every test on the flaky ranking of the last runs, and every test the lab has run, with where it stands: not tested, not reproduced, reproduced and waiting for a fix, or fixed. The command is the one it needs next: `piwi flake` reproduces a flake, `piwi flake verify` proves a fix under the condition that reproduced it.',
    doc: 'features/flake-lab',
  },
  'project.gaps': {
    title: 'Scenario gaps',
    text: 'Tests that do not exist yet, from the Test Map: what the application exposes against what the suite observably reaches and would notice breaking. A blind spot is something no test reaches, false comfort a route a probe broke without any test failing, fragile a node one test holds up. Ranked by exposure, counted per class, never a percentage.',
    doc: 'features/scenario-gaps',
  },
  'project.quarantine': {
    title: 'Quarantine',
    text: 'A quarantined test still runs and still reports — it is only excluded from the CI gate’s verdict. Passing runs accumulate as a streak, so a test that recovers is flagged ready to release instead of staying quarantined forever.',
    doc: 'features/flaky-tests#quarantine-with-a-way-out',
  },
  'quarantine.coverage-loss': {
    title: 'Code only these tests run',
    text: 'The lines of the tests’ latest coverage on the default branch that no other trusted test runs: trusted means not quarantined. Quarantining the tests leaves those lines to no test the CI gate counts; releasing a quarantined test covers them again. Lines only flaky tests run besides them are counted apart, and a file other tests ran only at another version is not compared.',
    doc: 'features/coverage-insights#what-quarantining-or-deleting-tests-leaves-uncovered',
  },
  'project.performance': {
    title: 'Performance',
    text: 'Duration trends for the suite. Use them to catch tests getting steadily slower.\n\n- **Average and P90** — of the tests of each run; P90 is the threshold of the slowest 10%\n- **Global setup** — the config’s own, before the tests, where the reporter measured it. A run’s total duration starts at its tests: the setup comes on top of it\n- **Global teardown** — the config’s own, after the tests, counted in the total duration',
    doc: 'features/slow-tests',
    recipe: { question: 'Cut the time it costs', doc: 'recipes/faster-suite' },
  },
  'project.timeline': {
    title: 'Timeline markers',
    text: 'Dated events — deploys, config changes, infra migrations, incidents — drawn as vertical lines on the trend charts, so you can tell whether a change moved your results or performance.\n\n- **Environment** — a marker can be scoped to one of the project’s environments, and a deploy marker can name the commit it deployed\n- **Automatic markers** — added when the Playwright or reporter version, the runner, a browser or a server under test changes between runs of one branch and environment, and when a run is flagged as an environment incident; the charts’ **Auto markers** switch hides them in this browser\n- **Close together** — markers too close to tell apart share one line, which lists them on hover',
    doc: 'features/timeline-markers',
    envVars: ['PIWI_AUTO_MARKERS'],
  },
  'project.slowest-tests': {
    title: 'Slowest tests',
    text: 'The tests taking the most time, ranked. Optimizing the top entries shortens your overall run the fastest.',
    doc: 'features/slow-tests',
  },
  'project.slow-endpoints': {
    title: 'Slow endpoints',
    text: 'Backend routes exercised during a run, aggregated per route and ranked by time. Needs the Piwi capture fixtures. Pick a run to inspect its endpoint timings.',
    doc: 'features/slow-tests',
  },
  'project.status': {
    title: 'Project status',
    text: [
      'Where the project stands within the page’s filters; each figure links to what it counts.',
      '',
      '- **Runs** — the latest run that ran to its end, its age, and the pass rate of the last 20 such runs; a run in progress, interrupted or cancelled is passed over.',
      '- **Failures** — the open failure clusters, the flaky tests and the quarantined ones.',
    ].join('\n'),
    doc: 'features/ui-overview#project-detail',
  },
  'project.filters': {
    title: 'Filters',
    text: [
      'Environment, branch and **Full runs only** scope the whole page; the choice is remembered per project.',
      '',
      '- **Scoped** — the status above, the runs, the test catalog, the failures, the Flake Lab and the performance trends.',
      '- **Not scoped** — the quarantine list, and the gaps and map of the Coverage tab, which belong to the project whatever the filters.',
      '- **Branch only** — the Code view of the Coverage tab reads the one branch picked; coverage is read per commit, so environments and **Full runs only** do not apply.',
      '- **Branch** — with none picked, the default branch and the runs that report no branch; **All branches** reads every branch.',
      '- **Environment** — with none picked, the project’s default environment when it has one, never a run with no environment; **All environments** reads every environment.',
      '- **Kept runs only** — on the Runs tab, once a run is kept: the list shows the kept runs alone, however far back. The other tabs ignore it.',
    ].join('\n'),
    doc: 'features/ui-overview#project-detail',
  },
  'project.test-cases': {
    title: 'Tests',
    text: 'Every distinct test in the project with its pass rate (passed over passed and failed runs), result breakdown and average duration across runs, a run being one result per run, Playwright project and repetition, in file order. Words search the title, describe blocks and file; qualifiers such as file:, describe:, tag: or owner: search one field, and a leading - excludes. Filter by status, and group by file, or by file and describe block, to see each one’s numbers. Tests not run within the selected age window are hidden by default (last 30 days) — pick "All time" to see obsolete ones. Click a test to see its full history.',
    doc: 'reference/test-search',
  },
  'project.members': {
    title: 'Project members',
    text: 'The users and groups holding a role on this project, granted here or on All projects.\n\n- **Who grants** — a Project admin grants any project role here; administrators can do everything on every project\n- **Adding someone** — pick a group, or a user who shares a project with you; anyone else is found by typing their whole username',
    doc: 'operate/project-access#who-manages-access',
  },
  'project.ai-instructions': {
    title: 'AI diagnosis instructions',
    text: 'Extra guidance handed to the AI when diagnosing this project’s failures — e.g. domain terms, known-flaky areas, or where to look first.',
    doc: 'features/ai-diagnosis#custom-instructions',
  },
  'project.scm-token': {
    title: 'SCM credential',
    text: 'The credential (**Settings → Credentials**) whose GitHub, GitLab or Bitbucket token Piwi reads the repository with (the commits and diffs behind a failure, uncovered changes, `CODEOWNERS`) and, with write access, posts pull-request feedback and opens auto-heal pull requests with. It is sent only to the API of the repository’s host, and each use is logged. A project’s own goes before the instance’s, picked in **Settings → Source control**. On the desktop app, a project linked to a clone of its repository reads with git instead, without one.',
    doc: 'guide/source-control',
  },
  'case.stability-trend': {
    title: 'Stability trend',
    text: 'This test’s pass rate, flaky rate (passed only on a retry) and average duration over time, one point per day, week or month in UTC, with the project’s timeline markers; a run is one result per run, Playwright project and repetition. Probe runs are left out. A gap is a bucket where the test did not run.',
    doc: 'features/flaky-tests#per-test-stability-trend',
  },
  'cluster.occurrence-trend': {
    title: 'Occurrences over time',
    text: 'How often this failure cluster failed, and how many tests it failed, per day, week or month (UTC), with the moment its fix landed and, if it failed again afterwards, the first failure after the fix. It opens on the days since the cluster was first seen, a week at least and a year at most, or on the last 90 days when the run that first saw it is no longer kept; the menu also offers the last 30, 90 and 365 days. Probe runs are left out.',
    doc: 'features/failure-clusters#occurrences-over-time',
  },
  'project.targets': {
    title: 'Targets',
    text: 'Goals this project is checked against over the period a dashboard or a quality report shows: a pass rate to reach, and limits on flaky tests, wasted CI minutes per week, the age of the oldest open failure cluster and the median time to fix. Each is optional; a met or missed target shows on the headline tiles, in the portfolio, in the insights and in the report.',
    doc: 'features/analytics#targets',
  },
  'project.status-filter': {
    title: 'Status filter',
    text: [
      'The runs that set this project’s status: the badge beside it in the sidebar, and its latest run in the Projects list and for agents.',
      '',
      '- **Off** — the latest run of any environment and branch sets the status.',
      '- **On** — only the runs the filter keeps, read like the project page’s Filters: environments, branches (with none picked, the default branch and the runs that report none) and full runs only.',
      '- **Lab runs** — Flake Lab and probe runs never set a status.',
    ].join('\n'),
    doc: 'features/branches#the-project-status',
  },
  'project.url-patterns': {
    title: 'URL patterns',
    text: [
      'The addresses this project’s application is served at, as patterns over the whole URL: `*` matches within one path segment, `**` across segments. Piwi Picker reads them when it connects and tries them in this order to tell which project a page belongs to; a pattern saved in one browser overrides them there.',
      '',
      '- **Environment** is one of the project’s environments, or none for every one. The run page warns when a run’s `baseURL` is outside every pattern of its environment.',
      '- **Branch** is the one deployed at those addresses, whose tests Tested elements shows.',
      '- **Path prefix** is the part of the path the site serves its pages under and the tests did not (`/app`). Piwi Picker removes it before comparing the page with the pages the tests ran on.',
      '- **Tests’ path prefix** is the reverse: the part of the path the tests ran under and the site does not. Piwi Picker puts it in front.',
    ].join('\n'),
    doc: 'features/extension-connection#url-patterns',
  },
  'project.live-view': {
    title: 'Live view',
    text: [
      'Lets the people who may open a CI run of this project, or a run a developer shares from their machine (Share live), watch from the run page the page each of its workers is on while it runs, and see when its test is paused.',
      '',
      '- **Sent** — only while someone watches that worker: small JPEG images of the test’s page, a few a second, with the call each was taken at and the call’s log; while the panel shows them, the page’s events (console and uncaught errors, failed, pending and API requests, the errors and warnings the backend logged), its text as roles and names, and a filmstrip of its calls; with **Inspect** open, the page at each call as a document, with its stylesheets, fonts and images.',
      '- **To** — the people who may open the run, over this instance. It shows what the page shows, the secrets hidden as below.',
      '- **Masked** — in the worker: password fields, fields whose `autocomplete` asks for a one-time code or a card’s number or security code, and the **Masked elements** listed here (Playwright locators), painted over in the images by `@piwitests/reporter` 0.64.0 or later (an older one masks nothing); the secret fields’ values removed from the text and Inspect’s pages, the masked elements from the text, and credentials hidden in addresses and the call’s log, typed text too. A secret the page writes as its own text is not masked. A project with masked elements gets no Inspect page.',
      '- **Kept** — Inspect’s pages and what they name stay in the instance’s memory while their test runs, and go with the run at the latest. The rest is relayed and dropped. None of it reaches the database, the logs or an export.',
      '- **Ask to watch** — with sign-in on, a reader of a running local run nobody shares asks its developer to share it, once per 5 minutes; the developer sees who asks. On by default.',
      '- **Hold a failing CI test** — a CI test that fails while a Maintainer or Project admin watches its worker in full waits at its failure, for **Inspect**, until **Let it go**, the longest hold (1 to 15 minutes, 5 by default) or nobody who may control the run watches it. Its result is unchanged; the CI job’s own timeout still runs. Off by default; `@piwitests/reporter` 0.75.0 or later.',
      '- **Let controllers pause a CI test** — with the hold on, the same people may pause a CI test they watch in full before its next call, then **Resume** it or **End the test**, from the run page, as long as a hold at most. Off by default; it goes off with the hold.',
      '',
      'Enable it before starting the run. The reporter’s global setup (`wrapConfig`) must register it, streaming must be on, and its specs must import `test` from the capture fixtures. A local run sends nothing unless its developer chooses Share live. Turning it off ends every view at once; turned back on, a run still going gets its view back.',
    ].join('\n'),
    doc: 'features/live-view',
  },
  'project.run-variables': {
    title: 'Run variables',
    text: [
      'Environment variables, `NAME=value`, that every run Piwi starts for this project gets, for an app that picks a tenant, a region or a brand with one (`TENANT=acme`).',
      '',
      '- **Applied to** — the desktop app’s runs (Re-run, Run with options, Reproduce, Bisect, Flake Lab, a bug report’s reproduction), **Run on my machine**, whose confirmation shows them, and the editors’ runs, which ask before their first run with them. Every command Piwi gives to copy starts with them.',
      '- **Values** — 1 to 500 letters, digits, spaces and `_ - . , : / @ + =`: no `$`, backslash, quote or shell operator. Never a secret: commands and confirmations show them; a secret stays in each machine’s `.env`.',
      '- **Refused names** — those that change which code runs, which browser starts, where results go or the CI a run reports: `PATH`, `HOME`, `PREFIX`, `NODE_OPTIONS`, `CI`, and names starting with `PIWI_`, `PLAYWRIGHT_`, `NODE_`, `NPM_`, `GIT_` or `GITHUB_`, among others. Each app that runs the tests checks them again, and runs nothing when one fails.',
      '- **Building and starting the app** stay in the Playwright config: read the variable there (`webServer.env`, `projectName`), so CI and a terminal run the same steps.',
      '- **CI’s time zone and locale** — when a test’s failures share CI’s time zone or locale and its passes another, **Use CI’s time zone** or **Use CI’s locale** beside the suspect opens this section with `TZ` or `LANG` filled in from the runner of the latest CI run on the default branch. Nothing is saved until you save; a browser on Windows needs `use.timezoneId` or `use.locale` in the Playwright config as well.',
    ].join('\n'),
    doc: 'features/run-variables',
  },
  'project.environments': {
    title: 'Environments',
    text: [
      'An environment is a deployment of the application the tests run against (Local, Integration, Staging, Production). Each run reports a label, the reporter’s `environment` option or `PIWI_ENVIRONMENT`, and goes to the environment whose key or alias matches it, ignoring case; a label nothing matches adds a **discovered** one.',
      '',
      '- **Picked** — for Run on my machine, the desktop app’s runs and the editors’ runs, and for the retry, selection, locator and Flake Lab commands; and in the project page’s **Filters** and the **Status** filter, which also offer **No environment**.',
      '- **Run variables** — set over the project’s on the runs Piwi starts for it, with `PIWI_ENVIRONMENT` set to its key: the config reads them (`TEST_ENV=staging`). Never a secret, since commands and confirmations show them.',
      '- **Secrets** — stay in each machine’s own file, `.env.staging`, which the config loads with `dotenv` and git ignores. The **env file** names it; Piwi never reads it.',
      '- **Built from the checkout** — the app under test comes from the same commit as the tests (a `webServer`, a preview deployment), unlike a deployed environment.',
      '- **Protected** — only the project’s managers start runs against it from Piwi, after a confirmation, and only for the tests carrying a required tag (`@smoke`) and the setup and teardown projects they depend on, which Playwright runs whole. Never a default.',
      '- **Archived** — out of the pickers; its runs keep it. A deleted one comes back when a run reports its label again.',
    ].join('\n'),
    doc: 'features/environments',
  },
  'project.default-environment': {
    title: 'Default environment',
    text: [
      'The environment this project’s views read when none is picked, as they read the default branch. Unset, they read every environment.',
      '',
      '- **Reads it** — the project page and its tabs, the flaky list, Analytics, quarantine candidates, pull request feedback’s “already flaky on the default branch”, and MCP’s `list_flaky_tests`.',
      '- **No environment** — a run that reports none counts only under **All environments**.',
      '- **Every environment** — a quarantined test’s release streak, as its quarantine holds in all of them, and the **Status** filter when it names none.',
      '- **Archived** — an archived default reads as none until it is unarchived.',
    ].join('\n'),
    doc: 'features/environments#default-environment',
  },
  'project.ci-rerun': {
    title: 'CI actions',
    text: [
      'A CI action is a named way to start CI: where it sends the request, the inputs it adds, what it accepts and the environment it runs in. A Maintainer, Project admin or administrator uses one from the run button of a run, an execution, a test, a cluster or the project: to re-run tests, run the whole suite, the tests carrying some tags or a Flake Lab experiment, on the branch the run dialog picks, passing the tests’ files and lines, or a `--grep`, through the input or variable you name:',
      '',
      '- **GitHub** — a `workflow_dispatch`; the run is recognized by the optional dispatch id input.',
      '- **GitLab** — a pipeline, recognized by its pipeline id.',
      '- **Bitbucket** — a custom pipeline, recognized by its build number.',
      '- **Jenkins or a Custom request** — one request to the CI server, recognized by the dispatch id the job passes on as `PIWI_ORIGIN_REF`.',
      '',
      'An input is a fixed value or a choice, sent beside the arguments and never inside them; its name is letters, digits and `_`, and on GitLab and Bitbucket it cannot start with `CI_`, `GITLAB_` or `BITBUCKET_`. The run dialog opens on what was last sent to from that browser; otherwise a re-run picks the action that started the run, else the one of the run’s environment, else the default for what it starts. **Check** reads the target without starting it: a GitHub workflow, or a Jenkins job; GitLab and Bitbucket pipelines cannot be read.',
      '',
      'On GitLab, Bitbucket and a CI server, set the variable or parameter name to `PIWI_RERUN_ARGS` and run `npx @piwitests/reporter rerun` in the job: it reads the quoted arguments without a shell. It fails while the variable is unset, so give the job an empty default.',
      '',
      'Once Piwi matches its run, a re-run’s run is recorded as a CI re-run; a whole suite and tagged tests stay a CI run, and a Flake Lab experiment a lab run. Through the repository it uses the action’s SCM credential, else the project’s (its token needs write scope); a CI server action names a **credential** (Settings → Credentials), which holds the user, the secret and the base URL it may be sent under, and sends only the inputs the credential allows. An action that names none carries the operator’s instance credential under `PIWI_CI_SERVER_URL`, with no input the operator did not list in `PIWI_CI_SERVER_ALLOWED_INPUTS`. Off until you add an action.',
    ].join('\n'),
    doc: 'features/ci-actions',
    envVars: [
      'PIWI_CI_SERVER_URL',
      'PIWI_CI_SERVER_USER',
      'PIWI_CI_SERVER_TOKEN',
      'PIWI_CI_SERVER_HOSTS',
      'PIWI_CI_SERVER_ALLOWED_INPUTS',
    ],
  },
  'project.tag-keys': {
    title: 'Keys in test tags',
    text: [
      'Two patterns that read a key out of a test’s tags, so the issue tracker and the test management integration can tell the tags apart.',
      '',
      '- **Issue key** — a tag naming the issue a test is tracked in, such as `SHOP-1234`. Piwi links that issue to the failing test’s cluster, for the issue types the project’s tracker binding lists.',
      '- **Test case key** — a tag naming the test case a test covers, such as `SHOP-T123`.',
      '',
      'Each is a regular expression without flags, tested against the tag without its `@`, at most 200 characters. Anchor it with `^` and `$` (`^SHOP-T[0-9]+$`) and use letters, digits, character classes and quantifiers only: no groups or `|`. An issue key pattern must match the whole tag as an issue key of the binding’s project, such as `SHOP-1234`, so `^bug-SHOP-[0-9]+$` or a lower-case pattern links nothing. A pattern that breaks the rule, matches an empty tag, or does not compile is refused. Leave a field empty to turn it off; both are off by default.',
      '',
      'When both are on, the tags of the last complete run (the whole suite, finished) that both patterns match are listed with a test that carries each. Such a tag would be read as an issue and as a test case.',
    ].join('\n'),
    doc: 'reference/test-metadata#keys-in-test-tags',
  },
  'project.local-folder': {
    title: 'Linked local folder',
    text: 'The folder on this machine that holds this project’s Playwright config, where Playwright runs and the test paths of its runs start: in a monorepo, the config’s subfolder, not the repository root.\n\n- **Choose folder…** — offers the folders found on this machine and checks the one you pick against the project’s tests\n- **Once linked** — the app runs its tests from each run button of the project, which starts from its default run options, and opens its files in your IDE\n\nThe link and the options stay on this machine, never on the server.',
    doc: 'features/desktop#projects-from-local-folders',
  },

  // ── Test run detail ───────────────────────────────────────────────────
  'run.partial': {
    title: 'Partial run',
    text: 'This run covered only part of the suite (a shard, retry or filtered selection), so its totals aren’t a full picture.',
    doc: 'features/ui-overview#test-run-detail',
  },
  'run.live': {
    title: 'Live run',
    text: 'This run is still streaming results in real time. Results and counts update as each test finishes.',
    doc: 'guide/reporter#live-streaming',
  },
  'run.live-view-setup': {
    title: 'Live view prerequisites',
    text: [
      'Live result counts do not by themselves mean a browser can be watched. The status beside the search field reports what this instance can establish.',
      '',
      '- **Project setting** — a Project admin enables Live view before the run starts, in the project settings or from here. A run that started without it gets none: the next run does. A run that had a view gets it back after the instance restarts, or the setting is turned off and on again.',
      '- **Run setup** — register the run at startup with `wrapConfig` and keep result streaming enabled.',
      '- **Capture fixtures** — import `test` from your capture fixtures in the specs you run; creating the fixtures file alone does not activate them.',
      '- **Worker connection** — waiting can mean startup, reconnection or missing fixtures. Once available, choose **Watch** beside a running test. Images go only to viewers; the view is read-only.',
      '- **Local runs** — the developer chooses **Share live** before anyone can watch on the team instance.',
    ].join('\n'),
    doc: 'features/live-view-availability',
  },
  'run.live-view-demo': {
    title: 'Simulated run results',
    text: 'This run simulates test results, and the call each worker’s test is in: **Watch** shows its call log, and **Inspect** the checkout page from a recorded trace, at the disabled Pay button in the **Stuck test** scenario. The image of the page, its events and its text need a real run connected to your Piwi instance.',
    doc: 'features/live-view#turn-it-on',
  },
  'run.live-no-workers': {
    title: 'No worker connected',
    text: [
      'This run’s tests have started, but none of its workers opened the live view. A worker opens it from the capture fixtures, before its first test:',
      '',
      "- **Import** — every spec imports `test` from your fixtures file (`import { test, expect } from './fixtures'`), not from `@playwright/test`. Creating the fixtures file alone does not activate them.",
      '- **Fixtures** — the fixtures file extends Playwright’s `test` with the reporter’s (`base.extend(piwiFixtures)`), as `npx @piwitests/reporter init` writes it.',
    ].join('\n'),
    doc: 'guide/capture-fixtures',
  },
  'run.live-unshared': {
    title: 'Not shared live',
    text: [
      'This run is on a developer’s machine: its workers send nothing until the developer shares it, and its running tests then offer **Watch**. Sharing is theirs to start:',
      '',
      '- **VS Code** — `Piwi: Share the run live on the team instance`, or the status bar’s broadcast icon.',
      '- **JetBrains IDEs** — **Tools → Piwi → Run control → Share the run live on the team instance**.',
      '- **Piwi Picker** — **Share live** under the run’s name, in the Runs window.',
      '- **Desktop app** — **Share live** above the run’s workers, in the Local runs tray.',
      '- **Terminal** — `PIWI_SHARE_LIVE=1` shares a run from its start.',
      '',
      '**Ask to watch** asks the developer to share it, naming you, where they launched the run (a run with no tool prints it in its terminal); this page shows their answer. Once per 5 minutes, when the project allows it and you are signed in.',
    ].join('\n'),
    doc: 'features/share-live',
  },
  'run.live-stalled': {
    title: 'Live updates stalled',
    text: [
      'This page has had no live connection for a few seconds: its results are as of the last time it had one. Two causes:',
      '',
      '- **No connection left** — over HTTP/1.1 (plain HTTP, or HTTPS without HTTP/2) a browser opens at most six connections to one address, and other Piwi pages hold them: the pages of running runs and their tests, in other tabs and windows. Close some, or serve Piwi through a proxy that speaks HTTP/2, which has no such limit.',
      '- **The instance does not answer** — it is restarting, or a proxy in front of it refuses the connection.',
      '',
      '**Retry** opens a new connection.',
    ].join('\n'),
    doc: 'operate/deployment#reverse-proxy-https',
  },
  'run.live-desktop': {
    title: 'Live view of a local run',
    text: [
      'The desktop app shows each test’s steps as it runs. Its page shows where the run is steered: as the test runs, where its reporter shows it, else once it stops at a breakpoint, a `page.pause()` or **Pause**:',
      '',
      '- **Local runs** — this app’s tray, for a run it started. **Watch**, on a running test of such a run, shows its page there as it runs and at each stop; **Pause and watch** stops it before its next call and shows its page live there.',
      '- **Piwi Picker** — the Runs window, where **Watch** follows it, for a run your editor or this app started.',
      '- **VS Code or a JetBrains IDE** — the paused page, for a run it started.',
      '',
      'With an older reporter, to watch a test without stopping it, run it headed, or report the run to your team’s instance, in a project with its live view on, and share it there.',
    ].join('\n'),
    doc: 'features/live-view#where-to-watch-a-run',
  },
  'run.reports': {
    title: 'Storage & reports',
    text: 'HTML reports, traces and attachments uploaded with this run. A run can carry several reports (e.g. per shard).',
    doc: 'guide/reporter#multiple-reports',
  },
  'run.keep': {
    title: 'Kept runs',
    text: 'Retention (the nightly sweep and the storage cleanup) never deletes a kept run. Keep one from the run menu, or have the reporter keep it at ingest with keep: true. Only a Project admin can release it.',
    doc: 'operate/storage#keeping-runs-forever',
    envVars: ['PIWI_RETENTION_DAYS'],
  },
  'run.ingestHealth': {
    title: 'Ingest',
    text: 'What the dashboard left out or rebuilt while storing this run: steps and console entries over the ingest caps, traces it could not store, files not kept because the storage quota was reached, evidence rebuilt from a trace, and the fallback the reporter took when its usual way of sending the run failed. A missing step, console line or file may be one of these, not something the test skipped.',
    doc: 'features/ui-overview#test-run-detail',
    envVars: ['PIWI_INGEST_MAX_STEPS', 'PIWI_INGEST_MAX_CONSOLE_ENTRIES', 'PIWI_STORAGE_QUOTA_BYTES'],
  },
  'run.errors': {
    title: 'Errors outside the tests',
    text: 'What Playwright reported beside the tests, which fails a run whatever its tests did: a global setup that threw, a spec file that did not load (`No tests found` too), a web server that did not start, a worker fixture whose teardown threw, the failure budget (`maxFailures`) that stopped the run. An error of a worker names it below: its lane, its shard and its Playwright project. The reporter keeps the first 20, each message and stack cut to 4,000 characters, with what may be a secret hidden. Collapse folds them to one line so the tab below, the Video tab’s video among them, keeps its height; this browser remembers the choice.',
    doc: 'reference/test-metadata#errors-outside-the-tests',
  },
  'run.externalIdDuplicates': {
    title: 'Duplicate external IDs',
    text: "Each of these IDs is declared by more than one test (with `piwi:id`, or in the title read by the reporter’s `externalId.pattern`). An ID names one test, so this run matched those tests by file, describe path and title instead, as if they had no ID: a renamed or moved one starts a new history. Give each test its own ID; set `externalId.onDuplicate: 'fail'` to fail the run while two tests share one.",
    doc: 'reference/test-metadata#external-test-ids',
  },
  'run.tagsTruncated': {
    title: 'Tags cut',
    text: "These tests declare more than 20 tags, counting the config's, each `describe` block's, the title's and the test's own `tag` option. Piwi keeps the first 20 of each test and drops the rest, so a dropped tag is neither searched nor filtered on. Playwright lists config and describe tags first and the test's own `tag` option last: keep config and describe tags few, or put the tags that matter in the test title.",
    doc: 'reference/test-metadata#tag-limit',
  },
  'run.coverageIncomplete': {
    title: 'Incomplete server coverage',
    text: 'Part of this run’s server coverage is missing. A backend that **restarted** during the run starts its coverage empty: the lines each test ran are kept, but what the earlier process ran outside a request (startup, background work) is lost. One **unreachable** at the end of the run sent no run-level coverage: only the lines the tests ran are kept. The commit’s combined coverage says so in its notes.',
    doc: 'features/server-coverage#limits',
  },
  'run.noBranch': {
    title: 'No branch recorded',
    text: 'The reporter recorded no branch for this run: git was on a commit, not a branch (a CI checkout), and no CI variable it reads named one. Set `PIWI_BRANCH` where the tests run to name it; until then, the branch filters list the run under the default branch.',
    doc: 'features/branches#how-the-branch-is-recorded',
  },
  'run.shuffle': {
    title: 'Shuffled run',
    text: 'Playwright ran this run’s tests in a random order (`--shuffle`). Click the seed to copy `--shuffle <seed>`: a run with the same tests, workers and seed runs them in the same order again, to reproduce a failure that depends on which test ran before.',
    doc: 'features/run-changes#shuffled-runs',
  },
  'run.retryOptions': {
    title: 'Retry command options',
    text: [
      'Playwright options the copied command carries, on the run page, its selection and the execution page. This browser remembers them, except the project.',
      '',
      '- **Headed** — `--headed`: the browser window shows.',
      '- **Trace** — `--trace=on` records every test; `retain-on-failure` keeps the trace of a failed one only.',
      '- **Repeat each** — `--repeat-each`: each test runs that many times.',
      "- **Workers** — `--workers`, or your Playwright config's number when left to the config.",
      "- **Project** — runs every test under one Playwright project instead of each test's own.",
    ].join('\n'),
    doc: 'features/ci-rerun',
  },
  'run.metadata': {
    title: 'Tags, links & custom data',
    text: 'Extra context attached to the run: tags for grouping, links to external issues, and any custom key/value data your reporter sent.',
  },
  'run.testManagementSync': {
    title: 'Results sync',
    text: 'When the project sends results to a test management tool, the run’s results go there as one test run when the run finishes: one result per test case key, the worst outcome of its tests. A dry run shows what would be sent and sends nothing. When an upload may have reached the tool, Sync again looks for the test run before it sends.',
    doc: 'features/test-management',
  },
  'run.test-cases': {
    title: 'Tests',
    text: 'Every execution in this run, in the order the tests ran (file order when grouped by file). Words search the title, describe blocks, path and error; qualifiers such as `file:`, `describe:`, `tag:` or `browser:` search one field, and a leading `-` excludes. Ctrl+F jumps to the search. Group by cluster, file, file and describe block, lock, or none. The count bar in the header filters by status (`test.skip()` and `test.fixme()` skips apart); New regressions and Newly flaky narrow the list further. A test ended at a stop with End the test counts as skipped and reads **Ended at a stop**, as the header marks the run that holds one. While the run goes on, a running test shows the step its worker is on and what that worker and its browsers use right now: cores, memory and open pages.',
    doc: 'reference/test-search',
  },
  'run.changes': {
    title: 'Changes',
    text: [
      'What differs between this run and one baseline. By default that is the last passing run in the same environment — on the same branch, then the branch it forked from (the pull request’s target, else the project’s default branch), then any branch. When no earlier full run passed, it is the last failed run, found the same way; the line under the selector says which rung applied.',
      '',
      'Pick a base branch to take the baseline from that branch only, or pick one earlier run: each shows its branch, environment and outcome. The tests that started or stopped failing, the ones that got slower or faster, the commits landed since the baseline, and the environment fields that moved are all read against that one baseline.',
      '',
      'On a requested run, a runner time zone or locale that moved offers CI’s as a run variable to a member who manages the project.',
    ].join('\n'),
    doc: 'features/run-changes',
    recipe: { question: 'Regression or flake?', doc: 'recipes/regression-or-flaky' },
  },
  'run.deployedCommit': {
    title: 'Deployed commit',
    text: [
      'The commit of the application a run of a **deployed environment** ran against, which can differ from the commit of the tests. The first source that names one wins:',
      '',
      '- **The server** — an instrumented server under test reports its `appCommit`.',
      '- **A deploy marker** — the latest deploy marker of the environment before the run started that carries a commit, which the deploy pipeline posts.',
      '',
      'Suspect lines, the Changes tab and the AI diagnosis read the application’s changes between deployed commits. With neither source, the deployed version is unknown and may differ from the run’s commit.',
    ].join('\n'),
    doc: 'features/deployed-environments#the-deployed-commit',
  },
  'run.timeline': {
    title: 'Workers timeline',
    text: [
      'When each test ran on each parallel worker. Gaps and long bars reveal poor parallelization or a single slow test stalling a shard.',
      '',
      '- **Run** — the row above the workers, one per shard: the global setup, the tests as a whole, the global teardown and the end of the other reporters, once the reporter measured them. The steps `piwiStep` names in them are drawn under it. Click a phase to zoom in on it.',
      '- **Lanes** — one per worker. Playwright replaces a worker process after a failed test; ↻ marks where the new process took over. A dashed line is time the worker ran no test: hover it or ↻ for what it was.',
      '- **While the run runs** — each running test is a bar growing to now, over a pale bar of its usual time: the longest of its last passing runs. It turns amber once it is marked **Stuck?**. A sharded run’s lanes are grouped by shard, and the header says which shards have started.',
      '- **Hatched ends** — hook time: setup (`beforeAll`, `beforeEach`, fixtures) at the start, teardown (`afterEach`, `afterAll`, worker cleanup) at the end. A bar spans the hooks Playwright leaves out of a test’s duration, such as a slow `beforeAll`. A failed hook shows in dark red even with **Show hooks** off; hover it for the hooks it ran and the error, click it to open the steps on that hook.',
      '- **Retries** — a test Playwright retried has one bar per attempt, labelled **Attempt 1**, **Attempt 2**…. An attempt that was retried is drawn pale with an outline; the last one is solid: purple when the test passed on retry, red when every attempt failed. Hover any attempt to bring the others forward, joined by arrows in the order they ran, with when and where each one ran.',
      '- **Click a test** to expand its steps into a nested waterfall on the same axis, like a span viewer.',
      '- **Show waits** marks the wasted waits; **Show locks** shows when each named lock was held and how much of the run it serialized.',
      '- **Paused** — a pale striped band over a test is a stop at an editor breakpoint: the test stood still while someone looked at the page. Its time stays on the clock and out of the test’s duration (for a test that ended under the bar, Piwi corrects the runner’s count where Playwright lets it), and the slowest-step and wasted-time figures leave it out too; the bar of a test that stood paused ends where the test ended.',
      '- **Leaks** — under each worker row, a red tail runs from the end of the test that left a browser, context or page open to its close or the worker’s end, and an amber one from an object’s last use to its close, in its own test. Hover one for where it was opened and the line that last used it, where its close belongs; click it to open the test. **Show leaks** turns them off.',
      '- **Resources** — when the reporter measured them, the machine’s CPU, the memory of the run’s processes and the pages open in the workers share the axis above the rows, one set per shard. While the run is open live, they fill in every few seconds as the reporter measures them. Over the timeline, a line follows the pointer, the test bars included, with each track’s value beside it. The Resources menu turns each off, and draws one metric under each worker row: its open pages, the CPU or memory of the worker and the browsers it started, or the share of each test spent waiting for a CPU.',
    ].join('\n'),
    doc: 'features/slow-tests#the-run-s-timeline',
  },
  'run.resource-findings': {
    title: 'Resource findings',
    text: 'What the capture fixtures found at the end of each test: browsers, contexts and pages left open after the test or describe block that opened them (with how long they stayed open and the line that last used them, where the close belongs), objects a test closed long after it last used them (lingering), pages opened and never used, pages, listeners or route handlers piling up on a page or context that lives across tests, and Node handles a test left running in its worker. Each names the line or the fixture that opened the object. Without the fixtures, the reporter reads each test’s steps for the browsers, contexts and `browser.newPage()` pages no close matched: those are probable leaks, at the line that opened them.',
    doc: 'features/resource-leaks#what-it-reports',
  },
  'run.resource-pages': {
    title: 'Open pages over time',
    text: 'How many pages each worker kept open over the run, drawn on the timeline above the worker rows, the share earlier tests left open in red. A line that keeps rising is a page left open test after test. Under each worker row, **Show leaks** draws each object left open past its test, from that test to its close, and each object open long after its last use.',
    doc: 'features/resource-leaks#in-the-dashboard',
  },
  'run.resource-machine': {
    title: 'Machine',
    text: 'What the run cost the machine it ran on, sampled by the reporter: how busy the CPUs were, CPU time by process (renderers, browsers, workers, the web server), time spent waiting for a CPU, peak memory and the largest process, and the disk the artifacts used. A sharded run shows one machine per shard. What a platform cannot tell is listed as not measured.',
    doc: 'features/cpu-memory-disk#reading-it',
  },
  'run.resource-costliest': {
    title: 'Costliest tests',
    text: 'The tests that used the most CPU in their worker and in the browser processes they started, measured at the end of each test. A test that found pages already open paid for what an earlier test left behind.',
    doc: 'features/cpu-memory-disk#in-the-dashboard',
  },
  // ── Single execution (test-run-case) ──────────────────────────────────
  'case.situation': {
    title: 'Situation',
    text: "One block, read top to bottom; every clue, the raw error and the rest of the facts are one click away.\n\n- **Headline** — what broke, built from the Playwright error itself, and under it since when, on which commit, and whether a newer execution of the test failed again or passed; for a test that passed on retry, its failed attempt's error, naming that attempt\n- **Most likely** — a strong or medium story that chains the deterministic clues, else the cluster's completed diagnosis, else a weak story, else the top clue, as on the cluster page; for a test that did not run, the test that blocked it or where the run stopped\n- **Next** — one action chosen by a policy, with the change it copies and where it comes from\n- **Cluster** — the cluster the failure belongs to, with its issue\n- **History** — the test's recent executions as one strip, this one ringed, with how long it has been failing and the run it last passed in; each square opens its execution",
    doc: 'features/evidence#one-execution-diagnosis-first',
  },
  'case.evidence': {
    title: 'Evidence',
    text: [
      'Everything captured for this execution, one tab per view: the failure timeline (steps, network and console on one clock), the attempts of a test that retried, the page at the failure, the test source with what the test ran where the project records coverage, the locators it used, the network requests, the console output, the app state at the end, and the browser performance. It opens on the tab a strong or medium clue cites when that is the source or the performance, else on the Timeline when it can place two or more items; a test that passed on retry opens on Attempts. On a cluster, the line above the tabs names the test and the run it shows.',
      '',
      '- **Timeline** colors a step’s or a request’s duration only when it stands out, and **Network** a request’s by the same rule: at least 1 s, and either a third of the test or more, or twice its usual time and 1 s more, the usual time being the median over the last five passing runs on the same browser (shown under it). A step with parameters opens them from its title, and an arrow at the edge of the axis marks a bar that runs on outside the window.',
      '- **Passed** folds the rows that passed before the failure, but for the last three steps, any error or warning and what Most likely cites. It stays folded or open as you leave it.',
      '- **Screen** shows the page as views: its screenshot, its DOM, its accessibility tree, the visual and page diffs, the video. **Open in picker** finds a locator on that DOM; the failing step on the timeline carries the same first three.',
      '- **Most likely** marks what it cites: a dot on the tab that holds it, and "Cited by Most likely" on the timeline rows. A citation opens the tab and rings the request or console entry it names for a moment.',
      '- **An empty tab** says whether the evidence was never captured, captured with nothing to show, or does not apply.',
    ].join('\n'),
    doc: 'features/evidence#one-execution-diagnosis-first',
  },
  'case.traceView': {
    title: 'Reading the trace',
    text: [
      "Every action of the execution's Playwright trace, the page at each one and what each call did. One selection drives the page: pick an action in the list, a mark on the axis or a frame of its Screen lane.",
      '',
      '- **Actions** lists them as they ran, each under the step it ran in, with its duration; a red dot marks one that failed, a paperclip one that attached files. The chevron folds what ran under an action: hooks start folded unless something in them failed, and a folded action shows its own time beside its duration. Filter them by text; the arrow keys move through the list (Right unfolds, Left folds), and the arrows beside the count go to the previous or next failed action.',
      '- **The panes** fill a wide window and scroll on their own; drag the edge between two to resize them, double-click it to reset.',
      "- **Page** shows the page as the trace captured it before the action, at its input or after it: its **Screenshot** (at the action's input, the element it acted on boxed and where it clicked), its **DOM** rendered read-only with nothing of the page run (the element acted on boxed), its **Accessibility tree**, or the execution's **Video** where the action started or ended. **Pick a locator** opens the snapshot picker on the DOM shown. Above it, the page's address then and, in a trace of several pages, the pages open by browser context, the action's own marked. With the pointer on another action, in the list or on the axis, it previews that action's page; the selection stays.",
      "- **The details** follow the action: its **Call** (parameters, or an assertion's matcher, expected and received values, what it returned, its error), its call **Log** with each line's time and what the log says, the **Locator** it used or one you type, found on the DOM shown with its matches outlined and the accessibility snapshot of one, the **Console** and **Network** of the trace, its **Source**, the **Attachments** it made (images and short texts shown in place, a screenshot assertion's expected and actual images compared) and the trace's **Metadata**. **Console** and **Network** can keep what happened during the action, in the range the axis is zoomed on, or on one page of several. Typed text and secrets are hidden.",
      "- **The axis** is the execution's Timeline over the whole test, with what the trace adds: each page's navigations, pages opened and closed and downloads (**Pages**), what the test wrote (**Output**), and a tick inside a step's bar at each retry of its call. A step's mark selects its action, any other mark the action whose page shows then, opening the tab that lists it; with the pointer on a mark, the page previews. Drag across it to zoom in. **Resources** adds the worker's CPU, memory and open pages when the run sampled them. Times count from the failure, or from the start of a test that passed.",
      '- **The address** holds the action, the moment, the view and the tab, and on **Locator** the locator looked for, so a copied link opens the view as it is.',
    ].join('\n'),
    doc: 'features/trace-view',
  },
  'trace.localFile': {
    title: 'A trace file read here',
    text: [
      'The trace view of a Playwright `trace.zip` from this machine. The file is read in this browser: nothing is uploaded, and the trace is gone when the page closes.',
      '',
      "- **The view** is the one an execution's stored trace opens in, its time axis built from the trace alone, as importing it would place it.",
      "- **Import into a project** hands the file to that project's import page, which keeps it as a run of the project with its history.",
    ].join('\n'),
    doc: 'features/local-traces#a-trace-file',
  },
  'trace.runningTest': {
    title: 'The trace of a running test',
    text: [
      'The trace view of the test a worker runs now, read from its own growing trace (on this machine in the desktop app, sent by the worker on a live run) and read again as it grows.',
      '',
      "- **The page** at each call is Inspect's, so Inspect stays open on the worker while this view shows.",
      '- **Not yet in it**: the screenshots, trees, screencast and response bodies the trace holds, which the stored trace shows once the test ends.',
    ].join('\n'),
    doc: 'features/local-traces#a-running-test',
  },
  // ── Setup & capabilities ──────────────────────────────────────────────
  'setup.presets': {
    title: 'What you want Piwi for',
    text: 'The coarse choice of which capability groups this instance uses. Unchecking a group declines its capabilities everywhere — the pages, panels, settings and MCP tools they own stop showing until you reconsider on this page. Seeing why tests fail is always on.',
    doc: 'operate/capabilities',
  },
  'project.capabilities': {
    title: 'Capabilities',
    text: 'Override the instance default for this project. Leave a capability on the instance default, decline it for this project, or enable it here even when the instance declined it. A declined capability drops its evidence tabs, panels and actions for this project.',
    doc: 'operate/capabilities#declining-a-capability',
  },
  'cluster.activity': {
    title: 'Activity',
    text: 'The fix attempts reported on this cluster, from the dashboard, an editor or an agent over MCP, each with what the runs made of it: verified when the tests passed on a commit that carried it (its commit, a Piwi-Cluster trailer in a commit message, or its branch), regressed when the cluster failed again. Below them, every write an agent made to this cluster over MCP, with the API key that made it, and what Piwi wrote to the cluster’s tracker issue: the issue it filed, by hand or by a rule, its comments, its moves and its description updates, and a filing a rule left to a person because an open issue already carried the failure’s labels.',
    doc: 'features/agent-skills#what-agents-report-back',
  },
  'fix.toolbox': {
    title: 'More ways to fix',
    text: 'Every other way to fix, verify or reproduce this failure, one button each, opening in a side panel beside the page: the diagnosis, the locator fix, the verify command, the local reproduce-and-bisect recipe, the clusters fixed before, the tests this failure blocked, and the whole fix plan (as Markdown on the cluster page, a link to it on an execution: the same plan `get_fix_plan` returns to an AI agent via the MCP server). A button names its section’s summary on hover. A next-step action that works in a section (Full patch, Pick from snapshot) opens it; on a cluster, the section the next step points at is a card of its own above this line.',
    doc: 'features/fix-plans',
  },
  'case.test-source': {
    title: 'Test source',
    text: 'The source around the failing line and the callers above it — captured from the failure’s call stack — so you can read where it broke, and the code that led there, without opening your editor. When the execution has a trace, this deepens into the complete call stack with the real source of every frame, read from the trace’s embedded files.',
    doc: 'features/evidence#trace-powered-deep-views',
  },
  'case.coverage': {
    title: 'Coverage',
    text: [
      'The code this test ran, as its coverage recorded it: the backend files with their lines, and the browser files.',
      '',
      '- **Server** — files of a backend built for coverage with Piwi’s instrumentation (ASP.NET Core or Nitro), the most lines first. Open one to read its source at the version the test ran, the lines it ran marked in teal, and the executable lines it did not run in slate when the run sent its own coverage.',
      '- **Browser** — the application files whose functions ran in Chromium, by path, or with the functions that ran when the reporter recorded them; such a file opens to its source too.',
      '- **Precision** — by line, by function, or by file, as the reporter’s `coverage` option recorded it.',
      '- **suspect lines** — the changed lines this failing test ran, and **changed** a file changed since the last passing run; both open the cluster’s What changed card.',
    ].join('\n'),
    doc: 'features/code-reach#on-the-execution-page',
  },
  'coverage.areas': {
    title: 'Coverage areas',
    text: 'Name the parts of your code, `front` and `back` for instance, by the patterns of their files. Every suite’s coverage splits the same way, unit and end to end: each area gets its own totals in the Coverage tab’s Code view, its own line in the coverage trend, and its share of a pull request’s changed lines. A file belongs to the first area whose patterns match it; a file in none counts only in the totals. The coverage scope, its include and exclude patterns, decides which files count at all.',
    doc: 'features/combined-coverage#areas',
  },
  'coverage.tree': {
    title: 'Files',
    text: 'The repository as a tree, at the commit. Each folder and file carries a bar in the colors of the legend above: the lines both kinds of suite ran, unit tests only, end-to-end tests only, undetermined, and the empty track for lines no suite ran. A folder’s name shows it on the right, with its suites and its least-covered files; its chevron only folds it. **Least covered** sorts each folder by lines no suite ran. Greyed files are tracked in scope but no suite names them.',
    doc: 'features/combined-coverage#find-what-is-not-covered',
  },
  'coverage.least-covered': {
    title: 'Files to cover next',
    text: 'The files of this folder with the most executable lines no suite ran, unit or end to end, the most first, then the lowest share run. Undetermined lines (in a function the browser ran) are not counted. A file opens with each line marked by the suites that ran it, and the next lines no suite ran one click away.',
    doc: 'features/combined-coverage#find-what-is-not-covered',
  },
  'coverage.combined-marks': {
    title: 'Marks by suite',
    text: [
      'With every suite of the commit, the bar at the left of a line says which kinds of suite ran it:',
      '',
      '- **Teal**: unit tests and end-to-end tests both ran it.',
      '- **Blue**: only unit tests ran it. No user path in the end-to-end tests reaches it.',
      '- **Violet**: only the end-to-end tests ran it. Only the Playwright suite protects it.',
      '- **Slate**: no suite ran it. The first place to add a test.',
      "- **Yellow**: undetermined. It sits in a function the browser ran, and the browser recorded functions, not lines (`coverage.browser: 'functions'`; `'lines'` records them).",
      '',
      'An unmarked line is not code (a blank line, a comment, a brace the compiler does not count).',
    ].join('\n'),
    doc: 'features/combined-coverage#find-what-is-not-covered',
  },
  'coverage.marks': {
    title: 'Coverage marks',
    text: [
      'The bar at the left of a line says what the recorded coverage holds for it:',
      '',
      '- **Teal** — a test ran the line. A file recorded by function marks every line of each function that ran.',
      '- **Slate** — the line is executable and no test ran it, shown when the run recorded the file’s executable lines (server coverage at `lines`).',
      '',
      'An unmarked line ran in no recorded test, or is not code. Your editor marks the file in the same colors, on the file as it stands.',
    ].join('\n'),
    doc: 'features/editor-coverage#the-marks',
  },
  'case.coverage-incomplete': {
    title: 'Incomplete coverage',
    text: 'Part of this test’s coverage is missing: the backend no longer held the coverage of one of its requests when the reporter asked for it, a collection failed, a cap was reached, or part of it is no longer stored. The files listed ran; others may have too.',
    doc: 'features/server-coverage',
  },
  'case.coverage-none': {
    title: 'No coverage for this test',
    text: 'This project records coverage, but this test recorded none. Browser files are recorded in Chromium only, and backend lines only for the requests that reached a backend built for coverage; a run from before coverage was turned on, or with the reporter option off, records none.',
    doc: 'features/code-reach',
  },
  'case.coverage-divergence': {
    title: 'Compared with the last passing run',
    text: [
      'The code this failing execution ran that the test’s last passing execution with coverage did not, and the reverse: the same browser project on the same branch first, else the default branch, else another browser project.',
      '',
      '- **Only in this execution** — an error path, a fallback or a retry branch shows here first.',
      '- **Here / in the pass** — a file both ran at the same version, with the lines only each side ran; open it to see both marked.',
      '- **Another version** — a file whose version differs between the two runs is counted, never compared line by line.',
      '- **Incomplete** — a capture that missed part of what ran never says something did not run.',
    ].join('\n'),
    doc: 'features/coverage-insights#a-failure-s-path-against-its-last-pass',
  },
  'case.coverage-backend-none': {
    title: 'No backend coverage for this test',
    text: 'The run recorded backend coverage, but none for this test. Its requests may not have reached the instrumented backend (a page served from elsewhere, a mocked route, a request that failed), or the backend may no longer have held the coverage when the reporter asked.',
    doc: 'features/server-coverage',
  },
  'coverage.file': {
    title: 'Which tests run this file',
    text: [
      'The tests that run this file, each from its latest run with coverage on the branch.',
      '',
      '- **Counts** — beside each line, how many tests ran it; a slate bar marks an executable line no test runs, when a run recorded the executable lines, and a teal one a line a test ran.',
      '- **Select** — click a line, or Shift-click a range, to list the tests that ran it with their latest outcome. On a line no test runs, the nearest test to copy runs the most of the function around it.',
      '- **Version** — line numbers belong to one version of the file, its git blob; when the tests ran several, pick one.',
      '- **Precision** — a file recorded by function marks its functions, and one recorded by file lists its tests only.',
    ].join('\n'),
    doc: 'features/code-reach#which-tests-run-a-file',
  },
  'coverage.test-map': {
    title: 'In the Test Map',
    text: [
      'Coverage says which lines of the file ran; the Test Map says which user paths reach it, and which tests are still to write on them.',
      '',
      '- **Nodes** — the file’s route handler and the routes it serves, the page or route its file name gives it, and the file itself when a test ran it or it changed unreached.',
      '- **Gaps** — each node’s open scenario gaps, the highest exposure first: tests that do not exist yet. Open a node to see its graph in the Coverage tab’s Map view.',
    ].join('\n'),
    doc: 'guide/concepts#coverage-and-the-test-map',
  },
  'coverage.combined': {
    title: 'Combined coverage',
    text: [
      'Every suite that ran the code at this commit, counted on one set of executable lines per file version.',
      '',
      '- **Suites** — the reports uploaded with `piwi coverage upload`, and `e2e`, the run coverage of the commit’s complete Playwright runs. A suite the commit lacks comes from the newest commit whose coverage arrived before it, on the commit’s branch then on the default branch, where the file is unchanged.',
      '- **Lines** — the span table’s when a run recorded them, else the reports’. Every suite’s ratio counts on them.',
      '- **Undetermined** — unrun lines inside functions the browser suite ran: its lines are not recorded, so they are shown beside the ratio, never in it.',
      '- **Without data** — tracked files in the coverage scope that no suite names.',
    ].join('\n'),
    doc: 'features/combined-coverage#one-ratio-per-commit',
  },
  'coverage.notes': {
    title: 'What these numbers leave out',
    text: [
      'Where the commit’s numbers come from elsewhere, or miss something:',
      '',
      '- **Totals only** — on a branch, each suite keeps only the report of the commit whose coverage arrived last. An earlier commit keeps its totals, as computed, and no files.',
      '- **Carried** — a suite this commit lacks counts from an earlier commit, for the files whose version is unchanged.',
      '- **Incomplete** — the report was cut at a size limit, or its files disagreed with the checkout.',
      '- **A backend restarted** — a run’s backend restarted or was unreachable: the run still counts, with the lines its tests ran, and e2e is incomplete when no complete run is beside it.',
      '- **No coverage** — a suite the project uploads that neither this commit nor an earlier one has.',
      '- **No inventory** — files no suite names are not counted; upload with the checkout.',
      '- **Earlier scope** — totals kept from before the coverage scope or areas changed are not counted again.',
      '- **Runs that don’t count** — a partial run, a lab run or a probe never counts.',
    ].join('\n'),
    doc: 'features/combined-coverage#what-the-numbers-leave-out',
  },
  'coverage.file-source': {
    title: 'Source not available',
    text: 'Piwi reads a version of a file by its git blob through the project’s source control: a linked clone in the desktop app, GitHub or GitLab with a token, else the file at a run’s commit when its blob matches. Without one, the lines show as numbers.',
    doc: 'features/code-reach#which-tests-run-a-file',
  },
  'export.offline': {
    // Deliberately avoids the word "Export": the hint sits beside a button with
    // that label, and a substring role query would match both.
    title: 'Reading this offline',
    text: 'Takes this investigation out of the dashboard as a file that needs no network and no Piwi server. A run’s export holds its summary, its failures grouped by root cause, every test, and its failing tests in detail. HTML is one self-contained page with screenshots and video embedded; ZIP adds the raw artifacts — trace archives, full-size video, logs — plus a machine-readable data.json; PDF is a formatted document with screenshots embedded, generated directly with no browser print. Evidence past the size budget is listed in the report as omitted rather than dropped quietly.',
    doc: 'features/offline-export',
    envVars: ['PIWI_EXPORT_MAX_INLINE_BYTES', 'PIWI_EXPORT_MAX_BYTES', 'PIWI_EXPORT_MAX_CASES'],
  },
  'export.replay': {
    title: 'Replaying this failure',
    text: 'A `.piwibug` is the bug report Piwi Picker writes, made from this run: the test’s steps up to the failure, the failing check with what it expected and received, and the failure screenshot. Open it in Piwi Picker’s **Replay** to play the steps in your own browser. What Replay cannot play becomes a step you do by hand; requests, scripts and mocks are listed as not replayed. **Steps (steps.json)** copies the steps alone, to paste into Replay.',
    doc: 'features/offline-export#replay-the-failure-in-a-browser',
  },
  'case.timeline': {
    title: 'Failure timeline',
    text: [
      'One time axis that places this execution’s steps, console entries, network requests and backend log entries on the same clock, with a marker at the moment of failure. With a trace, it adds each page’s navigations, pages opened and closed and downloads (**Pages**), what the test wrote (**Output**), the trace’s dialogs when the capture recorded none, each opening the trace view at its moment when clicked, and a tick inside a step’s bar at each retry of its call.',
      '',
      '- **Window** — the default view is the window around the failed step (10s before, 2s after); switch to **Whole test** to see everything, or drag across the axis to zoom to a range (**Reset zoom** or a double-click gives the window back).',
      '- **Screen** — with a trace, the page as its screencast recorded it, one lane per page: hover it to see the page at that moment and the step running then, click to open the frames full screen there. A dimmed tile shows the same frame as the one before. On while the trace has frames; turning it off takes the page out of the list too, and the choice is remembered in this browser.',
      '- **Show the page** — with the Screen lane, three ways for the list: **Side panel** beside the table, the page after the step you hover or picked by its time (the failing step before it ran, until you pick another; **Before** and **After** switch), and a request, console entry or dialog when it happened; **Hover card**, the page before and after the row under the pointer; **Thumbnails**, a column of the page after each row. A row’s time opens the page under that row where no side panel shows. The choice is remembered in this browser, and hovering a row marks its bar on the axis.',
      '- **Type chips** hide or show the steps, page events, requests, console entries, output, dialogs and backend logs in the window. **Only** or Alt-click shows just one type; the failing step and the last shown type always stay. The line beside them says what is hidden, and the choice is remembered in this browser.',
      '- **The table below** reads it in time order: a step with parameters opens them from its title, and a request or console entry opens on its own tab.',
      '- **The failed step** is the one that raised the test’s own error. An error the test caught and went on from (a probe in a try/catch, a retried `toPass` attempt) is greyed out and marked as caught.',
      '- **Paused** — a stop at an editor breakpoint, a band over the lanes. Every timestamp stays on the clock; a step that ran across a stop says how long it stood paused, which its share of the test leaves out.',
      '- **Resources** — when the run sent its resource report, rows under the lanes draw the CPU and memory of the worker that ran the test with the browsers it started, and the pages open in that worker; a line follows the pointer across every lane, with each row’s value beside it, and the line below says what earlier tests left open and how long the browsers waited for a CPU. Off until you turn it on; the choice is remembered in this browser.',
      '',
      'When a run’s reporter recorded no step start times, positions are estimated from durations and the card says so.',
    ].join('\n'),
    doc: 'features/evidence#one-execution-diagnosis-first',
  },
  'case.resources': {
    title: 'What the test cost',
    text: 'The CPU this test used in its worker and in the browser processes it started, the largest of those processes, how busy the worker’s event loop was, and the pages it found open when it started and left open when it ended. Browser processes are read on Linux only, and under Bun the event loop’s busy time is not measured.',
    doc: 'features/cpu-memory-disk#in-the-dashboard',
  },
  'case.web-vitals': {
    title: 'Web Vitals',
    text: 'Core Web Vitals (LCP, CLS, etc.) captured during the test, measuring real loading and responsiveness of the page under test. When empty, the card says which of three things it means: not captured (add the capture fixtures), captured but nothing recorded, or not applicable (Web Vitals need a Chromium browser).',
    doc: 'guide/capture-fixtures',
  },
  'case.console': {
    title: 'Console output',
    text: 'Browser console warnings and errors logged while this test ran, and each exception the page threw and nothing caught, marked page error with the place it was thrown — often the first clue for a JavaScript error behind a failure. An empty card says which of three things it means: not captured (add the capture fixtures — links to the connect wizard), captured but the page logged nothing, or not applicable. When a trace but no fixtures were present, the entries are recovered from the trace and marked "derived from the trace".',
    doc: 'guide/capture-fixtures',
  },
  'case.output': {
    title: 'Output',
    text: 'What the test wrote to stdout and stderr while it ran: its own `console.log` lines, a library’s warnings. The reporter keeps the first and the last lines of each, about 64 KB, with what may be a secret hidden; the line between them says how much was cut.',
    doc: 'reference/test-metadata#test-output',
  },
  'case.network': {
    title: 'Network requests',
    text: [
      'HTTP requests the page made during the test, with timing and status — useful for spotting failed or slow calls. A request that got no response (a reset, a refused connection, an abort) is marked failed, with the error the browser reported.',
      '',
      '- **Full trace** — when the execution has a trace, this view shows every request (all resource types) with headers, timing phases, a waterfall, capped body previews, WebSocket messages and the backend logs of the requests captured too. Filter it by text or type, sort it, copy a request as cURL, `fetch` or Playwright, or download a HAR file; sensitive header values are masked, and credentials in addresses, headers, bodies and messages hidden.',
      '- **An empty card** distinguishes not captured (add the capture fixtures) from captured-but-nothing-happened. With a trace and no fixtures, the list is recovered from the trace and marked “derived from the trace”.',
    ].join('\n'),
    doc: 'features/evidence#trace-powered-deep-views',
  },
  'case.attempts': {
    title: 'Attempts',
    text: "When a test failed then passed on retry, this compares the failing attempt against the passing one and lists what differed — the error that was there then gone, the call log of the action that failed against the same action on the pass when both attempts kept a trace, which takes `trace: 'on'` (the element’s state or the value an assertion received, the retries), a request that failed on only one attempt or was much slower on the failing one, a console error, a slower step, a duration or page-state change. Each difference links to the evidence it came from, and a request that is one of the test’s flake suspects links to it. That delta is the flakiness fingerprint, and the root-cause classifier reads it, all but the call logs.",
    doc: 'features/flaky-tests#flaky-test-detection',
  },

  'case.path-variation': {
    title: 'Path variation',
    text: [
      'How this test’s code path varies across its last 30 executions with coverage, in the browser project that ran most of them, compared on the files every execution that ran them ran at one version.',
      '',
      '- **Varying code** — the lines (or functions, or files) some executions ran and others did not, grouped by the executions that ran them, the most evenly split first.',
      '- **Earlier test** — the test whose having finished earlier in the run, or on the same worker, predicts which executions ran the code: at least 90% of them, with 3 executions on each side.',
      '- **Order** — when its failures follow that code too, the test depends on what an earlier test leaves behind, and its flaky root cause is `order`.',
    ].join('\n'),
    doc: 'features/coverage-insights#a-path-that-depends-on-the-tests-before-it',
  },

  'case.flakiness': {
    title: 'Flake suspects',
    text: 'What this test’s failures share and its passes do not, over its last 30 days (at most 200 attempts): a route that is slower or fails, another test running alongside or just before on the same worker, load, a browser. Failures and passes count the attempts showing the factor, out of all. A suspect needs 3 failures and to be at least twice as common among failures as among passes; at most 5 are listed. The condition is what a lab would apply to test it. Beside a runner time zone or locale suspect, a member who manages the project can open the run variables setting with CI’s `TZ` or `LANG` filled in.',
    doc: 'features/flaky-tests#suspects',
  },

  'case.flake-experiments': {
    title: 'Flake Lab experiments',
    text: 'Each `piwi flake` run on this test: a control with no condition, then one arm per suspect, run with retries off on the machine that ran the command. An arm counts only failures with the same error as the test’s failures in history, and stops at 3 of them. It reproduced when at least half its runs failed that way and a one-sided Fisher exact test against the control gives p < 0.05. A verify experiment reruns the reproducing arm after a fix; it holds when enough runs pass under the same condition.',
    doc: 'features/flake-lab',
  },

  // ── Test case across runs ─────────────────────────────────────────────
  'case.history-chart': {
    title: 'Duration trend',
    text: 'This test’s duration across recent runs. Rising times or spikes hint at a slowdown or instability.',
    doc: 'features/flaky-tests#flaky-test-detection',
  },

  // ── Failure clusters ──────────────────────────────────────────────────
  'cluster.concept': {
    title: 'Failure clusters',
    text: 'Failures with the same error fingerprint are grouped into one cluster, so a single root cause shows up once instead of N times.',
    doc: 'features/failure-clusters#how-failures-are-grouped',
    recipe: { question: 'Triage a run gone red', doc: 'recipes/mass-failure' },
  },
  'cluster.owner': {
    title: 'Owner',
    text: 'Who answers for this cluster’s tests. Taken from a `piwi:owner` annotation on the test when present, otherwise derived from the repository’s CODEOWNERS for the spec’s file path. The link filters this project’s test cases to that owner.',
  },
  'cluster.known-issue': {
    title: 'Known issue',
    text: 'Every link pinned to this cluster, also listed in the Details of each of its executions. The newest Jira issue, or issue on a connected tracker, is the cluster’s known issue and travels with it wherever it is listed; earlier issues and other links, such as a GitHub issue or a pull request, stay listed here.',
  },
  'cluster.scm': {
    title: 'What changed',
    text: 'Recent commits and diffs around when this failure started, so you can connect the break to the change that caused it.',
    doc: 'features/ai-diagnosis#scm-grounded-context',
  },
  'cluster.suspect-lines': {
    title: 'Suspect lines',
    text: 'The changed lines the failing tests ran, read from their coverage, most suspect first: the fewer passing tests of the same run ran a hunk, the higher it ranks. The diff below marks them.\n\n- **lines it ran**: the executed changed lines\n- **a function it ran**: the changed lines inside a function that ran\n- **file reached**: code of the file ran, so every changed line of the hunk counts',
    doc: 'guide/concepts#suspect-lines',
  },
  'cluster.suspect-lines-coverage': {
    title: 'Suspect lines need coverage',
    text: 'This project records coverage, but the failing tests of this run recorded none, so the changes are not narrowed to the lines they ran. A test records browser files in Chromium only, and backend lines only when its requests reach a backend built for coverage; the run may also predate coverage being turned on.',
    doc: 'features/server-coverage',
  },
  'cluster.baseline': {
    title: 'Baseline commit',
    text: 'The last known-good commit. Diffs are computed from here forward to scope the search for the offending change.',
    doc: 'features/ai-diagnosis#scm-grounded-context',
  },
  'cluster.commit-browser': {
    title: 'Commit browser',
    text: 'Browse the repository’s recent commits and inspect each diff to pick a baseline or find the suspect change.',
    doc: 'features/ai-diagnosis#scm-grounded-context',
  },
  'cluster.context-input': {
    title: 'Additional context',
    text: 'Extra notes, files or screenshots you add to steer the diagnosis — anything the model can’t infer from the captured evidence.',
    doc: 'features/ai-diagnosis#custom-instructions',
  },
  'cluster.context-preview': {
    title: 'Context preview',
    text: 'Exactly what will be sent to the AI, including how much was trimmed to fit the token budget. Review it before spending tokens.',
    doc: 'guide/ai-provider#context-limits-and-token-cost',
  },
  'cluster.result': {
    title: 'Diagnosis',
    text: 'The AI’s proposed root cause, fix and confidence. Treat it as a lead to verify, not proof — confirm against the evidence before acting.',
    doc: 'features/ai-diagnosis#what-a-diagnosis-contains',
  },
  'cluster.ai-setup': {
    title: 'AI not configured',
    text: 'Diagnosis needs an AI provider and API key. Configure one in Settings → AI to enable automatic and on-demand analysis.',
    doc: 'guide/ai-provider',
  },
  'cluster.coverage': {
    title: 'Data coverage',
    text: 'Which evidence sections were present, truncated or absent for this diagnosis — the same map the model sees. Absent or trimmed evidence lowers confidence; the quote icon marks sections the diagnosis cited.',
    doc: 'guide/ai-provider#context-limits-and-token-cost',
  },

  // ── Notifications / subscribe ─────────────────────────────────────────
  'notifications.subscribe': {
    title: 'Project notifications',
    text: 'Get notified about this project’s runs through your channels. Choose which events trigger an alert, and optionally the branches and environments to hear about — `*` matches any characters, as in `release/*`. An environment matches its key or an alias, ignoring case, so `prod*` also covers an environment added later.',
    doc: 'features/notifications#branches-and-environments',
  },

  // ── Settings ──────────────────────────────────────────────────────────
  'settings.storage-stats': {
    title: 'Storage analysis',
    text: 'How much disk your reports, traces, screenshots and videos use — broken down by project, by file kind and over time, so you can see what to clean up. With a storage quota set, the total shows the share of it used, the results of runs counted too, and says once files or new runs are refused.',
    doc: 'operate/storage#storage-management',
    envVars: ['PIWI_STORAGE_QUOTA_BYTES'],
  },
  'settings.cleanup': {
    title: 'Cleanup old runs',
    text: 'Delete runs (and their reports, traces and attachments) older than a chosen age to reclaim storage. Kept runs, and the newest runs of each project when a floor is set, are skipped. This cannot be undone.',
    doc: 'operate/storage#storage-management',
    envVars: ['PIWI_RETENTION_DAYS', 'PIWI_RETENTION_MIN_RUNS'],
  },
  'settings.database-space': {
    title: 'Database space',
    text: [
      'The size of the SQLite file, and the space in it that holds no data, left by deleted runs. Later writes reuse that space; **Compact the database** gives it back to the filesystem with a full `VACUUM`.',
      '',
      '- **While it runs** — the server answers no request, and it needs free memory and disk about the size of the data that stays.',
      '- **Auto-vacuum** — compacting turns incremental auto-vacuum on, so cleanups give the space back by themselves from then on.',
    ].join('\n'),
    doc: 'operate/database#space-reclamation',
  },
  'settings.limits': {
    title: 'Limits',
    text: [
      'What this instance takes and keeps, each from its environment variable, else its default. A value set in place of its variable is marked **Set by the operator**.',
      '',
      '- **Storage quota** — the stored files and results past which files, then new runs, are refused.',
      '- **Largest upload** — one report, one test’s files, or one imported archive.',
      '- **Largest results document** — a run’s results sent as one JSON document.',
      '- **Runs kept** — the days of runs the nightly cleanup keeps.',
    ].join('\n'),
    doc: 'operate/storage#storage-management',
    envVars: ['PIWI_STORAGE_QUOTA_BYTES', 'PIWI_IMPORT_MAX_BYTES', 'PIWI_SUBMIT_MAX_BYTES', 'PIWI_RETENTION_DAYS'],
  },
  'account.email': {
    title: 'Email & verification',
    text: 'Your account email is used for password resets and notifications. Verifying it confirms you own the address.',
    doc: 'operate/authentication#user-management',
  },
  'settings.smtp': {
    title: 'SMTP status',
    text: 'Outbound email (resets, invites, notifications) is configured through environment variables and shown here read-only.',
    doc: 'features/notifications#smtp-configuration',
    envVars: [
      'PIWI_SMTP_HOST',
      'PIWI_SMTP_PORT',
      'PIWI_SMTP_USER',
      'PIWI_SMTP_PASS',
      'PIWI_SMTP_FROM',
      'PIWI_SMTP_FROM_NAME',
      'PIWI_SMTP_SECURE',
    ],
  },
  'notifications.channels': {
    title: 'Channels',
    text: 'Destinations an alert can go to — browser, email, Slack (an incoming webhook, or a bot token posting through the Web API), Microsoft Teams or webhook. Create a channel (the form shows where to get each URL, and can send a test first: a channel whose test went through is saved verified), then subscribe events to it. Administrators can make a channel global (usable by everyone); without authentication every channel is global.',
    doc: 'features/notifications#channels',
  },
  'notifications.subscriptions': {
    title: 'Subscriptions',
    text: 'Which events (run failed, new cluster, etc.) notify which channel, optionally scoped to one project and filtered. Global subscriptions deliver instance-wide and are managed by administrators.',
    doc: 'features/notifications#subscriptions',
  },
  'settings.ai-provider': {
    title: 'AI provider',
    text: 'The service the AI runs on: a cloud API (with an API key), a self-hosted OpenAI-compatible server such as Ollama, or a command-line tool installed where Piwi runs (Claude Code, Codex, DeepSeek Harness). Each feature uses it unless you give it another. Keys are stored encrypted and never returned by the API.',
    doc: 'guide/ai-provider',
    envVars: ['PIWI_AI_PROVIDER', 'PIWI_AI_MODEL', 'PIWI_AI_API_KEY', 'PIWI_AI_BASE_URL', 'PIWI_AI_TEMPERATURE'],
  },
  'settings.ai-instructions': {
    title: 'Global analysis instructions',
    text: 'Guidance applied to every diagnosis across all projects — house style, terminology, or things to always check. Per-project instructions add to this.',
    doc: 'features/ai-diagnosis#custom-instructions',
  },
  'settings.ai-research': {
    title: 'Two-stage diagnosis',
    text: 'A cheaper, faster model pre-analyzes the failure (on a lean view) before the diagnosis model writes the answer, on the same provider or another. The costly SCM diff is only fetched when it flags a likely regression. It also names and merges clusters, so those calls leave the expensive diagnosis model.',
    doc: 'guide/ai-provider#model-roles',
    envVars: [
      'PIWI_AI_RESEARCH_PROVIDER',
      'PIWI_AI_RESEARCH_MODEL',
      'PIWI_AI_RESEARCH_BASE_URL',
      'PIWI_AI_RESEARCH_API_KEY',
      'PIWI_AI_RESEARCH_TEMPERATURE',
    ],
  },
  'settings.ai-assistant': {
    title: 'Assistant model',
    text: 'The model the in-app assistant answers questions with. Unset, it uses the diagnosis model; set it to point the assistant at a faster, cheaper model while diagnosis keeps the strong one, on the same provider or another.',
    doc: 'features/assistant#the-model',
    envVars: [
      'PIWI_AI_ASSISTANT_PROVIDER',
      'PIWI_AI_ASSISTANT_MODEL',
      'PIWI_AI_ASSISTANT_BASE_URL',
      'PIWI_AI_ASSISTANT_API_KEY',
      'PIWI_AI_ASSISTANT_TEMPERATURE',
    ],
  },
  'settings.ai-limits': {
    title: 'Diagnosis context limits',
    text: 'Caps on how much evidence (and how many tokens) goes into each diagnosis, one group per kind of evidence. Higher limits give the model more to work with but cost more. Each field can be pinned individually by its env var.',
    doc: 'guide/ai-provider#context-limits-and-token-cost',
    envVars: [
      'PIWI_AI_MAX_SAMPLE_ERROR_CHARS',
      'PIWI_AI_MAX_SCM_PATCH_BUDGET',
      'PIWI_AI_MAX_AFFECTED_TESTS',
      'PIWI_AI_MAX_STEPS',
      'PIWI_AI_MAX_CONSOLE_ENTRIES',
      'PIWI_AI_MAX_CONSOLE_ENTRY_CHARS',
      'PIWI_AI_MAX_NETWORK_REQUESTS',
      'PIWI_AI_MAX_ARIA_SNAPSHOT_CHARS',
      'PIWI_AI_MAX_TEST_SOURCE_CHARS',
      'PIWI_AI_MAX_SERVER_LOG_ENTRIES',
      'PIWI_AI_MAX_SERVER_LOG_ENTRY_CHARS',
      'PIWI_AI_MAX_IMAGES',
      'PIWI_AI_MAX_PASSED_PEERS',
      'PIWI_AI_MAX_CONSOLE_WINDOW',
      'PIWI_AI_SLOW_REQUEST_MS',
      'PIWI_AI_MAX_TRACE_STACK_FRAMES',
      'PIWI_AI_MAX_TRACE_NETWORK_REQUESTS',
    ],
  },
  'settings.localization': {
    title: 'Localization',
    text: 'Set how dates and times are formatted and which time zone they show in. Each viewer can pick their own format for their browser; administrators set the instance default everyone else gets.',
    doc: 'operate/localization',
  },
  'settings.locale': {
    title: 'Date & time format',
    text: 'The locale that decides how dates and times read: day/month order and 12-hour vs 24-hour time (for example fr-FR shows 22/09/2026 14:30). "Automatic" follows the browser.',
    doc: 'operate/localization#date-and-time-format',
    envVars: ['PIWI_LOCALE'],
  },
  'settings.time-zone': {
    title: 'Time zone',
    text: 'The time zone absolute times are shown in. "Automatic" uses each viewer\'s own browser time zone, which is the default.',
    doc: 'operate/localization#time-zone',
    envVars: ['PIWI_TIME_ZONE'],
  },
  'settings.users': {
    title: 'Users & roles',
    text: 'Accounts and their instance role. An Administrator can do everything on every project; a Member only what the project roles granted to them or to their groups allow.',
    doc: 'operate/authentication#roles',
  },
  'settings.groups': {
    title: 'Groups',
    text: 'Named sets of users, such as QA or Product owners. A group receives project roles the way a user does, and its members hold them; rights add up, and groups do not nest. A group never makes anyone an Administrator.',
    doc: 'operate/project-access#groups',
  },
  'settings.roles': {
    title: 'What each role can do',
    text: 'The five project roles and what each one allows, read from the same definitions the server enforces. The roles are fixed: to give someone rights, grant them a role on the permission grid or in a project’s Members.',
    doc: 'operate/project-access#what-each-role-can-do',
  },
  'settings.permissions': {
    title: 'Permission grid',
    text: 'Every group and user against every project: pick a role in a cell to grant it there, or none to remove it. Each change saves at once. All projects also covers projects created later, and a role held only through a group or All projects shows faint.',
    doc: 'operate/project-access#permission-grid',
  },
  'project.members-history': {
    title: 'Project history',
    text: 'Every role given, changed or removed on this project or on all projects, every member who joined or left a group holding a role here, and every change of the project’s settings and environments, newest first, with who made the change. **Export** saves it as a workbook.',
    doc: 'operate/audit-log#project-history',
  },
  'settings.audit-log': {
    title: 'Audit log',
    text: 'Who signed in, who changed who may do what, and who changed a setting, a credential or a connection, newest first, with the address each request came from.\n\n- **Kinds** — sign-ins and passwords, users, groups, project access, API keys, MCP clients, settings, projects, credentials, connections, notification channels\n- **Export** — saves every event the filters keep as a workbook\n- **A project’s history** — its admins read it in the project’s Members section, without the addresses\n- **Retention** — `PIWI_RETENTION_AUDIT_DAYS` days',
    doc: 'operate/audit-log',
    envVars: ['PIWI_RETENTION_AUDIT_DAYS'],
  },
  'settings.api-keys': {
    title: 'API keys',
    text: 'Tokens (prefixed pd_) that let the reporter or scripts authenticate without a password. Shown once at creation; revoke anytime.',
    doc: 'operate/api-keys',
  },
  'settings.connected-apps': {
    title: 'Connected apps',
    text: 'The apps connected from their own window (Piwi Picker, an editor, the desktop app), each with a key of its own. **Revoke** disconnects one; an app that runs tests shows whether it is online, and **Send a test request** asks one of yours to show it hears this instance, without running anything.',
    doc: 'features/connected-apps',
  },
  'settings.run-requests': {
    title: 'Your runs on my machine',
    text: 'The runs you asked your own apps for with **Run on my machine**, newest first: where each stands, the app that holds it and the run it reported. Only you see them. **Stop** ends one still going on.',
    doc: 'features/run-on-my-machine#follow-and-stop',
  },
  'settings.tags': {
    text: 'Reusable labels you can attach to projects for grouping and filtering across the dashboard.',
  },
  'settings.wasted-time': {
    title: 'Wasted-time patterns',
    text: 'Define which wait steps count as wasted time. A wait is wasted when any pattern matches its step title or source location. Patterns are case-insensitive and support `*` and `?` wildcards. Changes apply to existing runs immediately.',
    doc: 'features/slow-tests',
    envVars: ['PIWI_WASTED_WAIT_PATTERNS'],
  },
  'settings.ci-cost': {
    title: 'Cost of a CI minute',
    text: 'What one CI minute costs you. When set, wasted CI time is also shown as money in the analytics widgets and quality reports; leave it empty to show minutes only.',
    doc: 'features/slow-tests#cost-of-a-ci-minute',
    envVars: ['PIWI_CI_MINUTE_COST'],
  },
  'settings.timeout-hygiene': {
    title: 'Timeout hygiene',
    text: 'Thresholds for flagging oversized per-test timeouts and stale test.slow() marks. Opportunities are recomputed at read time, so changes apply to existing runs immediately.',
    doc: 'features/slow-tests',
  },
  'settings.pr-feedback': {
    title: 'Pull-request feedback',
    text: 'When a run finishes on a branch with an open pull request, Piwi can post a summary comment — new failures separated from pre-existing ones, with suggested locators — set a commit status on the head commit, and publish a check run. Each project and suite gets its own comment and status. Needs PIWI_SITE_URL, and a GitHub App or an SCM credential with write access.',
    doc: 'features/pr-feedback',
    envVars: ['PIWI_SITE_URL'],
  },
  'settings.pr-feedback-check-run': {
    title: 'Check run',
    text: 'A GitHub check with the run’s summary and an annotation on each failing test’s line, flaky tests as warnings. Only a GitHub App publishes one: set `PIWI_GITHUB_APP_ID` and `PIWI_GITHUB_APP_PRIVATE_KEY`, and install the App on the repository.',
    doc: 'guide/github-app#check-runs',
    envVars: ['PIWI_GITHUB_APP_ID', 'PIWI_GITHUB_APP_PRIVATE_KEY', 'PIWI_GITHUB_APP_HOST'],
  },
  'settings.auto-heal': {
    title: 'Auto-heal pull requests',
    text: 'When a locator breaks on the default branch and healing has high-confidence evidence, Piwi opens the fix pull request itself — a deterministic one-line locator edit per broken call site. Off by default, with an explicit per-project allowlist. Needs PIWI_SITE_URL and an SCM credential with write access.',
    doc: 'features/auto-heal',
    envVars: ['PIWI_SITE_URL'],
  },
  'settings.integrations': {
    title: 'Integrations',
    text: "Connect an issue tracker and bind a project to it, so the project's pinned links to its site unfurl with a title and status and stay in sync. Jira Cloud connects with an account email and an API token, classic or scoped; set the connection once and any project can be bound to it.",
    doc: 'operate/integrations',
    envVars: [
      'PIWI_JIRA_BASE_URL',
      'PIWI_JIRA_EMAIL',
      'PIWI_JIRA_API_TOKEN',
      'PIWI_ZEPHYR_API_TOKEN',
      'PIWI_ZEPHYR_REGION',
    ],
  },
  'settings.credentials': {
    title: 'Credentials',
    text: [
      'A credential is a secret Piwi sends to another service, saved once and named wherever it is needed: a CI server action picks one instead of repeating a user and a token, a project’s source control picks the token it reads and writes its repository with, an AI role the key it calls its provider with, a Jira or Zephyr Scale connection its API token, and a Slack channel of the instance its bot token.',
      '',
      '- **Destination**: the base URL the secret may be sent under. A request elsewhere is refused, and changing the destination asks for the secret again.',
      '- **Projects**: the projects that may use it. A Project admin shares one with the projects they manage; sharing with all projects takes an administrator.',
      '- **Inputs and Custom requests**: for a CI server, the action inputs a request carrying it may send, and whether a Custom request may carry it (it reaches any path under the destination).',
      '- **Source control**: a token sent to the API of GitHub, GitLab or Bitbucket, the whole API or a path under its repositories.',
      '- **AI provider**: the key of a role of **Settings → AI**, sent to its provider; a key typed there is saved as one.',
      '- **Jira Cloud, Zephyr Scale, Slack**: the token of a connection of **Settings → Integrations** (Jira’s user is the account’s e-mail) or of a Slack channel of the instance, saved as one when typed in its form.',
      '- **Secret source**: saved here, encrypted, or, for an administrator, read at each use from a server variable named `PIWI_CREDENTIAL_…`.',
      '',
      'The secret is encrypted with `PIWI_SECRET_KEY` and never shown again. **Disable** refuses every use at once. Every use is logged: who started it, for which project, where it went and how it ended.',
    ].join('\n'),
    doc: 'operate/credentials',
    envVars: ['PIWI_RETENTION_CREDENTIAL_LOG_DAYS', 'PIWI_CI_SERVER_TOKEN'],
  },
  'settings.credentials.service': {
    title: 'Service',
    text: 'What the secret is sent to: a CI server, the API of a repository host (GitHub, GitLab, Bitbucket), an AI provider, Jira, Zephyr Scale or Slack. It sets the fields the form asks for and cannot change once the credential exists.',
    doc: 'operate/credentials#what-a-credential-holds',
  },
  'settings.credentials.identity': {
    title: 'Who it acts as',
    text: [
      'A shared credential acts as one account for everyone. A per-user credential runs each CI action in the name of whoever starts it, with their rights:',
      '',
      '- **CI server**: each person gives their own API token, tested before it is saved.',
      '- **Source control** (GitLab, Bitbucket): each person authorizes your OAuth application once, in a popup.',
      '',
      'A per-user credential serves CI actions only, never a project’s source control.',
    ].join('\n'),
    doc: 'operate/per-user-credentials',
  },
  'settings.credentials.destination': {
    title: 'Destination',
    text: [
      'The base URL the secret may be sent under. A request elsewhere is refused, and a new destination asks for the secret again.',
      '',
      '- **CI server**: its root URL.',
      '- **Source control**: the host’s API. A path under its repositories narrows it: one owner on GitHub or Bitbucket (`…/repos/acme/`), one project on GitLab. A self-hosted GitLab must be in `PIWI_SCM_GITLAB_HOSTS`.',
      '- **AI provider**: Anthropic’s API, or an OpenAI-compatible base URL.',
      '- **Jira**: the site; its Atlassian gateway, which a scoped token reaches, counts as the site.',
      '- **Zephyr Scale**: the API of its region. **Slack**: Slack’s Web API.',
    ].join('\n'),
    doc: 'operate/credentials#what-a-credential-holds',
    envVars: ['PIWI_SCM_GITLAB_HOSTS'],
  },
  'settings.credentials.oauth-application': {
    title: 'OAuth application',
    text: [
      'The application each person authorizes, registered with the callback URL shown under these fields:',
      '',
      '- **GitLab**: an application with the `api` scope.',
      '- **Bitbucket**: an OAuth consumer with Account read, Repositories read and Pipelines write.',
      '',
      'The client secret is encrypted, and sent only to the host’s OAuth endpoints (token and revocation). Another application removes every person’s authorization.',
    ].join('\n'),
    doc: 'operate/per-user-credentials#gitlab-and-bitbucket',
  },
  'settings.credentials.token-help-url': {
    title: 'Where a person creates their token',
    text: 'Optional. A link the token form shows each person, such as the API token page of the CI server.',
    doc: 'operate/per-user-credentials',
  },
  'settings.credentials.stored-secret': {
    title: 'Secret',
    text: [
      'Encrypted with `PIWI_SECRET_KEY`, and never shown again. Editing a credential, leave it empty to keep the stored one.',
      '',
      '- **User**: for a CI server, the user of Basic auth; for Jira, the Atlassian account’s e-mail.',
      '- **Secret source**: saved here, or, for an administrator, read on the server at each use from a variable named `PIWI_CREDENTIAL_…`, so no other variable of the server can be sent.',
    ].join('\n'),
    doc: 'operate/credentials#a-secret-from-a-server-variable',
  },
  'settings.credentials.projects': {
    title: 'Projects',
    text: [
      'The projects that may name it. A Project admin shares one with the projects they manage; sharing with all projects takes an administrator.',
      '',
      '- **CI server**, **per-user source control**: the projects whose CI actions may name it.',
      '- **Source control**: the projects whose source control and CI actions may name it.',
      '- **AI provider**, **Jira**, **Zephyr Scale**, **Slack**: an AI role, a connection or a channel of the instance serves every project, so its page lists only a credential shared with all of them.',
    ].join('\n'),
    doc: 'operate/credentials#who-manages-them',
  },
  'settings.credentials.inputs': {
    title: 'Inputs',
    text: 'The CI action inputs a request carrying this credential may send, beside the arguments and the dispatch id. Empty: none.',
    doc: 'operate/credentials#using-one-in-a-ci-action',
  },
  'settings.credentials.log': {
    title: 'Credential log',
    text: 'Every use, newest first, of one credential in its panel, and of every credential, deleted ones included, in the page’s Log: a dispatch, a comment, a commit status, a pull request, a write to Jira or Zephyr Scale or a Slack message is one row, settled once the service answers (`ok` or `failed`), and a read (a Check, a repository read, a call to an AI model, a connection opened) is counted in one row per project, result and hour. A refused use (the project is not in its scope, the URL is outside its destination, it is disabled) is logged too, before anything is sent. Kept `PIWI_RETENTION_CREDENTIAL_LOG_DAYS` days.',
    doc: 'operate/credentials#the-log',
    envVars: ['PIWI_RETENTION_CREDENTIAL_LOG_DAYS'],
  },
  'settings.integrations.zephyr-connection': {
    title: 'Zephyr Scale Cloud',
    text: 'Pick the region your Zephyr Scale Cloud runs in and paste an API access token (in Jira: your profile picture → Zephyr API keys), ideally one created by a dedicated account. Check signs in on the region’s host and lists the projects the token sees; nothing is saved until you connect. The token is encrypted at rest and never shown again, and changing the region asks for it again. A project bound to the connection sends its finished runs’ results to Zephyr Scale.',
    doc: 'operate/zephyr-scale',
    envVars: ['PIWI_ZEPHYR_API_TOKEN', 'PIWI_ZEPHYR_REGION'],
  },
  'settings.integrations.connection': {
    title: 'Connect a system',
    text: 'Paste the address of any Jira page: Piwi reads the site from it (https://your-team.atlassian.net) and checks it is Jira Cloud. Create a classic or a scoped API token as the account Piwi acts as, then check sign-in: it shows the account, the token kind and the projects the account reaches, before anything is saved. Credentials are encrypted at rest and never shown again.',
    doc: 'operate/integrations#connecting-jira-cloud',
  },
  'settings.integrations.private-host': {
    title: 'Private hosts',
    text: 'A connection’s address reaches only public addresses, unless the operator sets it in the environment or lists its host in `PIWI_PRIVATE_HOSTS`; the desktop app reaches any address. A name that resolves to a private address is refused when the connection opens, and so is a redirect to one.',
    doc: 'operate/production-checklist#private-hosts',
    envVars: ['PIWI_PRIVATE_HOSTS'],
  },
  'settings.auto-diagnose': {
    title: 'Auto-diagnose',
    text: 'When a run finishes, up to 3 of the failure clusters that failed in it and have no completed diagnosis yet are diagnosed automatically (`PIWI_AI_AUTO_DIAGNOSE_MAX` changes the cap) — each diagnosis is one research call (with two-stage diagnosis on) plus one diagnosis call — and new clusters get human-readable titles in one batched call. Requires a provider.',
    doc: 'guide/ai-provider#enabling-ai-diagnosis',
    envVars: ['PIWI_AI_AUTO_DIAGNOSE', 'PIWI_AI_AUTO_DIAGNOSE_MAX'],
  },
  'settings.ai-notifications': {
    title: 'Diagnosis notifications',
    text: 'Show a browser notification when a diagnosis finishes. This is a per-browser preference stored on this device only — it is not shared with other users or saved on the server, and it needs the browser’s notification permission.',
  },
  'settings.embedding-model': {
    title: 'Semantic clustering',
    text: 'An embeddings model groups failures whose errors mean the same thing into one cluster. It needs an OpenAI-compatible provider with an embeddings API: the diagnosis provider when it has one, otherwise a provider of its own, such as Ollama.',
    doc: 'guide/ai-provider#model-roles',
    envVars: [
      'PIWI_AI_EMBEDDING_PROVIDER',
      'PIWI_AI_EMBEDDING_MODEL',
      'PIWI_AI_EMBEDDING_BASE_URL',
      'PIWI_AI_EMBEDDING_API_KEY',
    ],
  },
  'settings.privacy': {
    title: 'What the model receives',
    text: 'Where the evidence of a diagnosis goes, and what it holds, grouped by kind with its limits. API keys are encrypted at rest; env vars keep them out of the database entirely.',
    doc: 'features/ai-diagnosis#what-a-diagnosis-contains',
  },
  'settings.storage-backend': {
    title: 'Storage backend',
    text: 'Where test artifacts (HTML reports, traces, attachments) are stored — local disk or S3. Configured entirely through environment variables; shown here read-only.',
    doc: 'operate/storage#storage-architecture',
    envVars: [
      'PIWI_STORAGE_TYPE',
      'PIWI_STORAGE_PATH',
      'PIWI_S3_BUCKET',
      'PIWI_S3_REGION',
      'PIWI_S3_ACCESS_KEY_ID',
      'PIWI_S3_SECRET_ACCESS_KEY',
      'PIWI_S3_ENDPOINT',
      'PIWI_S3_FORCE_PATH_STYLE',
    ],
  },
  'settings.auth-toggle': {
    title: 'Authentication',
    text: 'Role-based access control and API keys. Off by default — when disabled, every endpoint behaves as a single virtual administrator.',
    doc: 'operate/authentication',
    envVars: ['PIWI_AUTH_ENABLED', 'PIWI_AUTH_SECRET'],
  },
  'account.display-name': {
    title: 'Display name',
    text: 'A friendly name shown alongside your account. Optional, and visible only within the dashboard.',
  },
  'account.profile-picture': {
    title: 'Profile picture',
    text: "Shown to you in place of your sign-in provider's picture, in the user menu and beside your name in Settings; other people see your initials. PNG, JPEG or WebP, under 1 MB and at most 1000 × 1000 pixels: the server stores it as a small square, without the photo's metadata (such as its location), and serves it from this instance.",
    doc: 'operate/authentication#user-management',
  },
  'account.connected-accounts': {
    title: 'Connected accounts',
    text: 'Sign in with an OAuth provider (Google or GitHub). Providers are configured by an operator through environment variables; one provider can be linked per account.',
    doc: 'operate/authentication#oauth-google-github',
    envVars: [
      'PIWI_OAUTH_GOOGLE_CLIENT_ID',
      'PIWI_OAUTH_GOOGLE_CLIENT_SECRET',
      'PIWI_OAUTH_GITHUB_CLIENT_ID',
      'PIWI_OAUTH_GITHUB_CLIENT_SECRET',
      'PIWI_OAUTH_ALLOWED_DOMAINS',
      'PIWI_OAUTH_GITHUB_ALLOWED_ORGS',
    ],
  },
  'account.password': {
    title: 'Password',
    text: 'Change the password you sign in with. OAuth-only accounts manage their password through their provider.',
    doc: 'operate/authentication#user-management',
  },
  'account.two-factor': {
    title: 'Two-factor sign-in',
    text: 'Every sign-in also asks for a code from an authenticator app, after your password or after GitHub or Google.\n\n- **Recovery codes** — ten codes shown once when you turn it on, each signing you in once if you lose the app\n- **Remember this browser** — skips the code there for 30 days, until your password changes or two-factor is turned off or reset\n- **Lost both** — an administrator resets it from Settings → Users',
    doc: 'operate/two-factor-sign-in',
  },
  'settings.two-factor-requirement': {
    title: 'Two-factor requirement',
    text: 'Who must sign in with a code from an authenticator app as well as their password or provider.\n\n- **Nobody** — each person chooses, in Settings → Account\n- **Administrators** — every account with the Administrator role\n- **Everyone** — every account\n- **Not on yet** — someone it names is sent to turn it on when Piwi next loads a page for them, and reaches nothing else until they do; their API keys keep working',
    doc: 'operate/two-factor-sign-in#requiring-it',
    envVars: ['PIWI_AUTH_TWO_FACTOR'],
  },
  'notifications.test-email': {
    title: 'Send test email',
    text: 'Send a test message through the configured SMTP server to verify delivery. Uses the environment-configured SMTP connection.',
    doc: 'features/notifications#smtp-configuration',
  },

  // ── MCP ───────────────────────────────────────────────────────────────
  'mcp.tools': {
    title: 'What it provides',
    text: 'The tools this MCP server exposes to AI agents, letting them query your projects, runs and failures directly.',
    doc: 'features/mcp#what-it-provides',
  },
  'mcp.auth': {
    title: 'Authentication',
    text: 'A client signs in through OAuth: it opens this instance in the browser and you allow it. It can also send an API key (`pd_`), the same keys as the rest of the dashboard.',
    doc: 'features/mcp#authentication',
  },
  'mcp.client-setup': {
    title: 'Client setup',
    text: 'Copy-paste configuration to connect Claude Code, Cursor, VS Code and other MCP clients to this server.',
    doc: 'features/mcp#client-setup',
  },
  'mcp.skills': {
    title: 'Agent skills',
    text: 'Portable SKILL.md workflow instructions for AI coding agents — investigate a failure, apply a healed locator, stabilize flaky tests. Installed into your test project by the reporter CLI; each one prefers this MCP server and falls back to the dashboard UI.',
    doc: 'features/agent-skills',
  },

  // ── Shared ────────────────────────────────────────────────────────────
  'shared.entity-links': {
    title: 'Entity links',
    text: 'Links to external systems (Jira, GitHub, etc.) attached to this item. The provider is detected automatically from the URL.',
  },
  'ide.open': {
    title: 'Open in editor',
    text: [
      'Click a source path to open it in your local editor.',
      '',
      '- **JetBrains IDE with the Piwi plugin** (Rider, WebStorm, IntelliJ IDEA) whose project is connected to this instance — nothing to set: the IDE finds the file in its open projects, opens it at the line and confirms.',
      '- **VS Code with the Piwi extension** — nothing to set: the extension finds the file in the window focused last.',
      '- **Otherwise** set your local workspace folder (so VS Code gets an absolute path) or a JetBrains project name, then pick a method and hit **Test** to check it works.',
      '- **Desktop app** — also opens files through your IDE’s command-line launcher (`code`, `rider`, …).',
      '- **Browser** — **Auto** falls back to the JetBrains local server, then to a `vscode://` or `jetbrains://` launch, which cannot confirm.',
      '',
      'These preferences live in this browser only.',
    ].join('\n'),
    doc: 'features/ide-integration',
  },

  // ── Locator healing ────────────────────────────────────────────────────
  'locator-healing': {
    title: 'Locator fix',
    text: [
      'When a locator breaks after a UI change, Piwi suggests pre-captured alternatives from the last passing run — or from another test in the project that uses the same locator.',
      '',
      '- **Ranking** — each alternative is ranked by stability score: prefer `data-testid` (100) over CSS classes (10–40).',
      '- **Recommended fix** — the exact one-line edit for the failing test, with **Copy fix prompt** for an AI coding agent.',
      '- **Your pick** marks a replacement you confirmed on the failing page. **Pick from snapshot** opens the failure-time DOM and lets you click the intended element; **Pick from trace** opens the failure trace in the trace viewer, whose Pick locator tool works on the recorded page snapshots.',
    ].join('\n'),
    doc: 'features/locator-healing',
    recipe: { question: 'Fix a broken locator', doc: 'recipes/broken-locator' },
  },

  // ── Locator index ──────────────────────────────────────────────────────
  'project.locator-check': {
    title: 'Check locators',
    text: 'Paste locators, one per line as the Piwi Picker extension copies them, or lines of test code. Each one is looked up among the chains the project’s tests used: exactly, through the same last call inside other containers, through another call that finds the same element (a shorter name, a regex), or as a container other chains search inside. The tests reaching any of them are listed once at the end.',
    doc: 'features/locator-usage#the-locators-page',
  },
  'project.bug-reports': {
    title: 'Bug reports',
    text: 'Bugs reported from Piwi Picker: the steps recorded on the page, the assertion that states what should have happened, with the value the page showed instead, and the evidence the reporter chose to send (screenshots, console errors, failed requests, an outline of the page). Each report renders a failing test to commit with test.fail() and the piwi:bug annotation; the runs of that test then move the report along: test committed, looks fixed when the test passes while still marked to fail, closed once it passes as an ordinary test.',
    doc: 'features/bug-reports',
  },
  'bug-report.spec': {
    title: 'The failing test',
    text: 'The steps written as a Playwright spec with this project’s settings (the test import and the folder for bug specs, in the project’s Generated specs settings), its page objects and the locators its tests already use. To commit: marked test.fail() so the suite stays green while the bug exists, with @bug and piwi:bug so its runs follow the report. To run: the same test without test.fail(), which fails on the expected assertion while the bug is there.',
    doc: 'features/bug-reports#the-failing-test',
  },
  'project.locator-index': {
    title: 'Locator index',
    text: [
      'Every locator chain recorded in the steps of the project’s runs, with the tests that use it and the actions they perform through it. New runs update it as they arrive.',
      '',
      '- **Branch** picks what a branch’s tests use: the tests that ran on it with what they did there, the others with what they do on the default branch.',
      '- **Matching** is by chain text: to see which elements of a live page these chains reach, use Tested elements in the Piwi Picker extension.',
      '- **Stability** — a chain the locator stability rules flag says why: brittle ones break on changes unrelated to what the test checks, such as a position, a styling class or the page structure. The Stability select lists only those.',
    ].join('\n'),
    doc: 'features/locator-usage#branches',
  },

  // ── Environment diff ────────────────────────────────────────────────────
  'environment-diff': {
    title: 'Environment diff',
    text: [
      'Compares this execution’s environment against the same test’s last passing run on the same browser — from the same environment when one exists, then the same branch, then the most recent; the subtitle says when the baseline had to come from another environment. Only changed keys are shown — an empty diff rules out environment drift as the cause.',
      '- **Run** — Playwright and reporter versions, environment label, CI provider, branch.',
      '- **Runner** — the machine that ran Playwright: time zone, `TZ`, locale, OS, Node.js, CI runner image. A time zone, `TZ` or locale variables a run took from its run variables (the project’s and its environment’s) say **set by run variables**.',
      '- **Browser** — the declared settings, then what the page reported (time zone, locale, version). A value marked inferred was not observed: the declared value, else the runner’s.',
      '- **Server** — each instrumented server under test: time zone, culture, runtime, app version.',
    ].join('\n'),
    doc: 'features/run-environment',
    recipe: { question: 'Fails on CI, passes locally', doc: 'recipes/fails-on-ci' },
  },

  'run-environment': {
    title: 'Run environment',
    text: [
      'Where this run executed, as the reporter recorded it. A value that changed against the baseline, or that the shards of the run disagree on, is a possible cause of a failure that happens only there.',
      '- **Runner** — one column per shard: time zone, locale, OS, Node.js, CI runner image. A time zone, `TZ` or locale variables the run took from its run variables (the project’s and its environment’s) say **set by run variables**.',
      '- **Browser** — one per project, as its page reported itself (needs the capture fixtures).',
      '- **Server** — each instrumented server under test (`/__piwi/environment`), with its clock offset from the runner and whether it restarted during the run.',
      'A run from an older reporter shows nothing here: it was never recorded.',
    ].join('\n'),
    doc: 'features/run-environment',
    recipe: { question: 'Fails on CI, passes locally', doc: 'recipes/fails-on-ci' },
  },

  // ── Visual diff ──────────────────────────────────────────────────────────
  'visual-diff': {
    title: 'Visual diff',
    text: 'Pixel-compares the failing screenshot against the same test’s last passing screenshot (same browser, preferring the same environment and then the same branch). Red pixels in the overlay mark what changed, and **Blink** shows the two screenshots in turn in one place. When the two screenshots have different dimensions the ratio is flagged as unreliable.',
  },

  // ── Page diff ────────────────────────────────────────────────────────────
  'case.page-diff': {
    title: 'Page diff',
    text: 'Compares the failing page’s ARIA structure against the same test’s last passing (green) sample — same browser, preferring the same environment, then the same Playwright release, then branch. Shows what was added, removed, renamed, changed or moved, with unchanged subtrees collapsed and the failing locator’s element highlighted. A green sample is captured about once a day per test, so a baseline appears after the next passing run.',
  },

  // ── Page state ───────────────────────────────────────────────────────────
  'page-state': {
    title: 'App state at test end',
    text: 'URL, history state, storage key names + value lengths, and cookie names + flags captured when the test ended. Values are never captured. Disable with the reporter’s capturePageState option.',
    doc: 'guide/capture-fixtures',
  },
} as const satisfies Record<string, HelpTopic>;

export type HelpTopicKey = keyof typeof HELP_TOPICS;

/**
 * Env var(s) attached to a help topic (typed as `PiwiEnvVarName[]`). Returns an
 * empty array when the topic has none. Use this instead of indexing
 * `HELP_TOPICS[key].envVars` directly — the `as const` registry narrows each
 * entry to its literal shape, so direct indexing errors on entries that omit
 * `envVars`; this helper widens through `HelpTopic`.
 */
export function helpEnvVars(key: HelpTopicKey): PiwiEnvVarName[] {
  return (HELP_TOPICS[key] as HelpTopic).envVars ?? [];
}
