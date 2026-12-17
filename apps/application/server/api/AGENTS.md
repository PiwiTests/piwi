# Dashboard API routes: agent guide

Rules for the Nitro routes (`server/api/`, `server/routes/`) and the authorization helpers they call. Read
[`../../AGENTS.md`](../../AGENTS.md) first. Run ingestion (`server/api/test-runs/`) has its own guide:
[`test-runs/AGENTS.md`](test-runs/AGENTS.md).

## Adding an endpoint

- A file under `server/api/` with an `eventHandler()` that gets the database from `getDatabase()`, a
  `defineRouteMeta` block ([OpenAPI annotations](#openapi-annotations)) that declares its `x-required-permission`, and
  the access helper the [authorization rules](#per-route-permissions-are-declared-once-in-the-route-meta) call for.
- **No address the browser requests may contain `analytics`** (in a route path, a query key or a value): uBlock Origin
  and other blockers refuse such requests, and the page then shows nothing. The analytics routes live under
  `/api/widgets`, `/api/dashboards` and `/api/rollups`; `tests/unit/blocked-request-words.test.ts` checks the routes
  and the app's requests.
- **A numeric route param is read with `requireRouteId`** (`requireRouteIndex` for a 0-based position, `parseRouteId`
  of `#shared/route-id` for a route whose refusal is not a 400), never with `parseInt` or `Number`, which read `12abc`
  as 12 and pass an id above PostgreSQL's `serial` (`tests/unit/route-permission-raw-path.test.ts`). The demo router
  refuses its `(\d+)` captures the same way (`tests/unit/demo-access.test.ts`).
- **An endpoint the demo serves too gets its demo handler**; `npm run app:check:demo` compares the route patterns. See
  [`app/demo/AGENTS.md`](../../app/demo/AGENTS.md).
- **A settings route returns whether a secret is set, never its value** (an API key, an SCM token, the SMTP password):
  the AI settings answer "API key presence", the SMTP settings `configured`.
- **Read-only mode refuses every write under `/api/` and `/oauth/`** (`server/middleware/read-only.ts`,
  `readOnlyRefuses` in `server/utils/read-only-routes.ts`): a POST that only reads is listed there by method and path,
  a GET that writes as a side effect skips its write while `isReadOnly()` (or refuses when the write is its purpose; a provider sign-in's audit log row is written all the same),
  and a scheduled task, a plugin or a startup pass that writes asks `readOnlyNow` first (`tests/unit/read-only.test.ts`).
- **A limit the operator can set is read through its one helper**, never from its `PIWI_*` variable:
  `storageQuotaBytes`, `resolveMaxUploadBytes`, `resolveMaxSubmitBytes`, `retentionDays`, `isReadOnly`, which take the
  operator's value first (`shared/operator-limits.ts`, `tests/unit/operator-limits.test.ts`).
- On the desktop app, every `/api` and `/mcp` request also needs the desktop token
  (`server/middleware/desktop-guard.ts`, and `desktopRunSocketRefusal` for the runs' socket, which no middleware sees);
  its open routes: [`apps/desktop/AGENTS.md`](../../../desktop/AGENTS.md).

## Authentication & authorization

The authorization model is described in [`ARCHITECTURE.md`](../../ARCHITECTURE.md#shared-types-and-core); its design
record is `proposals/roles-and-groups.md`.

- **Authentication is optional**, turned on by `PIWI_AUTH_ENABLED=true`. When it is off, `requireAuth()` returns a
  virtual administrator (`ADMIN_ACCESS`), so every endpoint keeps working and the UI allows everything.
- **With authentication off, the server answers only an IP, `localhost` or `*.localhost` `Host`, the host of
  `PIWI_SITE_URL` or a name `PIWI_ALLOWED_HOSTS` lists**, a container's name included
  (`server/middleware/allowed-host.ts`, `isAllowedHostWithoutAuth`). It reads `Host` alone, never `X-Forwarded-Host`
  (`tests/unit/allowed-host.test.ts`).
- **With authentication on, a request signs in with a session cookie (the browser) or an API key** (`pd_` prefix, as a
  Bearer token or in `X-API-Key`). An API key carries its owner's access (instance role and project roles), nothing
  more and nothing less, unless its `permissions` column names the only ones it holds.
- **A key that holds some permissions only (a run target's) serves its own routes alone**: `requireAuth` refuses it,
  `getUserByApiKey` answers null for it, and only `requireRunTarget` (`server/utils/run-requests.ts`) takes it
  (`tests/unit/run-requests.test.ts`).
- **A connected app hears its requests and stops on its stream** (`server/utils/run-target-events.ts`):
  `publishRunRequest` once a request is stored and has passed the waiting cap, a `stop` to the app that holds a
  request, `publishWithdrawn` when a waiting request is stopped or claimed, and `revoked` on its key's revoke and on its
  owner's delete. A path that creates, stops, claims or revokes another way publishes too
  (`tests/unit/run-target-publish.test.ts`).
- **A route that changes the caller's own credentials or email, or creates a credential, refuses an API key**: it
  calls `requireSessionAuth` (or `refuseApiKey` after `requireAuth`), so a key never creates a key, connects a client
  or changes its own account's credentials or email (`tests/unit/session-only-routes.test.ts`). An administrator's key
  still manages other users and creates accounts with a password: it is as powerful as the administrator's password.
- **`/mcp` also takes an OAuth access token** (`pdo_` prefix), from the authorization server MCP clients sign in
  through (`server/utils/mcp-oauth.ts`, the `/.well-known/*` and `/oauth/*` routes, design record `adr/mcp-oauth.md`).
  Only `requireMcpAuth` accepts it, never `requireAuth`, so the REST API refuses it: keep it that way. Each grant owns
  an `api_keys` row named after the client, whose value is never handed out: the row carries the access, the write log
  names it, and deleting it ends the grant (foreign-key cascade). Every 401 from `/mcp` carries the `WWW-Authenticate`
  challenge from which clients discover the authorization server.
- **A client ID metadata document is fetched only at the authorize endpoint, once the rest of the request checked
  out, through `safeFetch` with no redirect** (`server/utils/mcp-oauth-client-metadata.ts`, design record
  `adr/mcp-client-metadata-documents.md`): a public address on the default port, a size cap, one deadline with DNS
  included and `MAX_FETCHING` at once. Off unless `PIWI_MCP_CLIENT_METADATA_DOCUMENTS=true`; while off, a URL `client_id`
  and its tokens are refused (`tests/unit/mcp-oauth-client-metadata.test.ts`).
- **The authorize endpoint never redirects an error to the client's redirect URI.** Registration is open, so that would
  make the instance an open redirector: every refusal lands on the consent page, and only the user's Allow or Deny
  sends the browser to the client.
- **Permissions only add up.** A role binding (`role_bindings`) gives a user or a group (exactly one of `user_id` and
  `group_id`) one project role on one project, or on all projects, present and future (`project_id` null). A user's
  permissions on a project are the union of every role they hold there, directly or through their groups: there are no
  deny rules, groups do not nest, and a group never carries the instance role (`users.role`).
- **Code names roles and permissions through `#shared/permissions`** (`InstanceRole`, `ProjectRole`, `Permission`,
  `ROLE_PERMISSIONS`), never as raw string literals; route meta is the one exception (below). The UI's labels and
  one-line descriptions are `INSTANCE_ROLE_LABELS`, `PROJECT_ROLE_LABELS` and `PROJECT_ROLE_DESCRIPTIONS`.

### Per-route permissions are declared once, in the route meta

A route's `defineRouteMeta` declares what it needs in `openAPI['x-required-permission']`. That one literal drives
**both** the API reference's display (`/settings/api`) and the enforcement: `requireAuth(event)` reads it from the compiled route metas
(`server/utils/route-required-permission.ts`, matched with rou3 exactly as Nitro dispatches).

```typescript
defineRouteMeta({ openAPI: { tags: ['Failure Clusters'], summary: '…', 'x-required-permission': 'triage:write' } });

export default eventHandler(async (event) => {
  const id = requireRouteId(event, 'id', 'failure cluster ID');
  // requireAuth runs inside; the route's permission is checked on the cluster's project
  const { db, projectId } = await requireResolvedProjectAccess(event, id, resolveClusterProjectId, 'Failure cluster');
});
```

- **Values:** one permission (`'triage:write'`); an inline array, where any one suffices; or `'signed-in'` for a route
  any signed-in user may call (their profile, API keys, dashboards, channels, subscriptions). Omit the field only for a
  public route or one authenticated by a token of its own (the reporter's streaming routes, see
  [`test-runs/AGENTS.md`](test-runs/AGENTS.md#stream-tokens)).
- **It MUST be inline string literals.** Nitro's meta extractor folds only inline `ObjectExpression`,
  `ArrayExpression` and `Literal` nodes, so a variable, a function call or an imported constant is silently dropped.
- **`requireAuth(event)` makes only the early check, never the per-project decision.** It identifies the user, loads
  their `AccessSummary` into `event.context.access` (instance role, project roles own and through groups) and applies
  `passesEarlyCheck`: `signed-in` and `project:read` pass for any signed-in user, an instance permission needs an
  administrator, and any other project permission needs that permission on at least one project. It refuses with 403
  before the handler's own work.
- **`requireAuth(event, permission)` overrides the meta** for a handler whose permission depends on the request
  (`integrations/actions.get.ts` needs `connections:manage` for a connection's activity, `project:read` for a
  project's); the meta then documents the usual case.
- **No response carries `test_runs.stream_token`, `live_view_key_digests` or `reporter_id`**: a handler returning run
  rows selects `publicRunColumns()` (`shared/handlers/public-run.ts`); a list says `mine` of the viewer's own runs.
- **No CORS, and no cross-site writes.** `server/middleware/cross-site.ts` refuses any state-changing request whose
  `Sec-Fetch-Site` is `cross-site` or `same-site` (browser extensions excepted), and, with authentication off only,
  one without that header whose `Origin` is opaque or names neither the `Host` header's host and port nor
  `PIWI_SITE_URL`'s (any scheme) nor a name `PIWI_ALLOWED_HOSTS` names, `*` aside (`tests/unit/cross-site.test.ts`). No route
  sends `Access-Control-Allow-Origin` except the trace archives the hosted trace viewer reads. Browser clients are
  same-origin pages or Piwi Picker's background worker; every other client (reporter, CLI, MCP, IDE clients) sends no
  browser metadata.

### Project-level permissions

The early check only proves the user holds the permission _somewhere_. The project helpers of
`server/utils/project-access.ts` make the real decision, with the route's permission:

- **A route whose `:id` is the project id** calls `requireRouteId(event, 'id', label)`, then
  `requireProjectAccess(event, projectId)`.
- **A route scoped by a child entity** (run, case, cluster, execution, diagnosis) calls
  `requireResolvedProjectAccess(event, id, resolveXProjectId, notFoundLabel)`. It authenticates, resolves the project,
  answers 404 for a missing entity, then authorizes, and returns `{ db, projectId, user }`.
- **Authenticate before any lookup by a request's id**, so a caller without credentials gets 401 whether the id exists
  or not. A handler that loads the row itself calls `requireAuth(event)`, then `requireProjectPermission(event,
  projectId)` (`tests/unit/request-access.test.ts`, `tests/unit/route-permissions.test.ts`).
- **A private run (origin `request`) is its requester's alone** (`isVisibleRun`, `notPrivateRun` in
  `shared/run-eligibility.ts`): the run and execution resolvers take the viewer's id and answer a run they may not see
  as missing, and every list a project's members read leaves it out (`notLabRun` sets it aside). With no viewer, or
  authentication off, nobody sees it (`tests/unit/request-tokens.test.ts`).
- Both refuse with 403: "No access to this project" when the user cannot read the project, "Insufficient permissions"
  when they read it without the route's permission.
- **A list handler takes the user's project scope**: `getProjectScope(db, user, permission = 'project:read')` returns
  `'all'` or the `Set<number>` of projects where the user holds `permission` (`listProjects(db, scope)`,
  `getProjectMenu`, `getRecentTestRuns`, `searchProjectsTestRunsCases`). An empty set returns `[]` at once.
- **A write route that authorizes through a scope MUST pass its permission**:
  `getProjectScope(db, user, 'triage:write')`, then `scopeAllows(scope, projectId)`. The default scope is every readable
  project, so someone who reads project A and triages project B could otherwise triage A. Creating a project on first
  submission needs `run:submit` on all projects (`scope === 'all'`).
- `tests/unit/route-permissions.test.ts` checks every route's meta value and these calls.
- Plain `requireAuth` is only for routes with no project scoping (instance permissions, `signed-in`).
- **The UI asks `useAuth().can(permission, projectId?)` or `canAnywhere(permission)`**, built on the `AccessSummary`
  that `/api/auth/me` returns. It only hides or disables a control: the server decides. With authentication off,
  everything is allowed.
- **The last administrator can be neither demoted nor deleted.**
- **A Project admin edits role bindings only on projects where they hold `project:members`**, never on all projects
  (that takes `users:manage`, an administrator's).
- **A Project admin's user list holds only the users who can open a project they can open** (`listUserSummaries`):
  anyone else is found, and added to a project, only by their whole username, never by id or in a list
  (`replaceProjectMembers`). `tests/unit/access-management-routes.test.ts`.
- **A project reads and writes its tracker only through the connection its binding names**: filing refuses any other
  and the draft proposes none, a link is matched and read against that one alone, and the sync, the webhook, the
  policies and the outbox pass by a link or a write on another (`server/utils/integrations/bound-connection.ts`).
  `tests/unit/issue-create-routes.test.ts`, `tests/unit/issue-link-routes.test.ts`.
- **No row keeps a share link's token**, only its hash (`share_links`): an issue body queued or filed with a share
  link holds its URL with the token redacted, the link minted as the issue is sent and its token read back from the
  issue for a rewrite (`server/utils/integrations/share-url.ts`, `tests/unit/integrations-share-link.test.ts`).
- **An `issue:create` route under `integrations/connections/[id]/` calls `requireConnectionAccess` before its cache
  and the tracker**: `issue:create` on a project bound to the connection, `project:manage` anywhere or
  `connections:manage`, else the 404 of a missing connection. `tests/unit/connection-read-routes.test.ts`.
- **A notification addressed to one user (`targetUserId`) still needs their access to every project it is about**:
  `notifyFixAuthor` checks it before the email (`tests/unit/fix-author.test.ts`), the stream before delivering
  (`tests/unit/notification-stream.test.ts`). A subscriber's, and a personal channel's owner's, is checked when a
  delivery is queued (`match.ts`) and again when the outbox sends it, digests included, with the subscription's mute
  and active state, and a quality report's against every project of its snapshot (`undeliverableReason` in
  `dispatch.ts`, `tests/unit/notification-dispatch-access.test.ts`).
- **A change to who may sign in, what they may do, or a setting, a credential, a connection or a channel is recorded
  in the audit log** once it is made, with the request's actor (`requestAuditActor`, `server/utils/audit.ts`), only
  when something changed, and with details that never hold a secret, a token or a setting's value (a changed setting
  is named by its field): through the shared handlers that take the actor, or the builders the route and its demo
  handler both call (`tests/unit/audit-events.test.ts`, design record `adr/audit-log.md`).
- **Changing a user's instance role, or signing out, bumps `sessionEpoch`** and so ends their sessions. Project role
  and group changes need no such step: access is loaded on every request.

### OpenAPI annotations

Every endpoint gets a `defineRouteMeta({ openAPI: … })` block: it feeds `/_openapi.json` and the API reference (`/settings/api`), and it is the
only place endpoint documentation is written. A public endpoint declares `security: []`; every other one inherits the
root-level `security: [{ bearerAuth: [] }, { sessionCookie: [] }]` of `nuxt.config.ts` (whose `meta` is cast `as any`
on purpose, to allow those fields).
