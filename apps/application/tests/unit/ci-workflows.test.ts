import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blocks, jobKey, jobSteps, stepCommands, workflowJobs, workflowText } from './ci-workflow-files';

/** What `ci.yml` and the workflows beside it must hold for a check to mean what it says. */
const ciJobs = workflowJobs('ci.yml');
const ciResult = ciJobs.find((job) => jobKey(job) === 'ci-result')!;

const REPOSITORY = fileURLToPath(new URL('../../../../', import.meta.url));
const manifest = (directory: string) =>
  JSON.parse(readFileSync(`${REPOSITORY}${directory}/package.json`, 'utf8')) as {
    workspaces: string[];
    scripts?: Record<string, string>;
  };
const { workspaces } = manifest('.');

/** The paths of an area of the `changes` job's filter. */
function areaPaths(area: string): string[] {
  const [filter] = blocks('ci.yml', workflowText('ci.yml'), new RegExp(`^ {12}${area}:$`));
  return [...filter!.text.matchAll(/^ {14}- '(.+)'$/gm)].map((m) => m[1]!);
}

test.each([
  ['ci.yml', 'ci-result'],
  ['release.yml', 'result'],
])('the job that sums %s up waits for every other', (workflow, last) => {
  const jobs = workflowJobs(workflow);
  const needs = /^ {4}needs: \[(.+)\]$/m.exec(jobs.find((job) => jobKey(job) === last)!.text)![1]!.split(', ');
  expect([...needs, last].toSorted()).toEqual(jobs.map(jobKey).toSorted());
});

test('retry-unstarted.yml follows CI and the release by their names', () => {
  const followed = /^ {4}workflows: \[(.+)\]$/m.exec(workflowText('retry-unstarted.yml'))![1]!.split(', ');
  expect(followed).toEqual(['ci.yml', 'release.yml'].map((name) => /^name: (.+)$/m.exec(workflowText(name))![1]));
});

describe('CI result', () => {
  // `bash` and `jq`, which the runner images carry: a machine without them leaves the script to CI.
  test.skipIf(spawnSync('bash', ['-c', 'command -v jq']).status !== 0)(
    'passes only when every job passed or was skipped',
    () => {
      const [step] = jobSteps(ciResult);
      const gate = (results: Record<string, string>) =>
        spawnSync('bash', ['-e', '-c', stepCommands(step!)], {
          encoding: 'utf8',
          env: {
            ...process.env,
            NEEDS: JSON.stringify(
              Object.fromEntries(Object.entries(results).map(([job, result]) => [job, { result, outputs: {} }])),
            ),
          },
        });

      expect(gate({ lint: 'success', docs: 'skipped' }).status).toBe(0);
      // `abandoned` is what GitHub calls a job with a leg it found no machine for.
      for (const result of ['failure', 'cancelled', 'abandoned']) {
        const refused = gate({ lint: 'success', 'package-smoke': result, docs: 'skipped' });
        expect(refused.status, result).toBe(1);
        expect(refused.stdout).toContain('::error::Neither passed nor skipped: package-smoke');
      }
    },
  );
});

describe('the reporter suite', () => {
  // Its flake-run and build-output specs load the built reporter, its shard timings specs the built shards, and each
  // fails without them.
  test('runs after both builds, in every job that runs it', () => {
    const suites = workflowJobs().flatMap((job) => {
      const commands = jobSteps(job).map(stepCommands);
      const at = commands.findIndex((run) => /npm run reporter:test(:coverage)?$/m.test(run));
      return at < 0 ? [] : [{ job: job.at, before: commands.slice(0, at).join('\n') }];
    });
    expect(suites.length).toBeGreaterThan(3);
    for (const { job, before } of suites) {
      expect(before, job).toContain('npm run shards:build');
      expect(before, job).toContain('npm run reporter:build');
    }
  });
});

describe('the workspaces', () => {
  test('each have their format, lint and type checks run', () => {
    const commands = ciJobs.flatMap(jobSteps).map(stepCommands).join('\n').split('\n');
    const checks = workspaces.flatMap((workspace) =>
      Object.keys(manifest(workspace).scripts ?? {})
        .filter((script) => /:(format:check|lint|typecheck)$/.test(script))
        .map((script) => ({ workspace, script })),
    );
    expect(checks.length).toBeGreaterThan(30);
    const missing = checks.filter(
      ({ workspace, script }) =>
        !commands.some((command) => command.trim() === `npm run ${script} -w ${workspace}`) &&
        !ciJobs
          .flatMap(jobSteps)
          .some(
            (step) =>
              step.text.includes(`working-directory: ${workspace}\n`) && stepCommands(step) === `npm run ${script}`,
          ),
    );
    expect(missing).toEqual([]);
  });

  test('each run the check jobs when they change', () => {
    const paths = areaPaths('js');
    expect(
      workspaces.filter((workspace) => !paths.some((path) => matchesGlob(`${workspace}/package.json`, path))),
    ).toEqual([]);
  });
});

test('a change to what the editor service takes from the extension runs the dashboard jobs, whose server bundles it', () => {
  const imported = globSync('packages/editor/src/**/*.ts', { cwd: REPOSITORY }).flatMap((file) =>
    [...readFileSync(`${REPOSITORY}${file}`, 'utf8').matchAll(/from '[./]+(apps\/extension\/.+)\.js'/g)].map(
      (m) => `${m[1]}.ts`,
    ),
  );
  expect(imported.length).toBeGreaterThan(0);
  const paths = areaPaths('app');
  expect(imported.filter((file) => !paths.some((path) => matchesGlob(file, path)))).toEqual([]);
});
