#!/usr/bin/env node
// `piwi-turbo`: Playwright's CLI, run in this process with its start-up costs cut before Playwright loads: Node's
// compile cache, a code cache of Playwright's modules for this process and the Node processes it starts, and for
// `test`, a spare worker that loads Playwright while the runner does. With `--warm` first, a `test` command goes to a
// runner a daemon loaded ahead. The command's own options come first; anything else is Playwright's.
import {
  cacheProblems,
  cacheSizes,
  cachesOff,
  clearCaches,
  defaultCacheRoot,
  folderProblem,
  type CacheName,
} from './cache-folder';
import { notice, NOTICES } from './notice';
import { startSpareWorker } from './spare';
import { findPlaywright, setUpCaches, type PlaywrightInstall } from './start';
import { runsWorkers, turboOff } from './startup-env';
import { TESTED_VERSIONS } from './versions';
import { runWarm, stopWarm, warmStatus } from './warm';

const { version: PACKAGE_VERSION } = require('../package.json') as { version: string };

const HELP = `Usage: piwi-turbo [--warm] <command> [options]

Runs the Playwright of the current folder with a shorter start. The command and its options are Playwright's:
  piwi-turbo test tests/checkout.spec.ts
  piwi-turbo test --help

Options, before the command:
  --warm               run a test command in a runner kept loaded in the background
  --warm-stop [--all]  stop the background process of this folder's Playwright, or all of yours
  --status             show the versions, the caches and the background processes
  --clear-cache        delete what the caches of this folder hold
  -V, --version        show the versions of @piwitests/turbo and Playwright
  -h, --help           show this help

Environment variables:
  PIWI_TURBO=0                 turn turbo off: this command, the config's optimizations but signIn, the fixtures
  PIWI_TURBO_CACHE=0           keep no cache
  PIWI_TURBO_CACHE_DIR=<path>  keep the caches in this folder
  PIWI_TURBO_SPARE_WORKER=0    start no spare worker, nor its early browser
  PIWI_TURBO_EARLY_BROWSER=0   start no early browser
  PIWI_TURBO_DEBUG=1           say what was used, and why something was not
  PIWI_TURBO_ALLOW_UNTESTED=1  run the experimental hooks on a Playwright they were not tested with`;

const log = process.env.PIWI_TURBO_DEBUG ? (message: string) => console.error(`[piwi-turbo] ${message}`) : undefined;

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function printVersions(install: PlaywrightInstall | undefined): void {
  console.log(`@piwitests/turbo ${PACKAGE_VERSION}`);
  console.log(install ? `Playwright ${install.version}` : 'Playwright: none installed in this folder');
}

async function printStatus(install: PlaywrightInstall | undefined): Promise<void> {
  printVersions(install);
  if (turboOff()) console.log('Turned off by PIWI_TURBO=0');
  if (install) {
    const tested = TESTED_VERSIONS.includes(install.version);
    console.log(`Experimental hooks: tested with ${tested ? 'this Playwright' : TESTED_VERSIONS.join(', ')}`);
  }
  const root = defaultCacheRoot();
  const problem = folderProblem(root);
  if (cachesOff()) console.log('Caches: turned off by PIWI_TURBO_CACHE=0');
  else if (problem?.endsWith('(ENOENT)')) console.log(`Caches: none yet in ${root}`);
  else if (problem) console.log(`Caches: off, ${problem}`);
  else {
    console.log(`Caches in ${root}:`);
    const problems = cacheProblems(root);
    for (const [name, size] of Object.entries(cacheSizes(root)) as Array<[CacheName, number]>)
      console.log(`  ${name}: ${problems[name] ? `off, ${problems[name]}` : sizeOf(size)}`);
  }
  const daemons = await warmStatus();
  console.log(daemons.length ? 'Warm runners:' : 'Warm runners: none');
  for (const line of daemons) console.log(`  ${line}`);
  const variables = Object.entries(process.env).filter(([name]) => /^PIWI_TURBO(_|$)/.test(name));
  if (variables.length) console.log('Variables:');
  for (const [name, value] of variables) console.log(`  ${name}=${value}`);
}

/** Deletes what the caches hold, unless another user could have put something there. */
function clearCache(): void {
  const root = defaultCacheRoot();
  const problem = folderProblem(root);
  if (problem && !problem.endsWith('(ENOENT)')) {
    console.error(`piwi-turbo deletes nothing: ${problem}`);
    process.exitCode = 1;
    return;
  }
  const freed = problem ? 0 : clearCaches(root);
  const left = problem ? [] : Object.values(cacheProblems(root));
  if (freed || !left.length)
    console.log(freed ? `Deleted ${sizeOf(freed)} of caches in ${root}` : `No caches in ${root}`);
  for (const why of left) console.error(`piwi-turbo leaves a cache as it is: ${why}`);
  if (left.length) process.exitCode = 1;
}

/** Answers the command's own options; whether there was one. */
async function answer(args: string[], install: PlaywrightInstall | undefined): Promise<boolean> {
  const [flag] = args;
  if (flag === '--help' || flag === '-h') console.log(HELP);
  else if (flag === '--version' || flag === '-V') printVersions(install);
  else if (flag === '--status') await printStatus(install);
  else if (flag === '--clear-cache') clearCache();
  else if (flag === '--warm-stop' && (install || args.includes('--all')))
    for (const line of await stopWarm(args.includes('--all') ? undefined : install)) console.log(line);
  else return false;
  return true;
}

/** Runs a command in the warm runner; whether it did, or this process must run it. */
async function ranWarm(install: PlaywrightInstall, args: string[]): Promise<boolean> {
  if (process.env.CI && !/^(0|false)$/i.test(process.env.CI))
    notice('ci', '--warm leaves a process running for the next command, which a CI job seldom has: leave it out there');
  // Watch mode reads keys from the terminal, which the warm runner does not have.
  const warmable =
    runsWorkers(args) && process.execArgv.length === 0 && !process.env.NODE_V8_COVERAGE && !process.env.PWTEST_WATCH;
  const result = warmable ? await runWarm(install, args, log) : 'cold';
  if (result === 'cold') return false;
  process.exitCode = result;
  return true;
}

async function main(): Promise<void> {
  // What another run said does not hold for this one.
  delete process.env[NOTICES];
  const install = findPlaywright(process.cwd());
  if (await answer(process.argv.slice(2), install)) return;
  if (!install) {
    console.error(
      'piwi-turbo runs the Playwright of the project in the current folder: install @playwright/test there.',
    );
    process.exit(1);
  }
  const warm = process.argv[2] === '--warm';
  if (warm) process.argv.splice(2, 1);
  if (!turboOff()) {
    const args = process.argv.slice(2);
    if (warm && (await ranWarm(install, args))) return;
    setUpCaches(install);
    if (process.env.PIWI_TURBO_SPARE_WORKER !== '0' && runsWorkers(args))
      startSpareWorker(install.playwrightDir, install.coreDir, log);
  }
  require(install.cli);
}

void main();
