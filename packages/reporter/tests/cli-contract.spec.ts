import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as ChildProcess from 'node:child_process';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAi } from '../src/cli/ai.js';
import { runBug } from '../src/cli/bug.js';
import { runCodegen } from '../src/cli/codegen.js';
import { runCoverage } from '../src/cli/coverage.js';
import { runDeclare } from '../src/cli/declare.js';
import { runFlake } from '../src/cli/flake.js';
import { runGate } from '../src/cli/gate.js';
import { runInit } from '../src/cli/init.js';
import { runMcp } from '../src/cli/mcp.js';
import { isPlannedRun, runPlanCommand, runPlannedRun } from '../src/cli/plan.js';
import { runPreflight } from '../src/cli/preflight.js';
import { runProbe } from '../src/cli/probe.js';
import { runQualityReport } from '../src/cli/quality-report.js';
import { runRun, runSelect } from '../src/cli/select.js';
import { runShards } from '../src/cli/shards.js';
import { runSkills } from '../src/cli/skills.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, spawn: vi.fn(), spawnSync: vi.fn() };
});

type Command = (argv: string[], env: NodeJS.ProcessEnv) => Promise<number> | number;

const templates = path.join(process.cwd(), 'templates');

/** Every command, with arguments that would otherwise make it act. `runs` and `rerun` take Playwright's own. */
const COMMANDS: Array<[string, Command, string[]]> = [
  ['ai check', (argv, env) => runAi(argv, env), ['check']],
  ['ai resolve', (argv, env) => runAi(argv, env), ['resolve']],
  ['bug', (argv, env) => runBug(argv, env), ['37', '--write']],
  ['codegen', (argv) => runCodegen(argv), ['steps.json']],
  ['coverage upload', (argv, env) => runCoverage(argv, env), ['upload', 'lcov.info', '--suite', 'unit']],
  ['flake', (argv) => runFlake(argv), ['12']],
  ['gate', (argv, env) => runGate(argv, env), ['--run-id', '1', '--max-failed', '0']],
  ['init', (argv, env) => runInit(argv, env, process.cwd()), ['--no-install']],
  ['mcp', (argv, env) => runMcp(argv, env), []],
  ['plan', (argv, env) => runPlanCommand(argv, env), ['full']],
  ['preflight', (argv, env) => runPreflight(argv, env), ['--run']],
  ['probe', (argv) => runProbe(argv), []],
  ['report', (argv) => runQualityReport(argv), ['--period', '90d']],
  ['run', (argv, env) => runRun(argv, env), ['smoke']],
  ['run --reuse', (argv, env) => (isPlannedRun(argv) ? runPlannedRun(argv, env) : runRun(argv, env)), ['full', '--reuse']],
  ['run declare', (argv, env) => runDeclare(argv, env), ['--reason', 'x']],
  ['select', (argv, env) => runSelect(argv, env), ['smoke']],
  ['shards merge', (argv) => runShards(argv), ['merge', 'records']],
  ['skills add', (argv) => runSkills(argv, templates), ['add']],
];

describe('what every command does with its arguments', () => {
  const env = { PIWI_DASHBOARD_URL: 'https://dash.example', PIWI_PROJECT_NAME: 'web', PIWI_API_KEY: 'k' };
  let dir: string;
  let cwd: string;
  let out: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-contract-'));
    cwd = process.cwd();
    process.chdir(dir);
    out = [];
    vi.stubGlobal('fetch', vi.fn());
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.spyOn(console, 'log').mockImplementation((...line) => void out.push(line.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...line) => void out.push(line.join(' ')));
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => (out.push(String(chunk)), true));
  });

  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const nothingDone = () => {
    expect(fetch).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
  };

  it.each(COMMANDS)('%s: --help and -h print the usage and do nothing, wherever they stand', async (_name, run, argv) => {
    for (const help of ['--help', '-h']) {
      out = [];
      expect(await run([...argv, help], env)).toBe(0);
      expect(out.join('\n')).toContain('Usage:');
    }
    nothingDone();
  });

  it.each(COMMANDS)('%s: an option it does not know is refused with exit 2, and nothing is done', async (_name, run, argv) => {
    expect(await run([...argv, '--no-such-option'], env)).toBe(2);
    expect(out.join('\n')).toContain('--no-such-option');
    nothingDone();
  });
});
