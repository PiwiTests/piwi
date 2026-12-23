#!/usr/bin/env node
// Launcher for the Piwi server. Resolves the bundled Nitro node-server
// output relative to this package (so hoisted native deps resolve) and imports it.
// The working directory is left untouched: without `--data-dir`, the server creates its `.data/` (SQLite
// database + file storage) relative to wherever you run this command. A command line or a port it cannot
// take ends it with 2 before anything is created; a server that cannot start, with 1.
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
// Mirrors the PIWI_* variables the prebuilt server reads through its baked runtime
// config onto the NUXT_* overrides it honors at run time.
import './server-env.mjs'

const here = dirname(fileURLToPath(import.meta.url))

const USAGE = `
piwi-server — the Piwi server: the dashboard, its database and its files on this machine

Usage:
  npx @piwitests/server [options]

Options:
  --port <port>     The port to listen on (default: PORT, else 3000)
  --host <address>  The address to listen on (default: HOST, else 127.0.0.1, this machine alone)
  --data-dir <dir>  The folder of the SQLite database (piwi.db) and the files (storage/),
                    created when missing (default: .data in the working directory)
  -v, --version     Print the version
  -h, --help        Show this help

An option wins over its environment variable. Every other setting is an environment
variable: https://piwitests.dev/reference/configuration

  piwi-server runs  The Runs window on this folder's Playwright suite, which
                    npx @piwitests/reporter runs starts (--help there lists its options)
`.trim()

function fail(message, code) {
  console.error(`[piwi-server] ${message}`)
  process.exit(code)
}

// `piwi-server runs [args]`: the Runs window on this folder's Playwright suite (`runs.cjs`), as the reporter's
// `piwi runs` asks for it after npx fetched this package.
if (process.argv[2] === 'runs') {
  const args = process.argv.slice(3)
  if (args.includes('-h') || args.includes('--help')) {
    console.log(USAGE)
    process.exit(0)
  }
  const { runs } = await import(pathToFileURL(resolve(here, 'runs.cjs')).href)
  try {
    process.exit(await runs({ cwd: process.cwd(), args }))
  } catch (error) {
    console.error(`[piwi runs] ${error.message}`)
    process.exit(2)
  }
}

function readOptions() {
  try {
    return parseArgs({
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        'data-dir': { type: 'string' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values
  } catch (error) {
    return fail(`${error.message}\n\n${USAGE}`, 2)
  }
}

const options = readOptions()
if (options.help) {
  console.log(USAGE)
  process.exit(0)
}
if (options.version) {
  console.log(JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8')).version)
  process.exit(0)
}
for (const name of ['port', 'host', 'data-dir']) {
  if (options[name] === '') fail(`--${name} needs a value`, 2)
}

// Nitro reads NITRO_PORT and NITRO_HOST before PORT and HOST.
if (options.port) process.env.NITRO_PORT = options.port
if (options.host) process.env.NITRO_HOST = options.host
const portName = options.port ? '--port' : process.env.NITRO_PORT ? 'NITRO_PORT' : 'PORT'
const port = process.env.NITRO_PORT || process.env.PORT || '3000'
if (!/^\d+$/.test(port) || Number(port) > 65535) {
  fail(`${portName} is "${port}", not a port: name one from 0 (any free port) to 65535`, 2)
}
// Loopback unless HOST or NITRO_HOST names another address: with authentication off,
// the default, anyone who reaches the port is an administrator.
if (!process.env.HOST && !process.env.NITRO_HOST) process.env.HOST = '127.0.0.1'
const host = process.env.NITRO_HOST || process.env.HOST

const entry = resolve(here, '../.output/server/index.mjs')

if (!existsSync(entry)) {
  fail(
    'Bundled server output not found at .output/server/index.mjs.\n' +
      'This package must be installed from npm (the prebuilt output ships inside it).',
    1,
  )
}

/** Why nothing can listen on this port of this host, as the server would find once started; null when it can. */
function listenProblem() {
  return new Promise((done) => {
    const probe = createServer()
    probe.once('error', done)
    probe.listen({ port: Number(port), host }, () => probe.close(() => done(null)))
  })
}

// Nitro listens on the socket NITRO_UNIX_SOCKET names in place of a port.
const problem = process.env.NITRO_UNIX_SOCKET ? null : await listenProblem()
if (problem?.code === 'EADDRINUSE') {
  fail(`another program listens on port ${port} of ${host}: end it, or name another port with --port`, 1)
} else if (problem) {
  fail(`cannot listen on port ${port} of ${host}: ${problem.message}`, 1)
}

// The database, the storage and the logs hold what the suite saw and the instance's secrets: what this process
// creates is its own user's alone.
process.umask(process.umask() | 0o077)

if (options['data-dir']) {
  const dataDir = resolve(options['data-dir'])
  try {
    mkdirSync(dataDir, { recursive: true })
  } catch (error) {
    fail(`cannot create the data folder: ${error.message}`, 1)
  }
  process.env.PIWI_DATABASE_PATH = join(dataDir, 'piwi.db')
  process.env.PIWI_STORAGE_PATH = join(dataDir, 'storage')
}

const shownHost = host === '127.0.0.1' ? 'localhost' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
console.log(port === '0' ? `Starting Piwi on a free port of ${shownHost}` : `Starting Piwi on http://${shownHost}:${port}`)
const bare = host.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '')
const loopback =
  bare === 'localhost' ||
  /^(::ffff:)?127(\.\d{1,3}){3}$/.test(bare) ||
  /^(0{0,4}:){2,7}0{0,3}1$/.test(bare)
const signInOn = process.env.PIWI_AUTH_ENABLED === 'true' || process.env.NUXT_AUTH_ENABLED === 'true'
if (!loopback && !signInOn) {
  console.warn(
    `[piwi-server] WARNING: listening on ${host} with sign-in off. Anyone who reaches port ${port} is an ` +
      'administrator of this Piwi: they can read every run and change every setting. Set PIWI_AUTH_ENABLED=true ' +
      '(with PIWI_AUTH_SECRET), or leave HOST unset to listen on this machine only.',
  )
}
// Where the server keeps its data, by the variables it reads (`getDataLocation` of the application).
const { PIWI_DATABASE_URL, PIWI_DATABASE_PATH, PIWI_STORAGE_TYPE, PIWI_STORAGE_PATH, PIWI_S3_BUCKET } = process.env
console.log(`Database: ${PIWI_DATABASE_URL ? 'PostgreSQL (PIWI_DATABASE_URL)' : resolve(PIWI_DATABASE_PATH || '.data/piwi.db')}`)
console.log(
  `Files: ${PIWI_STORAGE_TYPE === 's3' ? `S3 bucket ${PIWI_S3_BUCKET || '(PIWI_S3_BUCKET is not set)'}` : resolve(PIWI_STORAGE_PATH || '.data/storage')}`,
)

// import() takes a URL, not a path: a Windows path (C:\...) reads as a `c:` scheme.
await import(pathToFileURL(entry).href)
