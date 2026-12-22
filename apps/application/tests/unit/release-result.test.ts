import { describe, expect, test } from 'vitest';
import { releaseResult, resultMarkdown } from '../../../../scripts/release-result.mjs';
import { DOWNLOAD_APPS, DOWNLOAD_PACKAGES, assetName } from '#shared/app-downloads.mjs';
import { jobKey, workflowJobs } from './ci-workflow-files';

const step = (name: string, conclusion = 'success') => ({ name, conclusion });
const job = (name: string, conclusion: string | null = 'success', steps = [step('Set up job')], runner_id = 1) => ({
  name,
  conclusion,
  steps,
  runner_id,
});
const legs = [
  job('Desktop installers / desktop (aarch64-apple-darwin, app,dmg)'),
  job('Piwi Runner installers / runner (aarch64-apple-darwin, app,dmg)'),
];
const everyInstaller = new Set(DOWNLOAD_APPS.flatMap((app) => DOWNLOAD_PACKAGES.map((pkg) => assetName(app, pkg))));

describe('releaseResult', () => {
  test('finds nothing undone in a release whose jobs passed and whose installers are all there', () => {
    const jobs = [...legs, job('NuGet / NuGet', 'skipped'), job('Release result', null)];
    expect(releaseResult(jobs, everyInstaller)).toEqual({ undone: [], unconfigured: [] });
  });

  test('names each store whose step failed, and a leg GitHub had no machine for', () => {
    const { undone } = releaseResult(
      [
        job('Browser extension / Browser extension', 'failure', [
          step('Publish to the Chrome Web Store', 'failure'),
          step('Publish to Edge Add-ons'),
          step('Publish to Firefox Add-ons', 'failure'),
        ]),
        job('Piwi Runner installers / runner (aarch64-apple-darwin, app,dmg)', 'cancelled', [], 0),
      ],
      null,
    );
    expect(undone.map(({ what, why }) => `${what}: ${why}`)).toEqual([
      'Browser extension / Browser extension: failed at Publish to the Chrome Web Store, Publish to Firefox Add-ons',
      'Piwi Runner installers / runner (aarch64-apple-darwin, app,dmg): never ran: GitHub had no machine for it',
    ]);
  });

  test('names an installer the release lacks, for the apps the run built', () => {
    const files = new Set([...everyInstaller].filter((name) => !name.endsWith('.dmg')));
    expect(releaseResult([legs[1]!], files).undone).toEqual([
      { what: 'Piwi Runner', why: 'the GitHub release has no Piwi-Runner_aarch64.dmg' },
    ]);
    expect(releaseResult([job('Desktop installers', 'skipped')], new Set()).undone).toEqual([]);
  });

  test('names a store skipped for want of its secrets, not one a failed build never reached', () => {
    const skipped = [step('Publish to Open VSX', 'skipped')];
    const result = releaseResult([job('VS Code extension / VS Code extension', 'success', skipped)], new Set());
    expect(result).toEqual({ undone: [], unconfigured: ['Open VSX'] });
    expect(resultMarkdown(result, 'Release v1.2.3')).toContain('Skipped, their secrets are not set: Open VSX.');

    for (const conclusion of ['failure', 'cancelled']) {
      const unbuilt = [step('Build', conclusion), step('Publish to the JetBrains Marketplace', 'skipped')];
      const stopped = job('JetBrains plugin / JetBrains plugin', conclusion, unbuilt);
      expect(releaseResult([stopped], new Set()).unconfigured).toEqual([]);
    }
  });

  test('says which job to run again, for a job that failed and for a file no job failed on', () => {
    const failed = { what: 'NuGet / NuGet', why: 'failure', url: 'https://github.com/o/r/job/1' };
    const missing = { what: 'Piwi Runner', why: 'the GitHub release has no Piwi-Runner_aarch64.dmg' };
    const said = (undone: (typeof failed | typeof missing)[]) =>
      resultMarkdown({ undone, unconfigured: [] }, 'Release');
    expect(said([failed])).toContain('**Re-run failed jobs**');
    expect(said([failed])).not.toContain('re-run the job of its installer');
    expect(said([missing])).toContain('re-run the job of its installer');
    expect(said([missing])).not.toContain('**Re-run failed jobs**');
  });

  test('knows the installers by the names of the jobs release.yml calls', () => {
    const names = Object.fromEntries(
      workflowJobs('release.yml').map((called) => [jobKey(called), /^ {4}name: (.+)$/m.exec(called.text)![1]]),
    );
    expect(names).toMatchObject({ desktop: 'Desktop installers', runner: 'Piwi Runner installers' });
  });
});
