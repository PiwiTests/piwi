/**
 * `piwi ai` — manage the committed natural-language artifacts.
 *
 *   piwi ai check   read-only hygiene scan, exit-code gated for CI
 *   piwi ai resolve author missing entries (requires a configured authoring model)
 *
 * Only `check` runs offline.
 */
import * as path from 'node:path';
import { checkAiTree, hasBlockingFindings, type CheckFinding } from '../internal/ai/check.js';
import { DEFAULT_AI_DIR } from '../internal/ai/keys.js';
import { readCliArgs, wantsHelp } from '../internal/support/cli-args.js';
import { existingFolder } from '../internal/support/inside-folder.js';
import { spawnPlaywright } from '../internal/support/playwright-spawn.js';
import { printJson } from '../internal/support/terminal.js';

const EXIT_OK = 0; // scan clean / help
const EXIT_ISSUES = 1; // hygiene issues found (gates CI)
const EXIT_ERROR = 2; // bad args, or Playwright could not start

const USAGE = `
Usage: piwi ai <command> [options]

Commands:
  check    Scan committed AI-step entries for orphans, non-canonical files and
           duplicate templates. Read-only; exits 1 when issues are found.
  resolve  Author missing entries by running the suite in resolve mode against
           the configured authoring server (forces --workers=1).

Options (check):
  --dir <name>   Entry directory name per spec        (env PIWI_AI_DIR, default ${DEFAULT_AI_DIR})
  --cwd <path>   Root to scan                          (default: current directory)
  --json         Emit findings as JSON

Options (resolve):
  --grep <re>       Only author entries for matching tests
  --project <name>  Author under one Playwright project (a resolve profile)
  --env K=V         Extra env for the run (repeatable — flags/viewport profiles)
  --update-ai       Re-author entries that already exist
                    (needs PIWI_DASHBOARD_URL / PIWI_API_KEY for the server)

Exit codes:
  0  clean (or --help)
  1  hygiene issues found
  2  bad arguments
  resolve exits with Playwright's own code
`.trim();

function formatFinding(finding: CheckFinding): string {
  const mark = finding.severity === 'error' ? '✖' : '⚠';
  return `${mark} ${finding.file}\n    ${finding.kind}: ${finding.message}`;
}

/** `piwi ai check` — scan and gate. */
export function runCheck(argv: string[], env: NodeJS.ProcessEnv): number {
  let json: boolean;
  let findings: CheckFinding[];
  try {
    const args = readCliArgs(argv, { values: ['--dir', '--cwd'], flags: ['--json'] });
    json = args.has('--json');
    const root = existingFolder(path.resolve(args.value('--cwd') ?? '.'), '--cwd');
    const dir = args.value('--dir') ?? env.PIWI_AI_DIR ?? DEFAULT_AI_DIR;
    findings = checkAiTree(root, { dir });
  } catch (error) {
    console.error(`piwi ai check: ${(error as Error).message}`);
    return EXIT_ERROR;
  }

  if (json) {
    printJson({ findings });
  } else if (findings.length === 0) {
    console.log('piwi ai check: no issues found.');
  } else {
    for (const finding of findings) console.log(formatFinding(finding));
    const errors = findings.filter((f) => f.severity === 'error').length;
    const warnings = findings.length - errors;
    console.log(`\n${errors} error(s), ${warnings} warning(s).`);
  }

  return hasBlockingFindings(findings) ? EXIT_ISSUES : EXIT_OK;
}

/** The `playwright test` arguments and environment of a `resolve` run (pure, for testing). */
export interface ResolveInvocation {
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Build the resolve-mode `playwright test` arguments and environment from CLI args; throws on a bad one. */
export function buildResolveInvocation(argv: string[], env: NodeJS.ProcessEnv): ResolveInvocation {
  const cli = readCliArgs(argv, { values: ['--grep', '--project'], lists: ['--env'], flags: ['--update-ai'] });
  const args: string[] = [];
  const grep = cli.value('--grep');
  if (grep) args.push('--grep', grep);
  const project = cli.value('--project');
  if (project) args.push('--project', project);
  // Authoring is race-free by construction: one worker, first-writer-wins.
  args.push('--workers=1');

  const childEnv: NodeJS.ProcessEnv = { ...env, PIWI_AI: 'resolve' };
  if (cli.has('--update-ai')) childEnv.PIWI_AI_UPDATE = 'true';
  for (const pair of cli.list('--env')) {
    const eq = pair.indexOf('=');
    if (eq < 1) throw new Error(`--env expects NAME=value, got "${pair}"`);
    childEnv[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return { args, env: childEnv };
}

/** `piwi ai resolve` — run the suite in resolve mode so misses get authored + committed. */
async function runResolve(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let invocation: ResolveInvocation;
  try {
    invocation = buildResolveInvocation(argv, env);
  } catch (error) {
    console.error(`piwi ai resolve: ${(error as Error).message}\n\n${USAGE}`);
    return EXIT_ERROR;
  }
  if (!env.PIWI_DASHBOARD_URL) {
    console.error('piwi ai resolve: set PIWI_DASHBOARD_URL (the authoring server) before resolving.');
    return EXIT_ERROR;
  }
  return spawnPlaywright(invocation.args, invocation.env, { command: 'piwi ai resolve' });
}

/** Dispatch a `piwi ai` subcommand. */
export async function runAi(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const [sub, ...rest] = argv;

  if (sub === undefined || wantsHelp(argv)) {
    console.log(USAGE);
    return EXIT_OK;
  }

  switch (sub) {
    case 'check':
      return runCheck(rest, env);
    case 'resolve':
      return runResolve(rest, env);
    default:
      console.error(`piwi ai: unknown command "${sub}"\n`);
      console.error(USAGE);
      return EXIT_ERROR;
  }
}
