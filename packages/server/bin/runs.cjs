// `piwi runs`: the Runs window on a folder's Playwright suite, with nothing of Piwi installed in the project.
//
// The reporter's `piwi runs` loads this module at run time (`RUNS_API`, `runs`), and `piwi-server runs` calls it
// after npx fetched this package. It starts this package's server on a free loopback port as the desktop app's
// server is started (a fresh access token, a temporary data folder), opens its Runs window in an app window of the
// project's own Playwright Chromium, the token in its cookie, and runs `playwright test` once on a copy of the
// folder's config that loads the reporter by path, its workers attached to the server's run channel. The window
// stays open after the run until it is closed; the copy, the server and its data go as the command ends. While the
// desktop app runs, the run goes to the app's own run channel instead, under a ref that asks the app to open its Runs
// window (`desktopHub`), and the command starts neither a server nor a window.
'use strict'

const { spawn } = require('node:child_process')
const { createHmac, randomBytes } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const { createRequire } = require('node:module')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')

/** The version of this module's API, which the reporter's `piwi runs` checks before calling `runs`. */
const RUNS_API = 2

/** The config names Playwright looks for, in its order. */
const CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mts',
  'playwright.config.mjs',
  'playwright.config.cts',
  'playwright.config.cjs',
]

const REPORTER_PACKAGE = '@piwitests/reporter'
const SERVER_START_MS = 60_000
/** The signals that end the command: the window and the server go after the run. */
const SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
/** The signals the command passes on to the run: a terminal's Ctrl+C reaches the run itself, as its group's. */
const PASSED_ON = new Set(['SIGTERM', 'SIGHUP'])
/**
 * How the ref of a run handed to the desktop app begins: `RUNS_WINDOW_REF_PREFIX` of `@piwitests/core/run-channel`,
 * which the app reads to open its Runs window as the run begins.
 */
const RUNS_WINDOW_REF_PREFIX = 'terminal-runs-'
/** How the ref of a run nobody attends ends: `UNATTENDED_REF_SUFFIX` of `@piwitests/core/run-channel`. */
const UNATTENDED_REF_SUFFIX = '-unattended'
/** The longest a clock may have moved between the desktop app writing its file and this command reading it. */
const CLOCK_SLACK_MS = 60_000
/** A token of the desktop app's run channel or of its pairing, as the reporter reads one. */
const CHANNEL_TOKEN = /^[A-Za-z0-9_-]{16,}$/
/** Where a pairing may point: this machine's loopback interface. */
const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//

function log(message) {
  console.log(`[piwi runs] ${message}`)
}

/**
 * The arguments of `piwi runs`: the config (`-c`, `--config`), the reporter's entry file (`--reporter-entry`, from
 * `piwi-server runs`), `--no-desktop` (a window of its own even while the desktop app runs), and the rest, passed to
 * `playwright test` as given.
 */
function parseRunsArgs(args) {
  let config = null
  let reporterEntry = null
  let noDesktop = false
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      rest.push(...args.slice(i + 1))
      break
    }
    if (arg === '-c' || arg === '--config' || arg === '--reporter-entry') {
      const value = args[++i]
      if (value === undefined) throw new Error(`${arg} needs a value`)
      if (arg === '--reporter-entry') reporterEntry = value
      else config = value
    } else if (arg.startsWith('--config=')) config = arg.slice('--config='.length)
    else if (arg.startsWith('--reporter-entry=')) reporterEntry = arg.slice('--reporter-entry='.length)
    else if (arg === '--no-desktop') noDesktop = true
    else rest.push(arg)
  }
  return { config, reporterEntry, noDesktop, rest }
}

/** Whether an environment variable reads as one of `values`, case and spaces ignored. */
function envIs(value, values) {
  return typeof value === 'string' && values.includes(value.trim().toLowerCase())
}

/**
 * Why the run goes to no desktop app, in a few words, by the reporter's rules for a run started in a terminal
 * (`terminalRunSkip`): `PIWI_EDITOR=off`, CI, Playwright's Inspector, its debugger or UI mode; null when it may.
 */
function desktopSkip(env, rest) {
  if (envIs(env.PIWI_EDITOR, ['off', 'false', '0', 'no'])) return `PIWI_EDITOR=${env.PIWI_EDITOR.trim()}`
  if (env.CI && !envIs(env.CI, ['false', '0'])) return 'running under CI'
  if (env.PWDEBUG && !envIs(env.PWDEBUG, ['0', 'false', 'console'])) return "Playwright's Inspector runs it"
  const flag = (name) => rest.some((arg) => arg === name || arg.startsWith(`${name}=`))
  if (['--debug', '--ui', '--ui-host', '--ui-port'].some(flag)) return "Playwright's debugger or UI mode runs it"
  return null
}

/**
 * The ref of the run handed to the desktop app: `RUNS_WINDOW_REF_PREFIX`, the command's process and the time, then
 * `UNATTENDED_REF_SUFFIX` for a run nobody attends, whose failures and pauses wait for nobody (the reporter's
 * `terminalRunAttended`: output to a terminal, or `PIWI_EDITOR=on`).
 */
function runsWindowRef(pid, now, attended) {
  return `${RUNS_WINDOW_REF_PREFIX}${pid}-${now}${attended ? '' : UNATTENDED_REF_SUFFIX}`
}

/** Whether a person attends the run: its output goes to a terminal, or `PIWI_EDITOR=on` says so. */
function attendedRun(env) {
  return !!(process.stdout.isTTY || process.stderr.isTTY) || envIs(env.PIWI_EDITOR, ['on', 'true', '1', 'yes'])
}

/** Whether a process of this user runs with this id. */
function ownProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Whether `dir` is a folder, not a link, that this user owns and no other user can enter, where the platform tells. */
function privateFolder(dir) {
  try {
    const stat = fs.lstatSync(dir)
    if (!stat.isDirectory()) return false
    if (typeof process.getuid !== 'function') return true
    return stat.uid === process.getuid() && (stat.mode & 0o077) === 0
  } catch {
    return false
  }
}

/** Whether `file` is a socket this user owns, where the platform tells. */
function ownSocket(file) {
  try {
    const stat = fs.lstatSync(file)
    return stat.isSocket() && (typeof process.getuid !== 'function' || stat.uid === process.getuid())
  } catch {
    return false
  }
}

/**
 * The desktop app's run channel (`runChannel`, `<path>#<token>`) and where it takes a run's picks (`send`, a pairing
 * `<url>#<token>`, null for none), read from its discovery file (`PIWI_DESKTOP_CONFIG`, else `~/.piwi/desktop.json`)
 * as the reporter reads them: an app of this user that still runs, names its server, named its hub since this machine
 * started, and, but on Windows, listens on a socket of this user's in a folder no other user can enter; and an app that
 * opens its Runs window for the run (`runsWindow`). The reporter's other checks of a run started in a terminal, a
 * folder the app links and no editor whose workspace holds the run, do not apply: the command asked for the window.
 * Null for none. Never throws.
 */
function desktopHub(env = process.env, now = Date.now()) {
  try {
    const file = env.PIWI_DESKTOP_CONFIG || path.join(os.homedir(), '.piwi', 'desktop.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!Number.isInteger(parsed?.pid) || parsed.pid <= 0 || !ownProcessAlive(parsed.pid)) return null
    if (typeof parsed.url !== 'string' || !parsed.url || typeof parsed.token !== 'string' || !parsed.token) return null
    if (parsed.runsWindow !== true) return null
    if (typeof parsed.hubSince !== 'number' || parsed.hubSince < now - os.uptime() * 1000 - CLOCK_SLACK_MS) return null
    const channel = parsed.runChannel
    if (typeof channel?.path !== 'string' || !channel.path || channel.path.includes('\0')) return null
    if (typeof channel.token !== 'string' || !CHANNEL_TOKEN.test(channel.token)) return null
    if (process.platform !== 'win32' && !(privateFolder(path.dirname(channel.path)) && ownSocket(channel.path))) {
      return null
    }
    const send = parsed.send
    const pairing =
      typeof send?.url === 'string' &&
      LOOPBACK_URL.test(send.url) &&
      typeof send.token === 'string' &&
      CHANNEL_TOKEN.test(send.token)
        ? `${send.url}#${send.token}`
        : null
    return { runChannel: `${channel.path}#${channel.token}`, send: pairing }
  } catch {
    return null
  }
}

/**
 * The Playwright config `piwi runs` wraps: the file named, the first of Playwright's names in the folder named, else
 * in `cwd`.
 */
function findConfig(cwd, named) {
  const folder = named ? path.resolve(cwd, named) : cwd
  if (named) {
    if (!fs.existsSync(folder)) throw new Error(`no Playwright config at ${folder}`)
    if (!fs.statSync(folder).isDirectory()) return folder
  }
  for (const name of CONFIG_NAMES) {
    const file = path.join(folder, name)
    if (fs.existsSync(file)) return file
  }
  throw new Error(`no Playwright config in ${folder}: run the command in the folder of playwright.config.ts, or name it with --config`)
}

/**
 * How Playwright loads `config`: `commonjs` as written (`.cjs`, `.cts`), `module` as an ES module (`.mjs`, `.mts`, or
 * a `.js` or `.ts` file in a package whose `type` is `module`), else `compiled`: compiled to CommonJS.
 */
function moduleKind(config) {
  const ext = path.extname(config)
  if (ext === '.cjs' || ext === '.cts') return 'commonjs'
  if (ext === '.mjs' || ext === '.mts') return 'module'
  for (let dir = path.dirname(config); ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, 'package.json')
    if (fs.existsSync(manifest)) {
      try {
        return JSON.parse(fs.readFileSync(manifest, 'utf8')).type === 'module' ? 'module' : 'compiled'
      } catch {
        return 'compiled'
      }
    }
    if (path.dirname(dir) === dir) return 'compiled'
  }
}

/**
 * The copy of `config` the run loads, beside it so that the paths the config gives stay its own. It wraps the config
 * with the reporter's `wrapConfig` and names the reporter by its entry file, so the project needs neither installed;
 * the reporter's own imports of Playwright load the project's, which runs the tests; and `test` of
 * `@playwright/test` gets the capture fixtures (`extendPiwiFixtures`), which connect each worker to the window.
 */
function configCopy(config, reporterEntry) {
  const dir = path.dirname(config)
  const ext = path.extname(config)
  const file = path.join(dir, `.piwi-runs-${process.pid}${ext}`)
  const reporterRoot = path.dirname(path.dirname(reporterEntry)) + path.sep
  const patch = [
    `const reporterEntry = ${JSON.stringify(reporterEntry)};`,
    `const reporterRoot = ${JSON.stringify(reporterRoot)};`,
    `const projectRequire = createRequire(${JSON.stringify(file)});`,
    `const PLAYWRIGHT = /^(@playwright\\/test|playwright|playwright-core)(\\/|$)/;`,
    `const resolveFilename = Module._resolveFilename;`,
    `Module._resolveFilename = function (request, parent, ...rest) {`,
    `  if (PLAYWRIGHT.test(request) && parent && typeof parent.filename === 'string' && parent.filename.startsWith(reporterRoot)) {`,
    `    try {`,
    `      return projectRequire.resolve(request);`,
    `    } catch {}`,
    `  }`,
    `  return resolveFilename.call(this, request, parent, ...rest);`,
    `};`,
    `const piwi = createRequire(reporterEntry)(reporterEntry);`,
    `const playwrightTest = projectRequire('@playwright/test');`,
    `playwrightTest.test = piwi.extendPiwiFixtures(playwrightTest.test);`,
  ]
  const wrap = [
    `const wrapped = piwi.wrapConfig(config && config.default ? config.default : config);`,
    `const reporter = Array.isArray(wrapped.reporter)`,
    `  ? wrapped.reporter.map((entry) => (entry[0] === ${JSON.stringify(REPORTER_PACKAGE)} ? [reporterEntry, ...entry.slice(1)] : entry))`,
    `  : wrapped.reporter;`,
  ]
  const head = '// Written by `piwi runs` for the length of the command, and removed as it ends.'
  const original = JSON.stringify(`./${path.basename(config)}`)
  let text
  if (moduleKind(config) === 'commonjs') {
    text = [
      head,
      `const Module = require('node:module');`,
      `const { createRequire } = Module;`,
      ...patch,
      `const config = require(${original});`,
      ...wrap,
      `module.exports = { ...wrapped, reporter };`,
    ]
  } else if (moduleKind(config) === 'module') {
    // Node reads `test` of '@playwright/test' for an ES module once, as the first import of it runs: the config is
    // imported only once `test` holds the fixtures.
    text = [
      head,
      `import Module, { createRequire } from 'node:module';`,
      ...patch,
      `const imported = await import(${original});`,
      `const config = imported.default;`,
      ...wrap,
      `export default { ...wrapped, reporter };`,
    ]
  } else {
    // Playwright compiles this file and the config to CommonJS, so `test` is read on each use.
    text = [
      head,
      `import Module, { createRequire } from 'node:module';`,
      `import config from ${original};`,
      ...patch,
      ...wrap,
      `export default { ...wrapped, reporter };`,
    ]
  }
  return { file, text: `${text.join('\n')}\n` }
}

/** The project's Playwright: its CLI to run the suite with, and its Chromium for the window. */
function projectPlaywright(configDir) {
  const requireHere = createRequire(path.join(configDir, 'package.json'))
  let cli
  try {
    cli = requireHere.resolve('@playwright/test/cli')
  } catch {
    throw new Error(`@playwright/test is not installed in ${configDir}: npm install --save-dev @playwright/test`)
  }
  return { cli, load: () => requireHere('@playwright/test') }
}

/** The reporter's entry file: the one the reporter's command passed, else the project's own. */
function reporterEntryFor(configDir, named) {
  if (named) {
    if (!fs.existsSync(named)) throw new Error(`no reporter entry file at ${named}`)
    return path.resolve(named)
  }
  try {
    return createRequire(path.join(configDir, 'package.json')).resolve(REPORTER_PACKAGE)
  } catch {
    throw new Error(`${REPORTER_PACKAGE} is not installed here: run npx ${REPORTER_PACKAGE} runs`)
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/**
 * The environment of the window's server: the command's, without a setting of Piwi's, Nuxt's or Nitro's, its
 * database, storage and secret key in `dataDir`, as the desktop app starts its own.
 */
function serverEnv(dataDir, port, token, env = process.env) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (!/^(PIWI|NUXT|NITRO)_/.test(name)) out[name] = value
  }
  return {
    ...out,
    HOST: '127.0.0.1',
    PORT: String(port),
    PIWI_DATABASE_PATH: path.join(dataDir, 'piwi.db'),
    PIWI_STORAGE_PATH: path.join(dataDir, 'storage'),
    PIWI_SECRET_KEY: randomBytes(32).toString('hex'),
    PIWI_DESKTOP_TOKEN: token,
    NUXT_PUBLIC_DESKTOP: 'true',
  }
}

/** Whether a child process still runs: neither exited nor ended by a signal. */
const running = (child) => child.exitCode === null && child.signalCode === null

/**
 * This package's server, as the desktop app starts its own: loopback, a fresh token, data in `dataDir`. Off Windows it
 * leads a process group of its own, so the terminal's Ctrl+C reaches the run alone and the command ends the server
 * after it.
 */
function startServer(dataDir, port, token) {
  const child = spawn(process.execPath, [path.join(__dirname, 'piwi-server.mjs')], {
    cwd: dataDir,
    env: serverEnv(dataDir, port, token),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  })
  let output = ''
  const keep = (chunk) => {
    output = (output + chunk.toString()).slice(-4000)
  }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)
  return { child, output: () => output }
}

/** The headers of the challenge a server that holds the token answers with its proof (`@piwitests/core/desktop-proof`). */
const CHALLENGE_HEADER = 'x-piwi-desktop-challenge'
const PROOF_HEADER = 'x-piwi-desktop-proof'

/** The proof that a server answering on `port` holds `token`, for one challenge. */
function tokenProof(token, port, challenge) {
  return createHmac('sha256', token).update(`piwi-desktop-proof:${port}:${challenge}`).digest('hex')
}

/**
 * A GET to this machine's server with `node:http`, which sends no `Sec-Fetch-*` header: the server refuses the run
 * channel to a request a browser sends, and `fetch` sends them.
 */
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => (body += chunk))
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }))
    })
    request.on('error', reject)
    request.setTimeout(10_000, () => request.destroy(new Error('no answer')))
  })
}

/**
 * Resolves once the server started here answers at `origin`, having proved it holds `token`: the token goes to that
 * address only after. Throws when another program answers there, or none does in time.
 */
async function waitForServer(origin, server, token) {
  const deadline = Date.now() + SERVER_START_MS
  while (Date.now() < deadline) {
    if (!running(server.child)) break
    const challenge = randomBytes(32).toString('hex')
    const health = await get(`${origin}/api/health`, { [CHALLENGE_HEADER]: challenge }).catch(() => null)
    if (health?.status === 200) {
      if (health.headers[PROOF_HEADER] === tokenProof(token, Number(new URL(origin).port), challenge)) return
      throw new Error(`another program answers at ${origin}: run the command again`)
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`the server did not start:\n${server.output()}`)
}

async function runChannelOf(origin, token) {
  const response = await get(`${origin}/api/desktop/run-channel`, { 'X-API-Key': token })
  let body = null
  try {
    body = response.status === 200 ? JSON.parse(response.body) : null
  } catch {
    body = null
  }
  if (!body || typeof body.runChannel !== 'string' || !body.runChannel) {
    throw new Error(`the server named no run channel (${response.status})`)
  }
  return body.runChannel
}

/** The Runs window: an app window of the project's Chromium, the token in its cookie. */
async function openWindow(playwright, profileDir, origin, token) {
  let context
  try {
    context = await playwright.chromium.launchPersistentContext(profileDir, {
      headless: false,
      viewport: null,
      // The command ends the window itself, after the run, on its own signals.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      args: ['--app=data:text/html,', '--window-size=1280,860'],
    })
  } catch (error) {
    throw new Error(
      `the window's Chromium did not start (${error.message.split('\n')[0]}): install it with npx playwright install chromium`,
    )
  }
  try {
    await context.addCookies([
      { name: 'piwi_token', value: token, url: origin, httpOnly: true, sameSite: 'Strict' },
    ])
    const page = context.pages()[0] ?? (await context.newPage())
    await page.goto(`${origin}/desktop/runs`)
  } catch (error) {
    await context.close().catch(() => {})
    throw error
  }
  return context
}

/** Resolves once the window has no page left (on macOS, Chromium outlives its last window) or its browser closed. */
function windowClosed(context) {
  return new Promise((resolve) => {
    const check = () => {
      if (context.pages().length === 0) resolve()
    }
    context.on('close', resolve)
    context.on('page', (page) => page.on('close', check))
    for (const page of context.pages()) page.on('close', check)
    check()
  })
}

/** Runs `playwright test`; `onChild` hears the process, to pass a signal on. Resolves to its exit code. */
function runSuite(cli, copy, rest, cwd, env, onChild) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, 'test', '--config', copy, ...rest], { cwd, env, stdio: 'inherit' })
    onChild(child)
    child.on('error', (error) => {
      console.error(`[piwi runs] playwright test did not start: ${error.message}`)
      resolve(1)
    })
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 130 : 0)))
  })
}

/**
 * The run on the desktop app's run channel, under a ref that asks the app to open its Runs window: its results go
 * where the reporter sends them, the desktop app's server unless the environment names another. Resolves to the run's
 * exit code.
 */
async function runInDesktop(playwright, copy, rest, cwd, desktop) {
  let suite = null
  const onSignal = (signal) => {
    if (suite && running(suite) && PASSED_ON.has(signal)) suite.kill(signal)
  }
  const removeCopy = () => fs.rmSync(copy.file, { force: true })
  for (const signal of SIGNALS) process.on(signal, onSignal)
  process.on('exit', removeCopy)
  try {
    fs.writeFileSync(copy.file, copy.text)
    log("the run shows in the desktop app's Runs window (--no-desktop for a window of its own)")
    const env = {
      ...process.env,
      PIWI_RUN_CHANNEL: desktop.runChannel,
      PIWI_RUN_REF: runsWindowRef(process.pid, Date.now(), attendedRun(process.env)),
    }
    if (desktop.send && !env.PIWI_EDITOR_SEND) env.PIWI_EDITOR_SEND = desktop.send
    return await runSuite(playwright.cli, copy.file, rest, cwd, env, (child) => (suite = child))
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal)
    process.off('exit', removeCopy)
    removeCopy()
  }
}

/**
 * Run `piwi runs` in `cwd` with `args` (the command's own and `playwright test`'s), loading the reporter from
 * `reporter`, its entry file, when given; resolves to the run's exit code.
 */
async function runs({ cwd = process.cwd(), args = [], reporter = null } = {}) {
  const parsed = parseRunsArgs(args)
  const config = findConfig(cwd, parsed.config)
  const configDir = path.dirname(config)
  const reporterEntry = reporterEntryFor(configDir, parsed.reporterEntry ?? reporter)
  const playwright = projectPlaywright(configDir)
  const skip = parsed.noDesktop ? null : desktopSkip(process.env, parsed.rest)
  const desktop = parsed.noDesktop || skip ? null : desktopHub()
  if (skip && desktopHub()) log(`the run opens a window of its own, not the desktop app's: ${skip}`)
  if (desktop) return runInDesktop(playwright, configCopy(config, reporterEntry), parsed.rest, cwd, desktop)

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-runs-'))
  const token = `pd_${randomBytes(24).toString('hex')}`
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const copy = configCopy(config, reporterEntry)
  let server = null
  let context = null
  let interrupted = false
  let suite = null
  let wake = () => {}
  const onSignal = (signal) => {
    interrupted = true
    if (suite && running(suite) && PASSED_ON.has(signal)) suite.kill(signal)
    wake()
  }
  const removeCopy = () => fs.rmSync(copy.file, { force: true })
  for (const signal of SIGNALS) process.on(signal, onSignal)
  process.on('exit', removeCopy)

  try {
    log('starting the server')
    server = startServer(dataDir, port, token)
    await waitForServer(origin, server, token)
    const runChannel = await runChannelOf(origin, token)
    if (interrupted) return 130
    context = await openWindow(playwright.load(), path.join(dataDir, 'window'), origin, token)
    if (interrupted) return 130

    fs.writeFileSync(copy.file, copy.text)
    const env = {
      ...process.env,
      PIWI_RUN_CHANNEL: runChannel,
      PIWI_RUN_REF: `terminal-${process.pid}-${Date.now()}`,
    }
    // The run's results go to the window's server, unless the environment names a server of its own.
    if (!env.PIWI_DASHBOARD_URL) {
      env.PIWI_DASHBOARD_URL = origin
      env.PIWI_API_KEY = token
    }
    const code = await runSuite(playwright.cli, copy.file, parsed.rest, cwd, env, (child) => (suite = child))
    removeCopy()

    if (!interrupted && context.pages().length > 0) {
      log('the run ended: close the Runs window, or press Ctrl+C, to finish')
      await Promise.race([windowClosed(context), new Promise((resolve) => (wake = resolve))])
    }
    return code
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal)
    process.off('exit', removeCopy)
    removeCopy()
    await context?.close().catch(() => {})
    if (server && running(server.child)) {
      const exited = new Promise((resolve) => server.child.once('exit', resolve))
      server.child.kill()
      await exited
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 })
    } catch (error) {
      log(`could not remove ${dataDir}: ${error.message}`)
    }
  }
}

module.exports = {
  RUNS_API,
  RUNS_WINDOW_REF_PREFIX,
  runs,
  runsWindowRef,
  parseRunsArgs,
  configCopy,
  desktopHub,
  desktopSkip,
  findConfig,
  moduleKind,
  serverEnv,
  tokenProof,
  waitForServer,
}
