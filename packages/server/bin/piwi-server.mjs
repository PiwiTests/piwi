#!/usr/bin/env node
// Launcher for the Piwi server. Resolves the bundled Nitro node-server
// output relative to this package (so hoisted native deps resolve) and imports it.
// The working directory is left untouched — the server creates its `.data/` (SQLite
// database + file storage) relative to wherever you run this command.
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
// Mirrors the PIWI_* variables the prebuilt server reads through its baked runtime
// config onto the NUXT_* overrides it honors at run time.
import './server-env.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// `piwi-server runs [args]`: the Runs window on this folder's Playwright suite (`runs.cjs`), as the reporter's
// `piwi runs` asks for it after npx fetched this package.
if (process.argv[2] === 'runs') {
  const { runs } = await import(pathToFileURL(resolve(here, 'runs.cjs')).href)
  try {
    process.exit(await runs({ cwd: process.cwd(), args: process.argv.slice(3) }))
  } catch (error) {
    console.error(`[piwi runs] ${error.message}`)
    process.exit(2)
  }
}
const entry = resolve(here, '../.output/server/index.mjs')

if (!existsSync(entry)) {
  console.error(
    '[piwi-server] Bundled server output not found at .output/server/index.mjs.\n' +
      'This package must be installed from npm (the prebuilt output ships inside it).',
  )
  process.exit(1)
}

// The database, the storage and the logs hold what the suite saw and the instance's secrets: what this process
// creates is its own user's alone.
process.umask(process.umask() | 0o077)

// Loopback unless HOST or NITRO_HOST names another address: with authentication off,
// the default, anyone who reaches the port is an administrator.
if (!process.env.HOST && !process.env.NITRO_HOST) process.env.HOST = '127.0.0.1'
const host = process.env.NITRO_HOST || process.env.HOST
const port = process.env.PORT || process.env.NITRO_PORT || '3000'
console.log(`Starting Piwi on http://${host === '127.0.0.1' ? 'localhost' : host}:${port}`)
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
console.log(`Data (SQLite database + file storage) will be stored in ${resolve(process.cwd(), '.data')}`)

// import() takes a URL, not a path: a Windows path (C:\...) reads as a `c:` scheme.
await import(pathToFileURL(entry).href)
