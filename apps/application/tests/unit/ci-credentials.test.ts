import { describe, expect, test } from 'vitest';
import { jobSteps, workflowJobs } from './ci-workflow-files';

/**
 * What a CI job leaves within reach of the code it runs: a checkout keeps no token in the clone, and a job that holds a
 * publishing credential (the `release` environment, or an OIDC token) installs no dependency with its install scripts.
 */
const jobs = workflowJobs();
const steps = jobs.flatMap(jobSteps);

describe('the credentials of CI jobs', () => {
  test('no checkout keeps its token in the clone', () => {
    const checkouts = steps.filter(({ text }) => text.includes('uses: actions/checkout@'));
    expect(checkouts.length).toBeGreaterThan(50);
    expect(checkouts.filter(({ text }) => !text.includes('persist-credentials: false')).map(({ at }) => at)).toEqual(
      [],
    );
  });

  test('no npm, NuGet, VS Code or browser extension publishing job installs with scripts or builds', () => {
    const publishers = jobs.filter(
      ({ at, text }) =>
        /^reusable-publish-(npm|nuget|vscode|extension)\.yml/.test(at) &&
        /environment: .*release|id-token: write/.test(text),
    );
    expect(publishers.map(({ at }) => at.split(':')[0]).sort()).toEqual([
      'reusable-publish-extension.yml',
      'reusable-publish-npm.yml',
      'reusable-publish-nuget.yml',
      'reusable-publish-vscode.yml',
    ]);
    for (const { at, text } of publishers) {
      expect(text, at).not.toMatch(/\bnpm (ci|install|run)\b|\bdotnet (build|pack)\b|\bnpx --yes\b/);
      for (const install of jobSteps({ at, text }).filter((step) => step.text.includes('setup-workspace'))) {
        expect(install.text, at).toMatch(/ignore-scripts: 'true'|install: 'false'/);
      }
    }
  });
});
