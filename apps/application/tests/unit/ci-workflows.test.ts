import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { jobKey, jobSteps, stepCommands, workflowJobs } from './ci-workflow-files';

/** What `ci.yml` and the workflows beside it must hold for a check to mean what it says. */
const ciJobs = workflowJobs('ci.yml');
const ciResult = ciJobs.find((job) => jobKey(job) === 'ci-result')!;

describe('CI result', () => {
  test('waits for every other job of ci.yml', () => {
    const needs = /^ {4}needs: \[(.+)\]$/m.exec(ciResult.text)![1]!.split(', ');
    expect(needs.toSorted()).toEqual(
      ciJobs
        .map(jobKey)
        .filter((key) => key !== 'ci-result')
        .toSorted(),
    );
  });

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
