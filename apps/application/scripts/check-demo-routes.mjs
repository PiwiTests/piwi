/**
 * check-demo-routes.mjs
 *
 * Compares the real Nuxt server API routes (derived from file names under
 * server/api/) against the patterns registered in app/demo/api/router.ts.
 *
 * Run from the `application/` directory:
 *   node scripts/check-demo-routes.mjs
 *
 * Exits with code 1 if any server route is missing from the demo router and
 * is not on the INTENTIONALLY_EXCLUDED list below, or if a demo route does not
 * declare the permission its server twin declares in `x-required-permission`
 * (any but `project:read` and `signed-in`, which every acting user passes).
 */

import { readdirSync, readFileSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');

// ── Routes that are intentionally absent from the demo router ─────────────
//
// These are server-only write endpoints that don't make sense in a static
// client-side demo (no persistent server, no file system, no SCM access).
const INTENTIONALLY_EXCLUDED = new Set([
  'GET /api/ai/deepseek-cli/status', // official local CLI credentials have no browser-demo equivalent
  'GET /api/ai/codex-cli/status', // local CLI authentication has no browser-demo equivalent
  'POST /api/auth/setup', // initial admin setup (server only)
  'GET /api/credentials/:id/authorize', // sends a person to GitLab or Bitbucket; the demo talks to no host and takes the authorization through its token route
  'GET /api/credentials/oauth/callback', // where GitLab or Bitbucket sends a person back; the demo talks to no host
  'POST /api/test-runs/submit', // bulk result submission (no server in demo)
  'POST /api/test-runs/upload', // multipart upload (no server in demo)
  'POST /api/test-runs/upload/results', // a run's results ahead of its files (no server in demo)
  'POST /api/test-runs/start', // alternate streaming start (server only)
  'POST /api/test-runs/declare', // a CI job that failed before its tests (no pipeline in demo)
  'POST /api/test-runs/:id/case-files', // file upload during live run (server only)
  'DELETE /api/tests/cleanup', // test-suite cleanup hook (server only)
  'POST /api/traces/check', // trace dedup check (server only)
  'GET /api/integrations/connections/:id/icon', // a tracker icon fetched with the connection's credentials; the demo's pickers carry no icons
  'GET /api/auth/avatar', // the signed-in user's profile picture; the demo stores no upload and its users sign in with no provider, so none has one
  'POST /api/test-runs/:id/gate', // CI gate policy — there is no pipeline to gate in a browser demo
  'POST /api/projects/:id/selections/impact', // impact-from-diff — needs a local git diff the browser demo cannot produce
  'POST /api/projects/:id/run-plans/sources', // pass reuse — plans need a local git diff the browser demo cannot produce
  'POST /api/projects/:id/run-plans', // pass reuse — needs the diffs `piwi plan` computes from a local checkout
  'GET /api/projects/:id/run-plans/:planId', // pass reuse — reads a plan only `POST /api/projects/:id/run-plans` stores
  'POST /api/projects/:id/shard-split', // the reporter's balanced sharding — asked by a sharded Playwright run, which the browser demo has none of
  'GET /api/desktop/reporter-config', // desktop build only; returns null everywhere else, including the demo
  'GET /api/desktop/team/executions/:id/comparison', // desktop build only; asks the team instance the app connected to, 404 everywhere else
  'GET /api/desktop/team/test-cases/:id/comparison', // desktop build only; asks the team instance the app connected to, 404 everywhere else
  'GET /api/desktop/team/projects', // desktop build only; lists the projects of the team instance the app connected to, 404 everywhere else
  'POST /api/desktop/import-local', // desktop build only; reads local files, 404 everywhere else
  'POST /api/desktop/import-bug-report', // desktop build only; reads a local .piwibug, 404 everywhere else
  'GET /api/desktop/live-runs', // desktop build only; reports the shell's watched runs, empty everywhere else
  'GET /api/desktop/events', // desktop build only; the desktop window's run progress and page requests, read only inside the shell
  'POST /api/desktop/repro-requests', // desktop build only; Piwi Picker asks the app to run a report, 404 everywhere else
  'GET /api/desktop/repro-requests/:id', // desktop build only; a repro request and its verdict, 404 everywhere else
  'PATCH /api/desktop/repro-requests/:id', // desktop build only; the window records what it did with a request
  'GET /api/desktop/repro-requests/:id/spec', // desktop build only; the shell reads the spec it writes and runs
  'POST /api/desktop/picker-pairings', // desktop build only; Piwi Picker asks to pair with the app, 404 everywhere else
  'GET /api/projects/:id/folder-hints', // read only by the desktop app's folder dialog; the demo has no folder to link
  'GET /api/desktop/picker-pairings/:id', // desktop build only; Piwi Picker polls for the answer
  'PATCH /api/desktop/picker-pairings/:id', // desktop build only; the window allows or denies a pairing
  'GET /api/desktop/run-channel', // desktop build only; the shell reads the run channel it names in each run it starts
  'GET /api/desktop/notifications', // desktop build only; the shell shows the notifications it streams
  'GET /api/desktop/live', // desktop build only; Piwi Picker reads the hub of the desktop app's runs
  'GET /api/desktop/runs/events', // desktop build only; the window's stream of the runs the shell starts
  'GET /api/desktop/tests', // desktop build only; the Runs window lists a linked folder's tests with its Playwright
  'GET /api/desktop/tests/projects', // desktop build only; the projects whose folder the Runs window can list
  'POST /api/desktop/tests/run', // desktop build only; the Runs window runs tests through the main window
  'GET /api/desktop/tests/watch', // desktop build only; the tests a project watches (Run on change)
  'PUT /api/desktop/tests/watch', // desktop build only; watches a linked folder for Run on change
  'GET /api/desktop/tests/team', // desktop build only; the team instance's tests that failed last or are flaky
  'POST /api/desktop/runs/commands', // desktop build only; the window's commands to those runs
  'POST /api/desktop/runs/picks', // desktop build only; the locators those runs' tests pick, for the window to copy
  'POST /api/desktop/runs/started', // desktop build only; the shell says what it started a run with
  'POST /api/desktop/runs/agent-started', // desktop build only; the window started a run an agent asked for
  'POST /api/desktop/runs/ended', // desktop build only; the window says a run's process ended
  'GET /api/desktop/test-runs/:id/environment', // desktop build only; the tray compares a run's label with the environment the shell started it for
  'GET /api/desktop/runs/inspect/calls', // desktop build only; the calls Inspect read of a lane's test trace
  'GET /api/desktop/runs/inspect/page', // desktop build only; a page of that trace rendered, for the window's Inspect
  'GET /api/desktop/runs/trace/model', // desktop build only; the trace view's model of a lane's running test
  'GET /api/desktop/runs/trace/action', // desktop build only; one action of that trace in detail
  'GET /api/desktop/runs/trace/network', // desktop build only; the requests of that trace
  'GET /api/desktop/run-target', // desktop build only; the app's connection to a team instance it takes run requests from
  'POST /api/desktop/run-target/connect', // desktop build only; starts the device flow on a team instance
  'POST /api/desktop/run-target/key', // desktop build only; the shell keeps the key the device flow gave in the keychain
  'PUT /api/desktop/run-target/key', // desktop build only; the shell hands the kept key back after each start
  'DELETE /api/desktop/run-target/key', // desktop build only; the shell disconnects from the team instance
  'PUT /api/desktop/run-target/links', // desktop build only; the folders the shell links for the instance's projects
  'PUT /api/desktop/run-target/local-runs', // desktop build only; the folders the shell's own local runs are going in
  'POST /api/desktop/run-target/requests/:id/answer', // desktop build only; the person's answer in the window
  'POST /api/desktop/run-target/requests/:id/plan', // desktop build only; the checks again once a folder is linked
  'POST /api/desktop/run-target/requests/:id/folder-search', // desktop build only; the shell reads what to look for a folder with
  'POST /api/desktop/run-target/requests/:id/launch', // desktop build only; the shell takes the request token and command
  'POST /api/desktop/run-target/requests/:id/started', // desktop build only; the shell started the requested run
  'POST /api/desktop/run-target/requests/:id/ended', // desktop build only; the requested run's Playwright exited
  'POST /api/desktop/run-target/session-code', // desktop build only; the shell's single-use code that signs the window in
  'POST /api/projects/:id/test-functions/extract', // AI code-to-pattern extraction — unlike diagnosis (a fixed, curated set of seeded clusters a scripted response can convincingly cover), this takes arbitrary pasted code with no server or real LLM to analyze it against in the demo; the "Paste from code (AI)" section's Extract button is hidden client-side in demo mode, leaving its prompt to copy, instead of faking an understanding of whatever the visitor pastes
  'POST /api/ai/step-resolution', // AI-step authoring — resolves an arbitrary page snapshot against a natural-language prompt; no server or real LLM in the demo, and the reporter only calls it in resolve/heal mode (never a normal run), so there is nothing to script
  // Former paths kept for scripts: the app calls the new ones, since ad blockers
  // refuse requests whose address contains "analytics".
  'GET /api/analytics/:widget',
  'GET /api/projects/:id/selections/analytics',
  // OpenMetrics for an operator's Prometheus or Grafana to pull: there is no
  // server in the browser demo for a scraper to reach.
  'GET /api/metrics',
  // The operator's usage, notice, invitation and limits, for whoever runs the instance with PIWI_OPERATOR_TOKEN: the
  // browser demo has no server to run, and no token.
  'GET /api/operator/usage',
  'GET /api/operator/notice',
  'PUT /api/operator/notice',
  'DELETE /api/operator/notice',
  'POST /api/operator/admin-invite',
  'GET /api/operator/limits',
  'PUT /api/operator/limits',
  // The run page's live view: a live run's test workers hold its streams and post its frames, and a page watches
  // them. The demo runs no test worker and no browser: its simulator plays the workers' call logs to the page over the
  // demo's event channel, which the page's own watch reads (`app/demo/live-watch.ts`), so only the page Inspect shows
  // at a call, a simulated CI worker's held failure, and Let it go have demo routes.
  'GET /api/test-runs/:id/live-view',
  'GET /api/test-runs/:id/live-view/watch',
  'POST /api/test-runs/:id/live-view/watch',
  'GET /api/test-runs/:id/live-view/workers',
  // Ask to watch: an ask reaches a run's reporter in the answers of its stream, and the demo signs nobody in and runs
  // no reporter, so its simulated runs are never a run nobody shares.
  'POST /api/test-runs/:id/live-view/ask',
  // Inbound Jira webhook: a public receiver an external Jira posts to. There is
  // no server in the browser demo, and it only ever refreshes a link.
  'POST /api/integrations/jira/webhook/:token',
  // Local Claude CLI status: the desktop app, or a server with PIWI_CLAUDE_CLI_PATH
  // set, drives a `claude` binary on the host. The demo has no host to probe.
  'GET /api/ai/claude-cli/status',
  // Connecting Piwi Picker: a device authorization that ends in an API key for
  // an account. The demo has no server for an extension to reach and no keys.
  'POST /api/extension/connect',
  'POST /api/extension/connect/token',
  'GET /api/extension/connect/request',
  'POST /api/extension/connect/decision',
  // Run on my machine: a run target reaches a real server with the key the
  // device flow gave it, never the demo, whose seeded app answers in the
  // requester's routes.
  'GET /api/run-targets/requests',
  'GET /api/run-targets/stream',
  'POST /api/run-targets/requests/:id/claim',
  'POST /api/run-targets/requests/:id/answer',
  'POST /api/run-targets/requests/:id/state',
  'GET /api/run-targets/requests/:id/run-variables',
  'GET /api/run-targets/requests/:id/folder-hints',
  'GET /api/run-targets/projects/:id/environments',
  'GET /api/run-targets/projects/:id/run-variables',
  'GET /api/run-targets/projects',
  'GET /api/run-targets/projects/:id/test-comparison',
  'GET /api/run-targets/projects/:id/test-history',
  'PUT /api/run-targets/self',
  // An MCP client's OAuth sign-in: the consent page answers a request the
  // authorize endpoint stored, and the client redeems a code for tokens. The
  // demo has no server for an MCP client to reach.
  'GET /api/oauth/authorizations/:id',
  'POST /api/oauth/authorizations/:id/decision',
  // DOM-snapshot picker frame: serves a sandboxed HTML document over its own
  // CSP, not JSON — the browser demo renders snapshots through its own handler.
  'GET /api/test-run-cases/:id/dom-snapshot-frame',
  // Bug reports arrive from Piwi Picker as a multipart upload with PNG
  // screenshots and JPEG step screenshots kept in server storage; the demo has neither.
  'POST /api/projects/:id/bug-reports',
  'GET /api/bug-reports/:id/screenshots/:index',
  'GET /api/bug-reports/:id/step-shots/:step',
]);

// ── Derive all server routes from the file system ────────────────────────

function walk(dir) {
  const entries = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      entries.push(...walk(full));
    } else {
      entries.push(full);
    }
  }
  return entries;
}

const serverApiDir = join(root, 'server', 'api');
const serverFiles = walk(serverApiDir);

const METHOD_RE = /\.(get|post|put|patch|delete)\.ts$/i;
const PARAM_RE = /\[([^\]]+)\]/g;

function fileToRoute(absPath) {
  const rel = absPath.slice(serverApiDir.length + 1).replace(/\\/g, '/');
  const methodMatch = rel.match(METHOD_RE);
  if (!methodMatch) return null;
  const method = methodMatch[1].toUpperCase();

  // Strip method suffix and .ts, then remove trailing /index
  let pathPart = rel.replace(METHOD_RE, '').replace(/\/index$/, '');

  // Convert [param] → :param
  pathPart = pathPart.replace(PARAM_RE, ':$1');

  // Convert [...rest] → :rest (catch-all)
  pathPart = pathPart.replace(/:\.\.\./g, ':');

  return `${method} /api/${pathPart}`;
}

const serverRoutes = serverFiles.map(fileToRoute).filter(Boolean).sort();

/** The permissions in a meta or route-entry literal: `'triage:write'` or `['a', 'b']`. */
function permissionsIn(literal) {
  return [...literal.matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
}

// The permission each server route declares, by route key ([] for none).
const serverPermissions = new Map();
for (const file of serverFiles) {
  const route = fileToRoute(file);
  if (!route) continue;
  const meta = /['"]x-required-permission['"]\s*:\s*(\[[^\]]*\]|'[^']*')/.exec(readFileSync(file, 'utf-8'));
  serverPermissions.set(route, meta ? permissionsIn(meta[1]) : []);
}

// ── Extract demo router patterns ──────────────────────────────────────────

const routerSrc = readFileSync(join(root, 'app', 'demo', 'api', 'router.ts'), 'utf-8');

// Pull every pattern literal from the routes array.
// e.g. /^\/api\/failure-clusters\/(\d+)$/ → extract the string between /…/
const PATTERN_RE = /pattern:\s*\/([^/].*?)\/(?:,|\s)/g;
const demoPatterns = [];
let m;
while ((m = PATTERN_RE.exec(routerSrc)) !== null) {
  demoPatterns.push(new RegExp(m[1]));
}

// Also extract methods to pair with patterns.
// We build [{ method, pattern }] by scanning the routes array lines.
// Extract method+pattern pairs.  Use the `s` flag so that `.*?` spans
// newlines — many route entries in the demo router write `method` and
// `pattern` on separate lines.
const ROUTE_BLOCK_RE = /\{\s*method:\s*'(GET|POST|PUT|PATCH|DELETE)'.*?pattern:\s*(\/[^,]+\/)/gs;
const PERMISSION_RE = /^,\s*permission:\s*(\[[^\]]*\]|'[^']*')/;
const demoRoutes = [];
while ((m = ROUTE_BLOCK_RE.exec(routerSrc)) !== null) {
  const permission = PERMISSION_RE.exec(routerSrc.slice(m.index + m[0].length));
  demoRoutes.push({
    method: m[1],
    pattern: new RegExp(m[2].slice(1, -1)),
    permissions: permission ? permissionsIn(permission[1]) : [],
  });
}

// ── Match each server route against the demo router ───────────────────────

// Build a test URL for each server route by substituting :param with 123.
function routeToTestPath(route) {
  return route.replace(/:[\w.]+/g, '123');
}

const missing = [];
const excluded = [];
const permissionMismatches = [];
// Every acting user passes these, so a demo route may leave them out.
const PASSED_BY_EVERYONE = new Set(['project:read', 'signed-in']);

for (const route of serverRoutes) {
  const [method, path] = route.split(' ');
  const testPath = routeToTestPath(path);
  const key = `${method} ${path}`;

  if (INTENTIONALLY_EXCLUDED.has(key)) {
    excluded.push(key);
    continue;
  }

  const matched = demoRoutes.find((r) => r.method === method && r.pattern.test(testPath));

  if (!matched) {
    missing.push(key);
    continue;
  }

  const expected = (serverPermissions.get(route) ?? []).filter((p) => !PASSED_BY_EVERYONE.has(p));
  const declared = matched.permissions.filter((p) => !PASSED_BY_EVERYONE.has(p));
  if (expected.join(',') !== declared.join(',')) {
    permissionMismatches.push(
      `${key}: the server declares ${expected.length ? expected.join(', ') : 'no permission to check'}, the demo route ${declared.length ? declared.join(', ') : 'none'}`,
    );
  }
}

// ── Report ────────────────────────────────────────────────────────────────

console.log(`Server routes:  ${serverRoutes.length}`);
console.log(`Demo patterns:  ${demoRoutes.length}`);
console.log(`Excluded:       ${excluded.length}`);

if (permissionMismatches.length > 0) {
  console.log(`\n✗ ${permissionMismatches.length} demo route(s) do not declare their server route's permission:\n`);
  for (const r of permissionMismatches) {
    console.log(`  ${r}`);
  }
  console.log(`
Copy the server route's \`x-required-permission\` into the demo route entry's
\`permission\` field in app/demo/api/router.ts, and check it on the project the
handler acts on (assertDemoScope / assertDemoEntityScope / demoCan).\n`);
}

if (missing.length === 0) {
  if (permissionMismatches.length > 0) process.exit(1);
  console.log('\n✓ All server routes are covered by the demo router.\n');
  process.exit(0);
} else {
  console.log(`\n✗ ${missing.length} server route(s) are missing from the demo router:\n`);
  for (const r of missing) {
    console.log(`  ${r}`);
  }
  console.log(`
Add these routes to app/demo/api/router.ts (and implement the handlers in
the appropriate app/demo/api/*.ts file), or add them to the
INTENTIONALLY_EXCLUDED set at the top of this script if they don't apply
in demo mode.\n`);
  process.exit(1);
}
