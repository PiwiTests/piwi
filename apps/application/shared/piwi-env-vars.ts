/**
 * Single source of truth for every `PIWI_*` environment variable the
 * application understands. Each entry pairs the variable name (the object key,
 * so it is a compile-time-checked literal) with a human description, a
 * functional category, and the machine-readable metadata (type, default,
 * clamping range, version range, relevance/requirement conditions) that powers
 * the configuration reference and generator on the docs site.
 *
 * Consumed by:
 * - `docs/scripts/generate-configuration.mjs` — generates the entire
 *   `docs/configuration.md` reference page from this registry at docs build
 *   time. The page is NOT hand-written; edit this file instead.
 * - `docs/.vitepress/components/EnvWizard.vue` — the interactive configuration
 *   generator on the docs site reads this registry directly.
 * - `shared/help-content.ts` — `HelpTopic.envVars` is typed as
 *   `PiwiEnvVarName[]`, so a help tooltip can never reference an env var that
 *   does not exist here.
 * - `shared/settings-metadata.ts` — settings fields reference env vars by
 *   typed name.
 * - `app/components/shared/EnvManagedBadge.vue` / `EnvManagedAlert.vue` —
 *   tooltips/banners render the name + description.
 * - server utils may read descriptions for logging/validation.
 *
 * When you add a new `PIWI_*` var to `nuxt.config.ts` or a server util, add it
 * here in the same change — and stamp it with `since: '<next release>'` so the
 * docs generator can filter by server version (a unit test enforces this for
 * vars added after the baseline). Defaults recorded here are asserted against
 * the real code constants by `tests/unit/piwi-env-vars.test.ts`.
 *
 * Note: the reporter package (`reporter/src/internal/config/env.ts`) has its
 * own `PIWI_ENV_KEYS` map for the vars it reads in CI — those overlap with the
 * ingestion vars here but are owned by the reporter, not this registry. So are
 * `PIWI_ORIGIN`, `PIWI_ORIGIN_REF` and `PIWI_RUN_REF`, which a launcher sets on
 * the Playwright process to stamp the run's origin and name: the app reads them
 * only as the run's `piwiOrigin` and `piwiRunRef` metadata
 * (`shared/run-eligibility.ts`), and the test metadata reference documents them.
 * `PIWI_RUN_VARIABLE_NAMES`, the names of a run's run variables, is the same:
 * the app reads it only as the runner snapshot's `runVariableNames`.
 */

import {
  DEFAULT_INTEGRATIONS_SYNC_MINUTES,
  MIN_INTEGRATIONS_SYNC_MINUTES,
  MAX_INTEGRATIONS_SYNC_MINUTES,
} from '#shared/integrations/sync-config';
import {
  DEFAULT_TEST_MANAGEMENT_REQUESTS_PER_MINUTE,
  MIN_TEST_MANAGEMENT_REQUESTS_PER_MINUTE,
  MAX_TEST_MANAGEMENT_REQUESTS_PER_MINUTE,
} from '#shared/integrations/test-management-limits';

export type PiwiEnvVarCategory =
  | 'general'
  | 'localization'
  | 'database'
  | 'storage'
  | 'auth'
  | 'oauth'
  | 'ai'
  | 'ai-limits'
  | 'ai-steps'
  | 'assistant'
  | 'ingest'
  | 'export'
  | 'markers'
  | 'clustering'
  | 'smtp'
  | 'integrations'
  | 'testing'
  | 'wasted-time'
  | 'demo'
  | 'build'
  | 'desktop'
  | 'test';

/** How a variable's string value is interpreted by the server. */
export type PiwiEnvVarType = 'string' | 'boolean' | 'number' | 'enum' | 'url' | 'path' | 'list';

/**
 * Condition map used by `relevantWhen` / `requiredWhen`. Keys are env var
 * names (validated against the registry by a unit test — the type stays
 * `string` to avoid a circular type reference). Values match against the
 * OTHER variable's effective value (its configured value, falling back to its
 * default):
 * - `'*'`  — the other variable is set to any non-empty value
 * - `''`   — the other variable is unset/empty
 * - other  — exact string match
 */
export type PiwiEnvVarCondition = Readonly<Record<string, string>>;

export interface PiwiEnvVarMeta {
  /** Short human description of what the variable controls. */
  description: string;
  /** Functional grouping used for filtering/docs anchors. */
  category: PiwiEnvVarCategory;
  /** Whether the value is a secret (API key / password). Never logged or returned by the API. */
  secret?: boolean;
  /** True for build/test-harness-only vars that are not runtime settings. */
  runtimeOnly?: boolean;
  /** Value type. Defaults to 'string' when omitted. */
  type?: PiwiEnvVarType;
  /** Allowed values when `type` is 'enum'. */
  enum?: readonly string[];
  /**
   * Effective default applied by the server when the variable is unset, as the
   * env string a user would write. Omitted when there is no fixed default
   * (never set, or the default is conditional — see `notes`).
   */
  default?: string;
  /** Example value shown as a placeholder in the generator. */
  example?: string;
  /** Lower clamp/validity bound for 'number' vars (values below are raised/ignored). */
  min?: number;
  /** Upper clamp bound for 'number' vars (values above are lowered). */
  max?: number;
  /**
   * First release (semver) whose server understands this variable. Omitted for
   * baseline variables that predate version tracking (0.14.0 and earlier).
   */
  since?: string;
  /** First release (semver) that removed the variable — exclusive bound. */
  until?: string;
  /** The variable only has an effect when this condition holds. */
  relevantWhen?: PiwiEnvVarCondition;
  /** The server requires this variable when this condition holds. */
  requiredWhen?: PiwiEnvVarCondition;
  /** Docs-site page (+ optional `#anchor`) with the full story, e.g. 'storage#s3'. */
  docs?: string;
  /**
   * Left out of the configuration reference and its generator: a setting for whoever runs instances for others, who
   * documents it where they run them. The variable is registered all the same, and the app shows it where it applies.
   */
  unlisted?: true;
  /** Behavioral fine print appended to the description in the reference table. */
  notes?: string;
  /**
   * Where this variable points the server, as the table "What leaves your server" of the docs' privacy page names
   * it. Set on a variable whose value names a host the server connects to (a URL, an endpoint, a host list) or
   * selects one (a provider, a region, an OAuth client); `tests/unit/docs-claims.test.ts` fails on a destination
   * the table lacks.
   */
  destination?: string;
}

export interface PiwiEnvVarCategoryMeta {
  /** Section title as rendered on the configuration reference page. */
  title: string;
  /** Section order on the reference page and in the generator. */
  order: number;
  /** Intro prose (markdown) rendered under the section heading. */
  intro?: string;
  /** Trailing prose (markdown) rendered after the section table. */
  note?: string;
  /** Render this category's rows inside another category's section/table. */
  mergeInto?: PiwiEnvVarCategory;
  /** Internal harness vars: excluded from the reference table and generator. */
  internal?: boolean;
}

/** Display metadata for every category, driving the generated reference page. */
export const PIWI_ENV_CATEGORIES: Record<PiwiEnvVarCategory, PiwiEnvVarCategoryMeta> = {
  general: { title: 'General', order: 1 },
  localization: {
    title: 'Localization',
    order: 1.5,
    intro:
      'Controls how dates and times are formatted (day/month order, 12h vs 24h) and which time zone they display in. When set, these lock the instance-default fields in **Settings → Localization**; each viewer can still pick their own format there, overriding the instance default in their own browser.',
    note: "Values are a BCP-47 locale (e.g. `fr-FR`) or an IANA time zone (e.g. `Europe/Paris`); the keyword `auto` follows the viewer's browser. See [Localization](/operate/localization).",
  },
  database: {
    title: 'Database',
    order: 2,
    intro:
      'Piwi uses SQLite by default. Setting `PIWI_DATABASE_URL` switches it to PostgreSQL; migrations run automatically on startup.',
    note: 'See [Database](/operate/database) for SQLite versus PostgreSQL and [Storage → Data retention](/operate/storage#data-retention) for how the nightly sweep works.',
  },
  storage: {
    title: 'Storage',
    order: 3,
    intro: 'Controls where test artifacts (HTML reports, traces, attachments) are stored.',
    note: 'Full details and IAM examples: [Storage & retention](/operate/storage).',
  },
  auth: {
    title: 'Authentication',
    order: 4,
    intro:
      'Authentication is optional and off by default. When disabled, all endpoints behave as a single virtual administrator.',
    note: '> Behind a reverse proxy, set `PIWI_SITE_URL` so the OAuth `redirect_uri` is built from your public URL and matches what you registered with the provider (instead of being inferred from the request `Host`).\n\nSee [Authentication](/operate/authentication) for instance roles, [API keys](/operate/api-keys) for keys, and [Access, roles and groups](/operate/project-access) for project roles and groups.',
  },
  oauth: { title: 'OAuth (SSO)', order: 5, mergeInto: 'auth' },
  'wasted-time': {
    title: 'Wasted time',
    order: 6,
    intro:
      'Controls which Playwright wait steps are counted as "wasted time" on the run timeline and in per-test/run totals. Classification happens when a run is viewed, so changing it re-classifies historical runs immediately.',
    note: 'When unset, configure the patterns from **Settings → Performance** (administrator only). The default counts only explicit `waitForTimeout` sleeps, since framework-injected waits (load-state, wait-for-function) are usually unavoidable.',
  },
  ai: {
    title: 'AI diagnosis',
    order: 7,
    intro:
      '`PIWI_AI_PROVIDER` is the master switch: when it is set, AI configuration is environment-managed (the Settings UI shows the fields read-only) and the other `PIWI_AI_*` variables apply. When it is unset, AI diagnosis is configured from **Settings → AI** instead and the variables below are ignored.',
    note: 'See [AI diagnosis](/features/ai-diagnosis) for how diagnosis, the research stage, and semantic clustering work.',
  },
  'ai-limits': {
    title: 'AI context limits',
    order: 8,
    intro:
      'Cap how much evidence (and how many tokens) go into each AI diagnosis. Resolution order: defaults ← values stored from **Settings → AI** ← environment; the environment wins and locks the field in the UI. Values are clamped to the min–max range; a `0` disables a section only where the minimum is `0`.',
    note: 'See [AI provider → Context limits](/guide/ai-provider#context-limits-and-token-cost) for how the caps work.',
  },
  'ai-steps': {
    title: 'AI steps',
    // Sits between the diagnosis limits (8) and ingest limits (9); a fractional
    // order keeps it there without renumbering every later category.
    order: 8.5,
    intro:
      "Bounds on the reporter's AI-step **authoring** pass (`page.piwiLocator(...)` / `page.piwiRun(...)` in `resolve`/`heal` mode), which calls the model through this server. They cap how much of the page snapshot and how many output tokens go into each authoring iteration. They never apply during normal `replay` runs, which make no model calls. Values are clamped to the min–max range.",
    note: 'Reasoning models spend output tokens on hidden chain-of-thought, so raise `PIWI_AI_STEP_MAX_OUTPUT_TOKENS` for them. See [AI steps](/features/ai-steps) for the full authoring/replay model and the reporter-side `PIWI_AI*` options.',
  },
  assistant: {
    title: 'Assistant',
    order: 8.7,
    intro:
      "Bounds on the in-app assistant: how many tools it may call and how long it may take for one question, how many tokens one model call may write, and how many tokens it may spend in 24 hours, per user and for the instance. A cap reached stops the turn before the next model call. Values are clamped to the min–max range; `0` turns a daily cap off. The assistant's model is the `PIWI_AI_ASSISTANT_*` role above.",
    note: 'See [Assistant](/features/assistant) for what it reads and what leaves the instance.',
  },
  ingest: {
    title: 'Ingest limits',
    order: 9,
    intro:
      'Caps applied to per-execution payloads (console output, steps, ARIA snapshots, error text, source snippets) before they are stored. They bound database growth against verbose or hostile submitters; values above each limit are truncated with a visible marker. Distinct from the `PIWI_AI_MAX_*` limits, which bound what enters an AI diagnosis prompt — the storage defaults sit at or above the AI defaults, so at their defaults the AI limits stay the binding constraint for prompts. Environment-only (no settings UI).',
  },
  export: {
    title: 'Offline export',
    order: 10,
    intro:
      'Bounds on the offline export of a test execution or a failure cluster (HTML, ZIP, PDF). Evidence that does not fit is listed in the report as omitted rather than dropped silently. The total cap is also the memory an export costs to build, since the archive is assembled before it is sent.',
  },
  markers: { title: 'Timeline markers', order: 11 },
  smtp: {
    title: 'Email (SMTP)',
    order: 12,
    intro:
      'Required for email notifications and account flows (verification, password reset, invites). Set via environment only.',
    note: 'Email sending activates once `PIWI_SMTP_HOST` and `PIWI_SMTP_FROM` are set; add `PIWI_SMTP_USER`/`PIWI_SMTP_PASS` when the server requires authentication. See [Notifications](/features/notifications) for channels and subscriptions.',
  },
  integrations: {
    title: 'Integrations',
    order: 13,
    intro:
      'Connect an issue tracker so pinned links unfurl and stay in sync. Setting `PIWI_JIRA_BASE_URL`, `PIWI_JIRA_EMAIL` and `PIWI_JIRA_API_TOKEN` creates a read-only, environment-managed Jira Cloud connection, and `PIWI_ZEPHYR_API_TOKEN` one for Zephyr Scale Cloud; otherwise connections are managed from **Settings → Integrations**.',
    note: 'A Jira site or an AI base URL set in Settings reaches a private address only on a host the environment sets or `PIWI_PRIVATE_HOSTS` lists. See [Private hosts](/operate/production-checklist#private-hosts).',
  },
  clustering: {
    title: 'Failure clustering',
    order: 14,
    intro:
      'Tunes the similarity thresholds used when grouping failures into clusters by their error fingerprint (and optional embeddings). Only used when an embedding model is configured.',
    note: 'See [Failure clusters → How failures are grouped](/features/failure-clusters#how-failures-are-grouped).',
  },
  testing: {
    title: 'Backend logs',
    order: 15,
    intro:
      'Controls the `X-Piwi-Logs` response-header capture that attaches backend logs to test failures. See [Backend logs](/guide/backend-logs).',
  },
  build: {
    title: 'Build-time',
    order: 16,
    intro:
      'These affect how the app is built rather than how a running instance behaves, and are mostly for contributors.',
  },
  demo: { title: 'Demo', order: 17, mergeInto: 'build' },
  test: { title: 'Test harness', order: 18, internal: true },
  desktop: { title: 'Desktop app', order: 19, internal: true },
};

export const PIWI_ENV_VARS = {
  // ── General ──────────────────────────────────────────────────────────────
  PIWI_SITE_URL: {
    description:
      'Public base URL of the instance (e.g. https://piwi.example.com). Used to build links in emails, and the run links the reporter prints and writes to its output.',
    category: 'general',
    type: 'url',
    example: 'https://piwi.example.com',
    notes:
      "When unset, links in emails point to http://localhost:3000 (on Fly.io, to `https://<app>.fly.dev`, from `FLY_APP_NAME`) and OAuth callback URLs are inferred from the request host — set it when running behind a reverse proxy. With authentication off, the dashboard answers only requests addressed to an IP address, `localhost`, a name under `.localhost` or the host of this URL: set it to the address you open the dashboard at when that is a name other than `localhost`, and list other names, a container's name included, in `PIWI_ALLOWED_HOSTS` (see [Disabling authentication](/operate/authentication#disabling-authentication)). A write from a page served over plain HTTP, whose browser sends no `Sec-Fetch-Site`, is then accepted only from the address the request names, the host and port of this URL or a name `PIWI_ALLOWED_HOSTS` lists. A reverse proxy in front must forward the `Host` header the browser sent (nginx `proxy_set_header Host $http_host;`, Apache `ProxyPreserveHost On`), since the host check reads that header alone.",
  },
  PIWI_ALLOWED_HOSTS: {
    description:
      'Comma-separated host names the dashboard also answers with authentication off, beside its local addresses (an IP address, `localhost`, a name under `.localhost`) and the host of PIWI_SITE_URL: a container name another container reaches it by (`piwi`), `host.docker.internal` for a reporter in a container, a Kubernetes service name, a LAN name. An entry starting with a dot (`.example.lan`) allows that domain and every name under it.',
    category: 'general',
    type: 'list',
    example: 'host.docker.internal,.example.lan',
    since: '0.65.0',
    relevantWhen: { PIWI_AUTH_ENABLED: 'false' },
    docs: 'operate/authentication#disabling-authentication',
    notes:
      "Names are compared lowercased, without the port. With authentication off, a page at one of these names may also write when its browser sends no `Sec-Fetch-Site` (a page served over plain HTTP). The single entry `*` answers every host, which removes the protection against DNS rebinding: any web page on a domain that points at the server's address can then use the dashboard as an administrator. It never lets a page at another host write.",
  },
  PIWI_SECRET_KEY: {
    description:
      'Master key for AES-256-GCM encryption of secrets stored in the database (AI API keys, credentials, webhook and integration secrets). Required before the dashboard can save any of them.',
    category: 'general',
    secret: true,
    example: 'a 64-char random hex string',
    notes:
      "Unset, or set to the built-in development key, the dashboard cannot save a secret: the save answers HTTP 409 with a message naming this variable. Generate one with `node -e \"console.log(require('node:crypto').randomBytes(32).toString('hex'))\"`.",
  },
  // ── Localization ─────────────────────────────────────────────────────────
  PIWI_LOCALE: {
    description:
      'Instance-default BCP-47 locale for formatting dates and times (e.g. "fr-FR" → 22/09/2026 14:30). The keyword "auto" follows each viewer\'s browser. Unset keeps the built-in en-US format.',
    category: 'localization',
    example: 'fr-FR',
    since: '0.36.0',
    docs: 'operate/localization',
    notes:
      'When set, the instance-default locale is locked in Settings → Localization (read-only), but each viewer can still override the format for their own browser. Any valid BCP-47 tag works, not only the ones the settings dropdown lists.',
  },
  PIWI_TIME_ZONE: {
    description:
      'Instance-default IANA time zone dates and times are shown in (e.g. "Europe/Paris"). The keyword "auto" (the default) uses each viewer\'s own browser time zone.',
    category: 'localization',
    example: 'Europe/Paris',
    since: '0.36.0',
    docs: 'operate/localization',
    notes:
      'When set, the instance-default time zone is locked in Settings → Localization (read-only), but each viewer can still override it for their own browser.',
  },

  PIWI_BUILD_DIR: {
    description: 'Overrides the Nuxt build output directory. Used by the test harness to isolate parallel builds.',
    category: 'build',
    runtimeOnly: true,
    type: 'path',
  },
  PIWI_BUILD_SHA: {
    description: 'Commit SHA baked into the build for provenance. Shown on Settings → About. Set as a build-time arg.',
    category: 'build',
    runtimeOnly: true,
  },
  PIWI_DESKTOP_TOKEN: {
    description:
      'Per-install access token the desktop (Tauri) app injects to gate its local server. Set automatically by the desktop shell — not user-configurable. Absent on the server build.',
    category: 'desktop',
    secret: true,
    runtimeOnly: true,
    since: '0.16.0',
  },

  // ── Database ─────────────────────────────────────────────────────────────
  PIWI_DATABASE_PATH: {
    description: 'Path to the SQLite database file (used when PIWI_DATABASE_URL is not set).',
    category: 'database',
    type: 'path',
    default: '.data/piwi.db',
    relevantWhen: { PIWI_DATABASE_URL: '' },
  },
  PIWI_DATABASE_URL: {
    description:
      'PostgreSQL connection string. When set, PostgreSQL is used instead of SQLite and migrations run automatically on startup.',
    category: 'database',
    destination: 'Your PostgreSQL server',
    secret: true,
    example: 'postgres://piwi:piwi@db:5432/piwi',
    docs: 'operate/database#postgresql',
  },
  PIWI_DATABASE_POOL_MAX: {
    description:
      'Most connections the server opens to PostgreSQL at once. A `max` in `PIWI_DATABASE_URL`, then postgres.js’s `PGMAX`, set it too; this variable wins over both.',
    category: 'database',
    type: 'number',
    default: '10',
    min: 1,
    max: 1000,
    relevantWhen: { PIWI_DATABASE_URL: '*' },
    docs: 'operate/database#connections',
    since: '0.72.0',
  },
  PIWI_RETENTION_DAYS: {
    description:
      'Days of test-run history the nightly retention sweep keeps. Unset or 0 disables automatic run pruning (the default — pruning is opt-in). Kept runs are never pruned.',
    category: 'database',
    type: 'number',
    min: 0,
    docs: 'operate/storage#data-retention',
  },
  PIWI_RETENTION_MIN_RUNS: {
    description:
      'Newest runs of each project that age-based pruning (the nightly sweep and the manual cleanup) always leaves in place, however old — so a project that stops reporting keeps its last runs. Unset or 0 sets no floor.',
    category: 'database',
    type: 'number',
    default: '0',
    min: 0,
    docs: 'operate/storage#data-retention',
    since: '0.38.0',
  },
  PIWI_RETENTION_NOTIFICATION_DAYS: {
    description:
      "Days to keep sent/failed notification outbox rows before the nightly sweep prunes them (default 30; 0 keeps them forever). Settled auto-heal and integration actions, the agents' write log and run requests that ended or expired follow the same horizon; a quality report's delivery rows follow `PIWI_RETENTION_REPORT_DAYS`.",
    category: 'database',
    type: 'number',
    default: '30',
    min: 0,
  },
  PIWI_RETENTION_REPORT_DAYS: {
    description:
      'Days to keep report snapshots (the stored quality reports on the Quality reports page) before the nightly sweep prunes them, with the record of how each was delivered (default 365; 0 keeps them forever).',
    category: 'database',
    type: 'number',
    default: '365',
    min: 0,
    since: '0.39.0',
    docs: 'features/quality-reports#report-schedules',
  },
  PIWI_ASSISTANT_RETENTION_DAYS: {
    description:
      'Days an assistant conversation is kept after its last message before the nightly sweep deletes it (default 90; 0 keeps them forever). The assistant usage counted in Settings → AI follows the same horizon.',
    category: 'database',
    type: 'number',
    default: '90',
    min: 0,
    since: '0.59.0',
    docs: 'features/assistant#privacy',
  },
  PIWI_RETENTION_AUDIT_DAYS: {
    description:
      'Days the audit log (sign-ins, password changes, changes to users, roles, groups, project access, API keys and MCP clients, with the address each came from; Settings → Audit log) is kept before the nightly sweep deletes it (default 180; 0 keeps it forever).',
    category: 'database',
    type: 'number',
    default: '180',
    min: 0,
    since: '0.79.0',
    docs: 'operate/audit-log#retention',
  },
  PIWI_RETENTION_CREDENTIAL_LOG_DAYS: {
    description:
      'Days the log of every credential use (Settings → Credentials) is kept before the nightly sweep deletes it (default 365; 0 keeps it forever).',
    category: 'database',
    type: 'number',
    default: '365',
    min: 0,
    since: '0.72.0',
    docs: 'operate/credentials#the-log',
  },
  PIWI_RETENTION_DIAGNOSIS_VERSIONS: {
    description:
      'AI-diagnosis history versions kept per diagnosis by the nightly sweep (default 20; 0 disables capping).',
    category: 'database',
    type: 'number',
    default: '20',
    min: 0,
  },

  // ── Storage ──────────────────────────────────────────────────────────────
  PIWI_STORAGE_TYPE: {
    description: 'Storage backend for test artifacts (HTML reports, traces, attachments): "local" or "s3".',
    category: 'storage',
    type: 'enum',
    enum: ['local', 's3'],
    default: 'local',
    notes: 'Only the exact value `s3` selects S3; any other value falls back to local storage.',
  },
  PIWI_STORAGE_QUOTA_BYTES: {
    description:
      'The stored bytes Piwi keeps within: the stored files and the traces Settings → Storage totals, and the results the reporter sent for each run. At 80% and 95% of it, Piwi emails every administrator and shows them a banner. At the quota, Piwi keeps taking results and refuses every file (traces, screenshots, videos, attachments, reports, a bug report’s screenshots, imports), and each run says how many of its files were not kept. Past a ceiling, the bytes stored when the instance went over plus 10% of the quota, it refuses new runs too, while the runs in progress finish. Administrators are told by email and a banner at the quota and at the ceiling too, and both refusals stop once the usage falls below the quota. Unset, there is no quota.',
    category: 'storage',
    type: 'number',
    min: 1024 * 1024,
    since: '0.79.0',
    unlisted: true,
    notes:
      'A refused file answers 409 with `errorCode` `STORAGE_QUOTA_FILES_REFUSED`, a refused run 409 with `STORAGE_QUOTA_EXCEEDED`.',
  },
  PIWI_STORAGE_PATH: {
    description: 'Directory for local file storage (when PIWI_STORAGE_TYPE is "local").',
    category: 'storage',
    type: 'path',
    default: '.data/storage',
    relevantWhen: { PIWI_STORAGE_TYPE: 'local' },
  },
  PIWI_S3_BUCKET: {
    description: 'S3 bucket name for artifact storage (when PIWI_STORAGE_TYPE is "s3").',
    category: 'storage',
    relevantWhen: { PIWI_STORAGE_TYPE: 's3' },
    requiredWhen: { PIWI_STORAGE_TYPE: 's3' },
    docs: 'operate/storage#s3-compatible-storage',
  },
  PIWI_S3_REGION: {
    description: 'S3 bucket region (when PIWI_STORAGE_TYPE is "s3").',
    category: 'storage',
    destination: 'Your S3 endpoint',
    example: 'us-east-1',
    relevantWhen: { PIWI_STORAGE_TYPE: 's3' },
    requiredWhen: { PIWI_STORAGE_TYPE: 's3' },
  },
  PIWI_S3_ACCESS_KEY_ID: {
    description: 'Optional static S3 access key id. When omitted, the AWS SDK default credential chain is used.',
    category: 'storage',
    secret: true,
    relevantWhen: { PIWI_STORAGE_TYPE: 's3' },
  },
  PIWI_S3_SECRET_ACCESS_KEY: {
    description: 'Optional static S3 secret access key. Set it together with PIWI_S3_ACCESS_KEY_ID.',
    category: 'storage',
    secret: true,
    relevantWhen: { PIWI_STORAGE_TYPE: 's3' },
  },
  PIWI_S3_ENDPOINT: {
    description: 'Custom endpoint for S3-compatible services (MinIO, R2, Spaces).',
    category: 'storage',
    destination: 'Your S3 endpoint',
    type: 'url',
    example: 'https://minio.example.com',
    relevantWhen: { PIWI_STORAGE_TYPE: 's3' },
  },
  PIWI_S3_FORCE_PATH_STYLE: {
    description: 'Use path-style addressing (required by some S3-compatible services).',
    category: 'storage',
    type: 'boolean',
    relevantWhen: { PIWI_STORAGE_TYPE: 's3' },
    notes:
      'Defaults to on when a custom endpoint is set, off otherwise; only the exact value `false` turns it off explicitly.',
  },

  // ── Authentication ───────────────────────────────────────────────────────
  PIWI_AUTH_ENABLED: {
    description: 'Set to "true" to enable role-based access control and API keys. Off by default.',
    category: 'auth',
    type: 'boolean',
    default: 'false',
    notes:
      'Only the exact value `true` turns sign-in on. The server refuses to start on a value that neither does nor plainly turns it off, such as `1` or `yes`.',
  },
  PIWI_AUTH_SECRET: {
    description:
      'Secret used to sign/encrypt session cookies, at least 32 characters. Required when PIWI_AUTH_ENABLED is true.',
    category: 'auth',
    secret: true,
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    requiredWhen: { PIWI_AUTH_ENABLED: 'true' },
    notes: 'The server refuses to start when auth is enabled and this is unset or shorter than 32 characters.',
  },
  PIWI_AUTH_TWO_FACTOR: {
    description:
      'Who must sign in with two-factor (an authenticator code after the password or provider): "optional" (nobody), "administrators" or "everyone". Set, it pins the choice of Settings → Users. A person it names who has not turned two-factor on is sent to turn it on and reaches nothing else until they do; their API keys keep working.',
    category: 'auth',
    type: 'enum',
    enum: ['optional', 'administrators', 'everyone'],
    default: 'optional',
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    since: '0.79.0',
    docs: 'operate/two-factor-sign-in#requiring-it',
    notes:
      'The server refuses to start on any other value, and on "administrators" or "everyone" while PIWI_SECRET_KEY is unset, since nobody could then turn two-factor on.',
  },
  PIWI_SETUP_TOKEN: {
    description:
      "A token the first-admin form asks for (`setupToken` in `POST /api/auth/setup`), so only whoever can read the server's settings creates the first administrator. A link to `/login#setup=<token>` fills it in. The one-click deploy templates generate it. Unset, the first visitor to an instance with no administrator can create one.",
    category: 'auth',
    secret: true,
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    since: '0.55.1',
  },
  PIWI_OPERATOR_TOKEN: {
    description:
      "A token that opens the operator routes to whoever runs the instance without an account in it, such as a hosting provider or a deployment script: GET /api/operator/usage (the instance's usage and what it is doing now, in counts only), /api/operator/notice (the banner signed-in users see), /api/operator/limits (the storage quota, the largest upload and results document and the retention, each in place of its variable, and read-only mode) and POST /api/operator/admin-invite (an administrator account for an address, whose one-time link goes to that address only). Sent as a Bearer token; never accepted as a session or an API key. Unset, the operator routes answer 404.",
    category: 'auth',
    secret: true,
    example: 'a 64-char random hex string',
    since: '0.79.0',
    unlisted: true,
    notes:
      "At least 32 characters, with no space: a token it cannot take leaves the routes closed, and the first request to them logs a warning. The right token always passes; a client network that sends ten wrong tokens in 15 minutes is refused until the window ends, the network being the reverse proxy's unless PIWI_TRUST_PROXY is set. Generate one with `node -e \"console.log(require('node:crypto').randomBytes(32).toString('hex'))\"`.",
  },
  PIWI_METRICS_ENABLED: {
    description:
      'Set to "true" to serve GET /api/metrics: the metric catalog\'s current values per project in the OpenMetrics text format, for a Prometheus or a Grafana you run to pull (Piwi sends nothing anywhere). Off by default. With authentication on, the scraper sends an API key, and sees the projects of its user.',
    category: 'general',
    type: 'boolean',
    default: 'false',
    since: '0.39.0',
    docs: 'operate/metrics',
  },
  PIWI_SHARE_LINKS_ENABLED: {
    description:
      'Set to "true" to allow minting read-only public share links for executions, failure clusters, report snapshots and saved dashboards. Off by default; turning it off again immediately dead-ends every outstanding link without deleting anything.',
    category: 'auth',
    type: 'boolean',
    default: 'false',
    since: '0.26.0',
  },
  PIWI_SHARE_LINK_MAX_TTL_DAYS: {
    description:
      'Longest allowed share-link lifetime, in days. The creation dialog offers expiries up to this; 0 lifts the cap and allows links with no expiry, which work until they are revoked or their creator loses access to what they open.',
    category: 'auth',
    type: 'number',
    default: '30',
    min: 0,
    max: 3650,
    relevantWhen: { PIWI_SHARE_LINKS_ENABLED: 'true' },
    since: '0.26.0',
  },
  PIWI_MCP_CLIENT_METADATA_DOCUMENTS: {
    description:
      'Set to "true" to accept MCP clients that sign in with a client ID metadata document: an HTTPS URL as their `client_id`, naming the JSON document that describes them, which the server then fetches from a public address when the client asks for authorization, and advertises in the authorization server metadata. Off by default: the instance then makes no such request, and clients register on their own (dynamic client registration), which stays on either way. Turn it on only for an instance that can reach the internet: a client that sees it advertised signs in through it alone.',
    category: 'auth',
    type: 'boolean',
    default: 'false',
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    since: '0.75.0',
    docs: 'features/mcp#authentication',
  },
  PIWI_TRUST_PROXY: {
    description:
      'Set to "true" when a reverse proxy sits in front of Piwi, so per-IP rate limits on the auth endpoints key on the client address your proxy appends to X-Forwarded-For instead of on the proxy\'s own address (which would pool every client into one bucket), and the audit log keeps that address. Leave off when clients connect directly: the header is client-controlled then, and trusting it would let a caller choose its own bucket.',
    category: 'auth',
    type: 'boolean',
    default: 'false',
    since: '0.26.0',
    notes: 'While it is unset, the server logs a warning the first time a request carries X-Forwarded-For.',
  },

  // ── OAuth ────────────────────────────────────────────────────────────────
  PIWI_OAUTH_GOOGLE_CLIENT_ID: {
    description: 'Google OAuth client id (optional single sign-on).',
    category: 'oauth',
    destination: 'Google / GitHub',
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    requiredWhen: { PIWI_OAUTH_GOOGLE_CLIENT_SECRET: '*' },
    docs: 'operate/authentication#oauth-google-github',
  },
  PIWI_OAUTH_GOOGLE_CLIENT_SECRET: {
    description: 'Google OAuth client secret.',
    category: 'oauth',
    secret: true,
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    requiredWhen: { PIWI_OAUTH_GOOGLE_CLIENT_ID: '*' },
  },
  PIWI_OAUTH_GITHUB_CLIENT_ID: {
    description: 'GitHub OAuth client id (optional single sign-on).',
    category: 'oauth',
    destination: 'Google / GitHub',
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    requiredWhen: { PIWI_OAUTH_GITHUB_CLIENT_SECRET: '*' },
    docs: 'operate/authentication#oauth-google-github',
  },
  PIWI_OAUTH_GITHUB_CLIENT_SECRET: {
    description: 'GitHub OAuth client secret.',
    category: 'oauth',
    secret: true,
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    requiredWhen: { PIWI_OAUTH_GITHUB_CLIENT_ID: '*' },
  },
  PIWI_OAUTH_ALLOWED_DOMAINS: {
    description: 'Comma-separated verified email domains allowed to sign in via OAuth (all providers).',
    category: 'oauth',
    type: 'list',
    example: 'example.com,corp.example.com',
    relevantWhen: { PIWI_AUTH_ENABLED: 'true' },
    notes: 'Only verified emails in these domains are accepted. Empty means no domain restriction.',
  },
  PIWI_OAUTH_GITHUB_ALLOWED_ORGS: {
    description: 'Comma-separated GitHub org logins a user must belong to (requests read:org scope).',
    category: 'oauth',
    type: 'list',
    relevantWhen: { PIWI_OAUTH_GITHUB_CLIENT_ID: '*' },
  },

  // ── AI — diagnosis model ─────────────────────────────────────────────────
  PIWI_AI_PROVIDER: {
    description:
      'AI provider for failure diagnosis: "anthropic", "openai" (OpenAI-compatible), "codex-cli" (the local Codex CLI), "deepseek-cli" (official DeepSeek Harness), or "claude-cli" (the local Claude Code CLI — offered in the desktop app, or wherever PIWI_CLAUDE_CLI_PATH points at it).',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'enum',
    enum: ['anthropic', 'openai', 'claude-cli', 'codex-cli', 'deepseek-cli'],
  },
  PIWI_AI_API_KEY: {
    description:
      'API key for the diagnosis provider, used while PIWI_AI_PROVIDER is set. It shows as a read-only credential (Settings → Credentials) that reads it from here at each use.',
    category: 'ai',
    secret: true,
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
    requiredWhen: { PIWI_AI_PROVIDER: 'anthropic' },
    notes:
      'Optional for OpenAI-compatible providers that need no key (e.g. a local model). Unused by "claude-cli", "codex-cli", and "deepseek-cli" — the CLI carries its own login.',
  },
  PIWI_AI_MODEL: {
    description:
      'Diagnosis model name (default: claude-opus-4-8 for Anthropic; for "claude-cli" an alias like "opus"/"sonnet", or empty for the CLI default).',
    category: 'ai',
    example: 'claude-opus-4-8',
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
    requiredWhen: { PIWI_AI_PROVIDER: 'openai' },
  },
  PIWI_AI_BASE_URL: {
    description:
      'Base URL of the provider API. Required for "openai" — OpenAI itself (https://api.openai.com/v1) as well as compatible servers (e.g. http://localhost:11434/v1); optional for "anthropic" (a gateway or proxy).',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'url',
    example: 'http://localhost:11434/v1',
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
    requiredWhen: { PIWI_AI_PROVIDER: 'openai' },
  },
  PIWI_AI_TEMPERATURE: {
    description: 'Sampling temperature override for the diagnosis model (OpenAI-compatible only), range 0-2.',
    category: 'ai',
    type: 'number',
    min: 0,
    max: 2,
    since: '0.27.0',
    relevantWhen: { PIWI_AI_PROVIDER: 'openai' },
    notes:
      'Omitted from requests when unset (provider default applies). Reasoning models (o1, o3, GPT-5-class) reject any explicit value — leave this unset for them.',
  },
  PIWI_AI_AUTO_DIAGNOSE: {
    description:
      'Set to "true" to diagnose, when a run finishes, the failure clusters that failed in it and have no completed diagnosis yet (up to PIWI_AI_AUTO_DIAGNOSE_MAX).',
    category: 'ai',
    type: 'boolean',
    default: 'false',
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
  },
  PIWI_AI_LANGUAGE: {
    description:
      'Language for AI-written prose (diagnosis, root cause, cluster titles), e.g. "French". Unset keeps English. Code, locators, paths and error text stay verbatim.',
    category: 'ai',
    example: 'French',
    since: '0.29.0',
    docs: 'guide/ai-provider#response-language',
  },
  PIWI_AI_AUTO_DIAGNOSE_MAX: {
    description: 'Max clusters auto-diagnosed per finished run (budget cap; default 3).',
    category: 'ai',
    type: 'number',
    default: '3',
    min: 1,
    relevantWhen: { PIWI_AI_AUTO_DIAGNOSE: 'true' },
  },

  // ── AI — research model ──────────────────────────────────────────────────
  PIWI_AI_RESEARCH_PROVIDER: {
    description: 'Provider for the optional research (pre-analysis) stage. Falls back to PIWI_AI_PROVIDER.',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'enum',
    enum: ['anthropic', 'openai', 'claude-cli', 'codex-cli', 'deepseek-cli'],
    relevantWhen: { PIWI_AI_RESEARCH_MODEL: '*' },
  },
  PIWI_AI_RESEARCH_MODEL: {
    description: 'Cheaper/faster model for the research stage. Empty disables the two-stage pipeline.',
    category: 'ai',
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
  },
  PIWI_AI_RESEARCH_BASE_URL: {
    description: 'Base URL for the research-stage provider. Falls back to PIWI_AI_BASE_URL.',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'url',
    relevantWhen: { PIWI_AI_RESEARCH_MODEL: '*' },
  },
  PIWI_AI_RESEARCH_API_KEY: {
    description:
      'API key for the research-stage provider. Falls back to PIWI_AI_API_KEY. It shows as a read-only credential that reads it from here.',
    category: 'ai',
    secret: true,
    relevantWhen: { PIWI_AI_RESEARCH_MODEL: '*' },
  },
  PIWI_AI_RESEARCH_TEMPERATURE: {
    description: 'Sampling temperature override for the research model (OpenAI-compatible only), range 0-2.',
    category: 'ai',
    type: 'number',
    min: 0,
    max: 2,
    since: '0.27.0',
    relevantWhen: { PIWI_AI_RESEARCH_MODEL: '*' },
    notes:
      'Omitted from requests when unset (provider default applies). Reasoning models (o1, o3, GPT-5-class) reject any explicit value — leave this unset for them.',
  },

  // ── AI — embedding model ─────────────────────────────────────────────────
  PIWI_AI_EMBEDDING_PROVIDER: {
    description: 'Provider for embeddings (semantic failure clustering). Falls back to PIWI_AI_PROVIDER.',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'enum',
    enum: ['openai'],
    relevantWhen: { PIWI_AI_EMBEDDING_MODEL: '*' },
    notes:
      'Must resolve to an OpenAI-compatible provider — Anthropic has no embeddings API — so the fallback only helps when the main provider is "openai".',
  },
  PIWI_AI_EMBEDDING_MODEL: {
    description: 'Embedding model name (e.g. text-embedding-3-small).',
    category: 'ai',
    example: 'text-embedding-3-small',
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
    notes: 'Empty disables semantic clustering (and the embedding fallbacks).',
  },
  PIWI_AI_EMBEDDING_BASE_URL: {
    description: 'Base URL for the embedding provider. Falls back to PIWI_AI_BASE_URL.',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'url',
    relevantWhen: { PIWI_AI_EMBEDDING_MODEL: '*' },
  },
  PIWI_AI_EMBEDDING_API_KEY: {
    description:
      'API key for the embedding provider. Falls back to PIWI_AI_API_KEY. It shows as a read-only credential that reads it from here.',
    category: 'ai',
    secret: true,
    relevantWhen: { PIWI_AI_EMBEDDING_MODEL: '*' },
  },

  // ── AI — assistant model ─────────────────────────────────────────────────
  PIWI_AI_ASSISTANT_PROVIDER: {
    description: 'Provider for the assistant. Falls back to PIWI_AI_PROVIDER.',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'enum',
    enum: ['anthropic', 'openai', 'claude-cli', 'codex-cli', 'deepseek-cli'],
    since: '0.59.0',
    relevantWhen: { PIWI_AI_ASSISTANT_MODEL: '*' },
  },
  PIWI_AI_ASSISTANT_MODEL: {
    description: 'Model the in-app assistant answers with. Empty uses the diagnosis model.',
    category: 'ai',
    since: '0.59.0',
    relevantWhen: { PIWI_AI_PROVIDER: '*' },
    docs: 'features/assistant#the-model',
  },
  PIWI_AI_ASSISTANT_BASE_URL: {
    description: 'Base URL for the assistant provider. Falls back to PIWI_AI_BASE_URL.',
    category: 'ai',
    destination: 'Your AI provider',
    type: 'url',
    since: '0.59.0',
    relevantWhen: { PIWI_AI_ASSISTANT_MODEL: '*' },
  },
  PIWI_AI_ASSISTANT_API_KEY: {
    description:
      'API key for the assistant provider. Falls back to PIWI_AI_API_KEY. It shows as a read-only credential that reads it from here.',
    category: 'ai',
    secret: true,
    since: '0.59.0',
    relevantWhen: { PIWI_AI_ASSISTANT_MODEL: '*' },
  },
  PIWI_AI_ASSISTANT_TEMPERATURE: {
    description: 'Sampling temperature override for the assistant model (OpenAI-compatible only), range 0-2.',
    category: 'ai',
    type: 'number',
    min: 0,
    max: 2,
    since: '0.59.0',
    relevantWhen: { PIWI_AI_ASSISTANT_MODEL: '*' },
    notes:
      'Omitted from requests when unset (provider default applies). Reasoning models (o1, o3, GPT-5-class) reject any explicit value — leave this unset for them.',
  },

  // ── AI — local Claude CLI ────────────────────────────────────────────────
  PIWI_DEEPSEEK_CLI_PATH: {
    description:
      'Absolute path to the official DeepSeek Harness dsh launcher. Enables deepseek-cli outside the desktop app. Uses only DeepSeek credentials.',
    category: 'ai',
    since: '0.61.0',
    type: 'path',
    docs: 'guide/deepseek-cli#setup',
    example: '/usr/local/bin/dsh',
  },
  PIWI_CODEX_CLI_PATH: {
    description:
      'Absolute path to the local Codex CLI. Enables codex-cli outside the desktop app. Uses the local file-backed ChatGPT login without an API key.',
    category: 'ai',
    since: '0.61.0',
    type: 'string',
    default: '',
    docs: 'guide/codex-cli#setup',
    example: '/usr/local/bin/codex',
  },
  PIWI_CLAUDE_CLI_PATH: {
    description:
      'Absolute path to the `claude` binary for the "claude-cli" provider. Set only when the CLI is not on PATH, or to enable the provider outside the desktop app, where Claude Code must sign in with an Anthropic API key or a cloud provider: a Claude subscription runs only in the desktop app. Auto-detected otherwise.',
    category: 'ai',
    since: '0.30.0',
    example: '/usr/local/bin/claude',
  },

  // ── AI — diagnosis context limits ────────────────────────────────────────
  PIWI_AI_MAX_SAMPLE_ERROR_CHARS: {
    description: 'Max characters of raw error text (per error block).',
    category: 'ai-limits',
    type: 'number',
    default: '10000',
    min: 200,
    max: 50000,
  },
  PIWI_AI_MAX_SCM_PATCH_BUDGET: {
    description: 'Total characters of diff patches across changed files.',
    category: 'ai-limits',
    type: 'number',
    default: '15000',
    min: 0,
    max: 50000,
  },
  PIWI_AI_MAX_AFFECTED_TESTS: {
    description: 'Max affected tests listed in the diagnosis context.',
    category: 'ai-limits',
    type: 'number',
    default: '30',
    min: 1,
    max: 200,
  },
  PIWI_AI_MAX_STEPS: {
    description: 'Max recent test steps included.',
    category: 'ai-limits',
    type: 'number',
    default: '50',
    min: 1,
    max: 200,
  },
  PIWI_AI_MAX_CONSOLE_ENTRIES: {
    description: 'Max console error/warning entries included.',
    category: 'ai-limits',
    type: 'number',
    default: '30',
    min: 0,
    max: 200,
  },
  PIWI_AI_MAX_CONSOLE_ENTRY_CHARS: {
    description: 'Max characters per console entry.',
    category: 'ai-limits',
    type: 'number',
    default: '1000',
    min: 50,
    max: 5000,
  },
  PIWI_AI_MAX_NETWORK_REQUESTS: {
    description: 'Max failed network requests included.',
    category: 'ai-limits',
    type: 'number',
    default: '25',
    min: 0,
    max: 200,
  },
  PIWI_AI_MAX_ARIA_SNAPSHOT_CHARS: {
    description: 'Max characters of the page ARIA snapshot.',
    category: 'ai-limits',
    type: 'number',
    default: '12000',
    min: 0,
    max: 50000,
  },
  PIWI_AI_MAX_TEST_SOURCE_CHARS: {
    description: 'Max characters of the test source snippet.',
    category: 'ai-limits',
    type: 'number',
    default: '8000',
    min: 0,
    max: 50000,
  },
  PIWI_AI_MAX_SOURCE_FILES: {
    description: 'Max full source files fetched from SCM to ground patches (0 disables).',
    category: 'ai-limits',
    type: 'number',
    default: '4',
    min: 0,
    max: 20,
  },
  PIWI_AI_MAX_SOURCE_FILE_CHARS: {
    description: 'Max characters per fetched full source file.',
    category: 'ai-limits',
    type: 'number',
    default: '12000',
    min: 0,
    max: 50000,
  },
  PIWI_AI_MAX_SERVER_LOG_ENTRIES: {
    description: 'Max backend server log entries (from X-Piwi-Logs header) included.',
    category: 'ai-limits',
    type: 'number',
    default: '50',
    min: 0,
    max: 200,
  },
  PIWI_AI_MAX_SERVER_LOG_ENTRY_CHARS: {
    description: 'Max characters per backend server log entry.',
    category: 'ai-limits',
    type: 'number',
    default: '1000',
    min: 50,
    max: 5000,
  },
  PIWI_AI_MAX_SERVER_TRACE_SPANS: {
    description: 'Max backend server spans (from X-Piwi-Trace header) included in AI diagnosis (0 disables).',
    category: 'ai-limits',
    type: 'number',
    default: '40',
    min: 0,
    max: 500,
    since: '0.16.0',
  },
  PIWI_AI_MAX_STEP_INTENTS: {
    description:
      'Max AI-step intent mappings (natural-language prompt → compiled locator) included in a diagnosis (0 disables the section).',
    category: 'ai-limits',
    type: 'number',
    default: '20',
    min: 0,
    max: 100,
    since: '0.24.0',
  },
  PIWI_AI_ASSISTANT_MAX_TOOL_CALLS: {
    description: 'Max tool calls the assistant makes to answer one question.',
    category: 'assistant',
    type: 'number',
    default: '8',
    min: 1,
    max: 30,
    since: '0.59.0',
  },
  PIWI_AI_ASSISTANT_MAX_OUTPUT_TOKENS: {
    description:
      'Max output tokens of one assistant model call. Reasoning models count hidden chain-of-thought against this.',
    category: 'assistant',
    type: 'number',
    default: '2048',
    min: 256,
    max: 16384,
    since: '0.59.0',
  },
  PIWI_AI_ASSISTANT_TURN_TIMEOUT_SECONDS: {
    description: 'Seconds the assistant may spend answering one question, model calls and tool calls together.',
    category: 'assistant',
    type: 'number',
    default: '180',
    min: 15,
    max: 900,
    since: '0.59.0',
  },
  PIWI_AI_ASSISTANT_DAILY_TOKENS_PER_USER: {
    description: 'Tokens (input and output) one user may spend on the assistant in 24 hours. 0 sets no cap.',
    category: 'assistant',
    type: 'number',
    default: '1000000',
    min: 0,
    max: 1000000000,
    since: '0.59.0',
  },
  PIWI_AI_ASSISTANT_DAILY_TOKENS: {
    description: 'Tokens (input and output) the whole instance may spend on the assistant in 24 hours. 0 sets no cap.',
    category: 'assistant',
    type: 'number',
    default: '5000000',
    min: 0,
    max: 1000000000,
    since: '0.59.0',
  },
  PIWI_AI_STEP_MAX_SNAPSHOT_CHARS: {
    description: 'Max characters of the page ARIA snapshot the reporter sends per AI-step authoring iteration.',
    category: 'ai-steps',
    type: 'number',
    default: '24000',
    min: 0,
    max: 100000,
    since: '0.24.0',
  },
  PIWI_AI_STEP_MAX_OUTPUT_TOKENS: {
    description:
      'Max output tokens the model may return per AI-step authoring iteration. Reasoning models count hidden chain-of-thought against this, so raise it (up to 8192) when authoring with one.',
    category: 'ai-steps',
    type: 'number',
    default: '1024',
    min: 256,
    max: 8192,
    since: '0.24.0',
  },
  PIWI_AI_MAX_IMAGES: {
    description: 'Max screenshots auto-included in the diagnosis context.',
    category: 'ai-limits',
    type: 'number',
    default: '5',
    min: 0,
    max: 20,
  },
  PIWI_AI_MAX_PASSED_PEERS: {
    description: 'Max peer tests in the same file listed when they passed.',
    category: 'ai-limits',
    type: 'number',
    default: '20',
    min: 0,
    max: 100,
  },
  PIWI_AI_MAX_CONSOLE_WINDOW: {
    description: 'Max console entries of any type in the window before failure.',
    category: 'ai-limits',
    type: 'number',
    default: '50',
    min: 0,
    max: 200,
  },
  PIWI_AI_SLOW_REQUEST_MS: {
    description: 'Network request duration (ms) threshold for flagging as slow.',
    category: 'ai-limits',
    type: 'number',
    default: '1500',
    min: 100,
    max: 30000,
  },
  PIWI_AI_MAX_TRACE_ACTIONS: {
    description: 'Max actions extracted from trace ZIP for failing-action context (0 disables).',
    category: 'ai-limits',
    type: 'number',
    default: '10',
    min: 0,
    max: 50,
  },
  PIWI_AI_TRACE_DOM_CHARS: {
    description: 'Max characters for the trace-derived DOM/ARIA excerpt in failing-action context.',
    category: 'ai-limits',
    type: 'number',
    default: '6000',
    min: 0,
    max: 20000,
  },
  PIWI_AI_MAX_TRACE_STACK_FRAMES: {
    description: 'Max call-stack frames (with source windows) from the trace call-stack section (0 disables).',
    category: 'ai-limits',
    type: 'number',
    default: '10',
    min: 0,
    max: 50,
  },
  PIWI_AI_MAX_TRACE_NETWORK_REQUESTS: {
    description: 'Max requests included from the trace network stream (0 disables).',
    category: 'ai-limits',
    type: 'number',
    default: '20',
    min: 0,
    max: 200,
  },
  PIWI_AI_MAX_DOM_SNAPSHOT_CHARS: {
    description: 'Max characters of the failure-time DOM snapshot rendered from the trace (0 disables).',
    category: 'ai-limits',
    type: 'number',
    default: '8000',
    min: 0,
    max: 50000,
  },
  PIWI_AI_IMAGE_MAX_EDGE: {
    description: 'Screenshots are downscaled to at most this many pixels on the long edge before being sent.',
    category: 'ai-limits',
    type: 'number',
    default: '1920',
    min: 512,
    max: 8192,
  },

  // ── Ingest storage limits ────────────────────────────────────────────────
  PIWI_INGEST_MAX_CONSOLE_ENTRIES: {
    description: 'Max console entries stored per test execution.',
    category: 'ingest',
    type: 'number',
    default: '200',
    min: 10,
    max: 5000,
  },
  PIWI_IMPORT_MAX_BYTES: {
    description:
      'Max size of a single multipart upload, in bytes: one report or the files of one test, which the reporter sends in a request of their own, or an imported blob report or trace. Lower it to match a reverse proxy that rejects large bodies, so the import page rejects an oversized archive before uploading it. A report, a trace, an attachment or an imported archive is read from its temp file, never whole into memory; an import reads each entry of its archive at once, so it takes archives under 2 GiB whatever this allows.',
    category: 'ingest',
    type: 'number',
    default: String(500 * 1024 * 1024),
    min: 1024 * 1024,
    max: 5 * 1024 * 1024 * 1024,
    since: '0.19.0',
  },
  PIWI_SUBMIT_MAX_BYTES: {
    description:
      "Max size of a run's results sent as one JSON document, in bytes: the reporter's batch submit and the results it sends ahead of a run's files. A larger body is refused (413) before it is read. The server reads and parses the document in memory, so this bounds what one delivery costs it.",
    category: 'ingest',
    type: 'number',
    default: String(256 * 1024 * 1024),
    min: 1024 * 1024,
    max: 512 * 1024 * 1024,
    since: '0.65.0',
  },
  // ── Offline export limits ───────────────────────────────────────────────
  PIWI_EXPORT_MAX_INLINE_BYTES: {
    description:
      'Max size of a single evidence file embedded as a data: URI in an HTML export, in bytes. Larger files are left out of the single-file HTML (and listed as omitted); the ZIP export still carries them at full size.',
    category: 'export',
    type: 'number',
    default: String(8 * 1024 * 1024),
    min: 64 * 1024,
    max: 512 * 1024 * 1024,
    since: '0.19.0',
  },
  PIWI_EXPORT_MAX_BYTES: {
    description:
      "Max total size of one export, in bytes. Evidence is added in order (each execution's attachments, then its traces); a file that would pass the budget is left out and listed as omitted. The archive is built in memory, so this also bounds what a single export costs the server.",
    category: 'export',
    type: 'number',
    default: String(500 * 1024 * 1024),
    min: 1024 * 1024,
    max: 4 * 1024 * 1024 * 1024,
    since: '0.19.0',
  },
  PIWI_EXPORT_MAX_CASES: {
    description:
      'Max executions carrying full evidence in a failure-cluster export (its affected tests) or a run export (its failing tests). The rest are listed by name without their evidence.',
    category: 'export',
    type: 'number',
    default: '25',
    min: 1,
    max: 200,
    since: '0.19.0',
  },
  PIWI_INGEST_MAX_CONSOLE_ENTRY_CHARS: {
    description: 'Max characters stored per console entry.',
    category: 'ingest',
    type: 'number',
    default: '2000',
    min: 200,
    max: 20000,
  },
  PIWI_INGEST_MAX_STEPS: {
    description:
      'Max test steps stored per execution. Past it, the steps that failed are kept first, and one marker step counts the steps dropped.',
    category: 'ingest',
    type: 'number',
    default: '500',
    min: 20,
    max: 5000,
  },
  PIWI_INGEST_MAX_STEP_PARAM_KEYS: {
    description: 'Max param keys stored per step.',
    category: 'ingest',
    type: 'number',
    default: '20',
    min: 1,
    max: 100,
    since: '0.27.0',
  },
  PIWI_INGEST_MAX_STEP_PARAM_VALUE_CHARS: {
    description: 'Max characters stored per step param value.',
    category: 'ingest',
    type: 'number',
    default: '200',
    min: 20,
    max: 2000,
    since: '0.27.0',
  },
  PIWI_INGEST_MAX_STEP_EVENTS: {
    description: 'Max step events stored per execution.',
    category: 'ingest',
    type: 'number',
    default: '1000',
    min: 20,
    max: 10000,
  },
  PIWI_INGEST_MAX_LOCKS: {
    description: 'Max lock names stored per execution.',
    category: 'ingest',
    type: 'number',
    default: '20',
    min: 1,
    max: 100,
    since: '0.27.0',
  },
  PIWI_INGEST_MAX_DIALOGS: {
    description: 'Max browser dialogs stored per execution.',
    category: 'ingest',
    type: 'number',
    default: '50',
    min: 1,
    max: 500,
    since: '0.27.0',
  },
  PIWI_INGEST_MAX_ARIA_CHARS: {
    description: 'Max characters of the ARIA snapshot stored per failing execution.',
    category: 'ingest',
    type: 'number',
    default: '100000',
    min: 1000,
    max: 1000000,
  },
  PIWI_INGEST_MAX_ERROR_CHARS: {
    description: 'Max characters of error text stored per execution (head and tail are kept).',
    category: 'ingest',
    type: 'number',
    default: '20000',
    min: 1000,
    max: 100000,
  },
  PIWI_INGEST_MAX_SAMPLE_ERROR_CHARS: {
    description: 'Max characters of the sample error stored per failure cluster.',
    category: 'ingest',
    type: 'number',
    default: '50000',
    min: 1000,
    max: 200000,
  },
  PIWI_INGEST_MAX_TEST_SOURCE_CHARS: {
    description: 'Max characters of the test source snippet stored per failing execution.',
    category: 'ingest',
    type: 'number',
    default: '50000',
    min: 1000,
    max: 200000,
  },
  PIWI_INGEST_MAX_SOURCE_FRAMES: {
    description: 'Max source stack frames stored per failing execution.',
    category: 'ingest',
    type: 'number',
    default: '8',
    min: 1,
    max: 32,
  },
  PIWI_INGEST_MAX_SOURCE_FRAME_CHARS: {
    description: 'Max characters per stored source frame snippet.',
    category: 'ingest',
    type: 'number',
    default: '4000',
    min: 500,
    max: 20000,
  },
  PIWI_AUTO_MARKERS: {
    description:
      'Automatically create a timeline marker when a run’s Playwright or reporter version is new to its branch and environment (a return to a version they already ran is none), when its runner, browser or a server under test differs from the previous run on the same branch and environment (a new build of the same app version is none), and when a run is flagged as an environment incident (default: enabled). Set to false to disable.',
    category: 'markers',
    type: 'boolean',
    default: 'true',
    docs: 'features/timeline-markers',
    notes: 'Only the exact value `false` disables auto-markers.',
  },

  PIWI_TEST_LOGS_DISABLED: {
    description: 'Disable X-Piwi-Logs response header emission (default: on in development and test, off elsewhere).',
    category: 'testing',
    type: 'boolean',
    docs: 'guide/backend-logs',
    notes:
      'Set on the instrumented backend (Nitro or ASP.NET Core). Unset: capture is on in development and test (Nitro: `NODE_ENV` is `development` or `test`; ASP.NET Core: the environments the app or `PIWI_TEST_LOGS_ENVIRONMENTS` names, Development and Test by default); `true` forces it off everywhere, `false` forces it on in any environment. Overrides every other environment setting.',
  },
  PIWI_TEST_LOGS_ENVIRONMENTS: {
    description:
      'Comma-separated ASP.NET Core environment names the X-Piwi-Logs middleware is active in (default: Development,Test).',
    category: 'testing',
    type: 'list',
    example: 'Development,Podman,Integration',
    docs: 'guide/backend-logs#choosing-the-environments',
    since: '0.39.0',
    notes:
      'Set on the ASP.NET Core backend. Used only when the app configures no environments itself (a `UsePiwiTestLogs` argument or `PiwiTestLogsOptions`). Names match case-insensitively.',
  },
  PIWI_APP_COMMIT: {
    description:
      'The commit the application under test was built from, which its server reports as `appCommit` at `/__piwi/environment` (7 to 40 hexadecimal characters).',
    category: 'testing',
    type: 'string',
    example: '4e6f5164b2a1c0d9e8f7a6b5c4d3e2f1a0b9c8d7',
    docs: 'guide/backend-logs#server-environment',
    since: '0.73.0',
    notes:
      'Set on the instrumented backend (Nitro or ASP.NET Core) by its deploy. The package’s option wins over it; unset, ASP.NET Core reads the source revision the .NET SDK writes into the entry assembly’s informational version, and Nitro the commit variable of its hosting platform (`VERCEL_GIT_COMMIT_SHA`, `RENDER_GIT_COMMIT`, `RAILWAY_GIT_COMMIT_SHA`, `SOURCE_COMMIT`). Any other value is ignored. Served only where capture is on: a production deploy posts a deploy marker with the commit instead.',
  },
  PIWI_APP_VERSION: {
    description:
      'The version of the application under test, which a Nitro server reports as `appVersion` at `/__piwi/environment`.',
    category: 'testing',
    type: 'string',
    example: '1.4.0',
    docs: 'guide/backend-logs#server-environment',
    since: '0.73.0',
    notes:
      'Set on a Nitro backend; the plugin’s `appVersion` option wins over it. ASP.NET Core reports the entry assembly’s informational version instead.',
  },

  // ── Failure clustering ───────────────────────────────────────────────────
  PIWI_CLUSTER_SIMILARITY_THRESHOLD: {
    description: 'Cosine similarity (0–1) above which two failure embeddings merge into one cluster.',
    category: 'clustering',
    type: 'number',
    default: '0.92',
    min: 0,
    max: 1,
    relevantWhen: { PIWI_AI_EMBEDDING_MODEL: '*' },
    notes: 'Must be greater than 0 and at most 1; invalid values fall back to the default.',
  },
  PIWI_CLUSTER_SUGGEST_THRESHOLD: {
    description: 'Similarity at which a failure is suggested (not auto-merged) as related to a cluster.',
    category: 'clustering',
    type: 'number',
    default: '0.80',
    min: 0,
    max: 1,
    relevantWhen: { PIWI_AI_EMBEDDING_MODEL: '*' },
    notes: 'Capped at the merge threshold.',
  },

  // ── SMTP ─────────────────────────────────────────────────────────────────
  PIWI_SMTP_HOST: {
    description: 'SMTP server hostname for outbound email.',
    category: 'smtp',
    destination: 'Your SMTP server',
    example: 'smtp.example.com',
  },
  PIWI_SMTP_PORT: {
    description: 'SMTP port (default 587; 465 for implicit TLS).',
    category: 'smtp',
    type: 'number',
    default: '587',
    min: 1,
    max: 65535,
    relevantWhen: { PIWI_SMTP_HOST: '*' },
  },
  PIWI_SMTP_USER: {
    description: 'SMTP username. Optional — only when the server requires authentication.',
    category: 'smtp',
    relevantWhen: { PIWI_SMTP_HOST: '*' },
  },
  PIWI_SMTP_PASS: {
    description: 'SMTP password. Optional — only when the server requires authentication. Never returned by the API.',
    category: 'smtp',
    secret: true,
    relevantWhen: { PIWI_SMTP_HOST: '*' },
  },
  PIWI_SMTP_FROM: {
    description: 'From address for outbound email (e.g. noreply@example.com).',
    category: 'smtp',
    example: 'noreply@example.com',
    relevantWhen: { PIWI_SMTP_HOST: '*' },
    requiredWhen: { PIWI_SMTP_HOST: '*' },
  },
  PIWI_SMTP_FROM_NAME: {
    description: 'Display name for the from address (optional).',
    category: 'smtp',
    default: 'Piwi',
    relevantWhen: { PIWI_SMTP_HOST: '*' },
  },
  PIWI_SMTP_SECURE: {
    description: 'Set to "true" for implicit TLS (port 465), "false" for STARTTLS or plain SMTP.',
    category: 'smtp',
    type: 'boolean',
    relevantWhen: { PIWI_SMTP_HOST: '*' },
    notes: 'Unset, it is on when PIWI_SMTP_PORT is 465 and off otherwise.',
  },

  // ── Integrations ─────────────────────────────────────────────────────────
  PIWI_SCM_GITLAB_HOSTS: {
    description:
      'Self-hosted GitLab host names (comma-separated, e.g. gitlab.example.com) Piwi may send an SCM credential to. The GitLab cloud needs no entry; a self-hosted GitLab not listed here is not read.',
    category: 'integrations',
    destination: 'Your git host',
    type: 'list',
    example: 'gitlab.example.com',
    since: '0.43.0',
    docs: 'guide/source-control#which-repository',
  },
  PIWI_SCM_GITHUB_HOSTS: {
    description:
      'GitHub Enterprise host names (comma-separated, e.g. github.example.com, or octocorp.ghe.com for GitHub Enterprise Cloud with data residency) Piwi may call for pull-request feedback. GitHub itself needs no entry; a GitHub Enterprise host not listed here is not called.',
    category: 'integrations',
    destination: 'Your git host',
    type: 'list',
    example: 'github.example.com',
    since: '0.84.0',
    docs: 'guide/github-app#github-enterprise',
    notes:
      'A GitHub Enterprise Server is called on `https://<host>/api/v3`, GitHub Enterprise Cloud with data residency on `https://api.<host>`. It is reached through a GitHub App (`PIWI_GITHUB_APP_HOST`): an SCM credential cannot be bound to its API.',
  },
  PIWI_GITHUB_APP_ID: {
    description:
      'The id of the GitHub App pull-request feedback posts through (shown on the App’s settings page). With PIWI_GITHUB_APP_PRIVATE_KEY, statuses, comments and check runs post as the App on every repository it is installed on; elsewhere they go with the project’s SCM credential.',
    category: 'integrations',
    destination: 'Your git host',
    example: '123456',
    since: '0.84.0',
    docs: 'guide/github-app',
  },
  PIWI_GITHUB_APP_PRIVATE_KEY: {
    description:
      'The GitHub App’s private key, the PEM file GitHub generates for it. A key on one line with `\\n` for its line breaks is read too.',
    category: 'integrations',
    secret: true,
    destination: 'Your git host',
    since: '0.84.0',
    docs: 'guide/github-app',
    notes:
      'It signs a JWT valid nine minutes, sent only to the App’s host, which trades it for an installation token narrowed to the one repository a run reports; the token is kept until five minutes before it expires.',
  },
  PIWI_GITHUB_APP_HOST: {
    description:
      'The host the GitHub App lives on, when it is not GitHub itself: a GitHub Enterprise host, which PIWI_SCM_GITHUB_HOSTS must list. Unset, the App is GitHub’s. The App is used only for repositories on its host.',
    category: 'integrations',
    destination: 'Your git host',
    example: 'github.example.com',
    since: '0.84.0',
    docs: 'guide/github-app#github-enterprise',
  },
  PIWI_CI_SERVER_URL: {
    description:
      "Base URL of the instance's CI server (e.g. https://jenkins.example.com/), where a project's CI re-run goes when it dispatches through a CI server and sets no base URL of its own. The instance token is sent only to URLs under it, so a path confines it (https://jenkins.example.com/job/qa/ sends it only to the jobs of the qa folder). It goes only with a preset's request, never a Custom one.",
    category: 'integrations',
    destination: 'Your CI server',
    type: 'url',
    example: 'https://jenkins.example.com/',
    since: '0.67.0',
    docs: 'features/ci-actions',
  },
  PIWI_CI_SERVER_USER: {
    description:
      'User name the instance CI server token belongs to, paired with it as an HTTP Basic credential (Jenkins).',
    category: 'integrations',
    example: 'piwi-bot',
    since: '0.67.0',
    relevantWhen: { PIWI_CI_SERVER_URL: '*' },
  },
  PIWI_CI_SERVER_TOKEN: {
    description:
      "API token of the instance's CI server, sent only to URLs under PIWI_CI_SERVER_URL, by a CI server action that names no credential. It is listed in Settings → Credentials as a read-only credential, and its uses are logged there. Give it to a CI user allowed to build only the jobs Piwi should start. Never returned by the API.",
    category: 'integrations',
    secret: true,
    since: '0.67.0',
    relevantWhen: { PIWI_CI_SERVER_URL: '*' },
  },
  PIWI_CI_SERVER_HOSTS: {
    description:
      'CI server hosts (comma-separated, e.g. jenkins.internal:8080) that every request to a CI server may reach on a private address, besides the host and port of PIWI_CI_SERVER_URL: a re-run or Flake Lab dispatch, a CI action’s Check and job listings, and a per-user token test. A name without a port allows every port of that host. Any other host must resolve to public addresses only, or the request is refused before it is sent; the desktop app reaches any host. A listed host may also be reached over http.',
    category: 'integrations',
    destination: 'Your CI server',
    type: 'list',
    example: 'jenkins.internal:8080',
    since: '0.67.0',
    docs: 'features/ci-actions',
  },
  PIWI_PRIVATE_HOSTS: {
    description:
      'Hosts (comma-separated, e.g. ollama:11434,jira.lan) a Jira site or an AI base URL set in Settings may reach on a private address: a loopback, private, link-local or reserved one. A name without a port allows every port of that host. The host of an address the environment sets (PIWI_JIRA_BASE_URL, PIWI_AI_BASE_URL and the AI roles’ base URLs) is allowed without being listed, and so is any address in the desktop app. Any other address must resolve to public addresses only.',
    category: 'integrations',
    type: 'list',
    example: 'ollama:11434,jira.lan',
    since: '0.79.0',
    docs: 'operate/production-checklist#private-hosts',
  },
  PIWI_CI_SERVER_ALLOWED_INPUTS: {
    description:
      'Input names (comma-separated, e.g. TARGET_ENV,SUITE) a CI action may send to a request that carries the instance CI server token. A request under PIWI_CI_SERVER_URL with that token sends the Playwright arguments and the dispatch id and no other input, so a project admin cannot set other parameters on jobs the token can build; names listed here are sent. A credential saved in Settings → Credentials has its own list. Names are case-sensitive; empty by default.',
    category: 'integrations',
    type: 'list',
    example: 'TARGET_ENV,SUITE',
    since: '0.70.0',
    relevantWhen: { PIWI_CI_SERVER_URL: '*' },
    docs: 'features/ci-actions',
  },
  PIWI_JIRA_BASE_URL: {
    description: 'Base URL of the Jira Cloud site to connect (e.g. https://your-team.atlassian.net).',
    category: 'integrations',
    destination: 'Your issue tracker (Jira)',
    type: 'url',
    example: 'https://your-team.atlassian.net',
    since: '0.29.0',
    docs: 'operate/integrations#connecting-jira-cloud',
  },
  PIWI_JIRA_EMAIL: {
    description: 'Atlassian account email the API token belongs to.',
    category: 'integrations',
    example: 'you@example.com',
    since: '0.29.0',
    relevantWhen: { PIWI_JIRA_BASE_URL: '*' },
    requiredWhen: { PIWI_JIRA_BASE_URL: '*' },
  },
  PIWI_JIRA_API_TOKEN: {
    description:
      'Jira Cloud API token (from id.atlassian.com). With the other PIWI_JIRA_* variables it creates a read-only Jira connection, whose read-only credential (Settings → Credentials) reads the token from here. Never returned by the API.',
    category: 'integrations',
    secret: true,
    since: '0.29.0',
    relevantWhen: { PIWI_JIRA_BASE_URL: '*' },
    requiredWhen: { PIWI_JIRA_BASE_URL: '*' },
  },
  PIWI_ZEPHYR_API_TOKEN: {
    description:
      'Zephyr Scale Cloud API access token (Jira: profile picture → Zephyr API keys). Setting it creates a read-only, environment-managed Zephyr Scale connection, whose read-only credential (Settings → Credentials) reads the token from here. Never returned by the API.',
    category: 'integrations',
    secret: true,
    since: '0.68.0',
    docs: 'operate/zephyr-scale',
  },
  PIWI_ZEPHYR_REGION: {
    description: 'Region of the Zephyr Scale Cloud host the token belongs to: "us", "eu", "au" or "de".',
    category: 'integrations',
    destination: 'Zephyr Scale Cloud',
    type: 'enum',
    enum: ['us', 'eu', 'au', 'de'],
    default: 'us',
    since: '0.68.0',
    relevantWhen: { PIWI_ZEPHYR_API_TOKEN: '*' },
    notes: 'Any other value is logged and ignored, and the region stays `us`.',
  },
  PIWI_TEST_MANAGEMENT_REQUESTS_PER_MINUTE: {
    description:
      'How many requests a minute Piwi sends to a test management tool (Zephyr Scale Cloud) per connection: the test case catalog read, the pickers and the Refresh catalog button share this budget.',
    category: 'integrations',
    type: 'number',
    default: String(DEFAULT_TEST_MANAGEMENT_REQUESTS_PER_MINUTE),
    min: MIN_TEST_MANAGEMENT_REQUESTS_PER_MINUTE,
    max: MAX_TEST_MANAGEMENT_REQUESTS_PER_MINUTE,
    since: '0.68.0',
    docs: 'operate/zephyr-scale',
    notes: 'A value that is not a whole number in range is logged once and the default is used.',
  },
  PIWI_INTEGRATIONS_SYNC_MINUTES: {
    description: 'How often, in minutes, Piwi reads ticket statuses back from the tracker.',
    category: 'integrations',
    type: 'number',
    default: String(DEFAULT_INTEGRATIONS_SYNC_MINUTES),
    min: MIN_INTEGRATIONS_SYNC_MINUTES,
    max: MAX_INTEGRATIONS_SYNC_MINUTES,
    since: '0.29.0',
    docs: 'operate/integrations#status-sync',
  },

  // ── Wasted-time analysis ─────────────────────────────────────────────────
  PIWI_WASTED_WAIT_PATTERNS: {
    description:
      'Glob patterns (comma or newline separated) defining which wait steps count as wasted time. Locks the UI when set.',
    category: 'wasted-time',
    type: 'list',
    default: 'Wait for timeout*,*waitForTimeout*',
    notes:
      'Case-insensitive globs (`*` and `?`) matched against a wait step’s title or source location. Use `*` to count every wait.',
  },

  PIWI_CI_MINUTE_COST: {
    description:
      'Cost of one CI minute as an amount and an ISO 4217 currency code (e.g. "0.008 USD"). When set, every wasted-time number in the analytics widgets and quality reports is followed by its cost, and the setting in Settings → Performance is read-only. Unset shows minutes only.',
    category: 'wasted-time',
    example: '0.008 USD',
    since: '0.39.0',
    docs: 'features/slow-tests#cost-of-a-ci-minute',
  },

  // ── Demo / build mode ────────────────────────────────────────────────────
  PIWI_DEMO_MODE: {
    description: 'Set to "true" to build the standalone client-side demo SPA (no server).',
    category: 'demo',
    runtimeOnly: true,
    type: 'boolean',
  },

  // ── Test harness only (not user settings) ────────────────────────────────
  PIWI_BASE_URL: {
    description: 'Base URL of the server the E2E suite targets (defaults to http://localhost:7494, the dev server).',
    category: 'test',
    runtimeOnly: true,
  },
  PIWI_POSTGRES_TEST_URL: {
    description: 'PostgreSQL connection string used by the Postgres test suite.',
    category: 'test',
    runtimeOnly: true,
    secret: true,
  },
  PIWI_S3_TEST_BUCKET: {
    description: 'S3 bucket for the storage integration tests.',
    category: 'test',
    runtimeOnly: true,
  },
  PIWI_S3_TEST_REGION: {
    description: 'Region for the S3 storage integration tests.',
    category: 'test',
    runtimeOnly: true,
  },
  PIWI_S3_TEST_ACCESS_KEY_ID: {
    description: 'Access key id for the S3 storage integration tests.',
    category: 'test',
    runtimeOnly: true,
    secret: true,
  },
  PIWI_S3_TEST_SECRET_ACCESS_KEY: {
    description: 'Secret access key for the S3 storage integration tests.',
    category: 'test',
    runtimeOnly: true,
    secret: true,
  },
  PIWI_S3_TEST_ENDPOINT: {
    description: 'Custom endpoint for the S3 storage integration tests.',
    category: 'test',
    runtimeOnly: true,
  },
  PIWI_LIVE_JIRA_PROJECT_KEY: {
    description: 'Jira project key the live Jira E2E files into (with PIWI_JIRA_* credentials).',
    category: 'test',
    runtimeOnly: true,
    since: '0.29.0',
  },
  PIWI_TEST_CLEANUP_ENABLED: {
    description:
      'Allow the E2E cleanup endpoint (`DELETE /api/tests/cleanup`) on a production build, which CI needs because it runs the suite against one. Never set it on a real deployment.',
    category: 'test',
    runtimeOnly: true,
    type: 'boolean',
    since: '0.19.0',
  },
} as const satisfies Record<string, PiwiEnvVarMeta>;

/** Typed union of every `PIWI_*` env var name. */
export type PiwiEnvVarName = keyof typeof PIWI_ENV_VARS;

/** Metadata for a single env var. */
export function getEnvVarMeta(name: PiwiEnvVarName): PiwiEnvVarMeta {
  return PIWI_ENV_VARS[name];
}

/** All env var names in a given category. */
export function envVarsByCategory(category: PiwiEnvVarCategory): PiwiEnvVarName[] {
  return (Object.keys(PIWI_ENV_VARS) as PiwiEnvVarName[]).filter((name) => PIWI_ENV_VARS[name].category === category);
}

/** Numeric semver comparison (missing segments count as 0). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Whether a variable exists in the given server version, per its
 * `since`/`until` range. Baseline vars (no `since`) exist in every version.
 */
export function envVarAppliesToVersion(name: PiwiEnvVarName, version: string): boolean {
  const meta: PiwiEnvVarMeta = getEnvVarMeta(name);
  if (meta.since && compareVersions(version, meta.since) < 0) return false;
  if (meta.until && compareVersions(version, meta.until) >= 0) return false;
  return true;
}

/** Every distinct version mentioned in a `since`/`until` range, ascending. */
export function knownRegistryVersions(): string[] {
  const versions = new Set<string>();
  for (const meta of Object.values(PIWI_ENV_VARS) as PiwiEnvVarMeta[]) {
    if (meta.since) versions.add(meta.since);
    if (meta.until) versions.add(meta.until);
  }
  return [...versions].sort(compareVersions);
}
