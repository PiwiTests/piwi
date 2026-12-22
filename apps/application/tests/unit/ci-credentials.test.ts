import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * What a CI job leaves within reach of the code it runs: a checkout keeps no token in the clone, and a job that holds a
 * publishing credential (the `release` environment, or an OIDC token) installs no dependency with its install scripts.
 */
const WORKFLOWS = fileURLToPath(new URL('../../../../.github/workflows/', import.meta.url));

interface Block {
  at: string;
  text: string;
}

/** The blocks of `text` that start at a line `start` matches and go on over the lines indented deeper. */
function blocks(at: string, text: string, start: RegExp): Block[] {
  const lines = text.split('\n');
  return lines.flatMap((line, i) => {
    if (!start.test(line)) return [];
    const indent = line.search(/\S/);
    const rest = lines.slice(i + 1);
    const end = rest.findIndex((next) => next.trim() !== '' && next.search(/\S/) <= indent);
    return [{ at: `${at}:${i + 1}`, text: [line, ...(end < 0 ? rest : rest.slice(0, end))].join('\n') }];
  });
}

const files = readdirSync(WORKFLOWS)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: readFileSync(`${WORKFLOWS}${name}`, 'utf8') }));
const jobs = files.flatMap(({ name, text }) => {
  const at = text.search(/^jobs:$/m);
  const head = text.slice(0, at).split('\n').length - 1;
  return blocks(name, '\n'.repeat(head) + text.slice(at), /^ {2}[\w-]+:$/);
});
const steps = jobs.flatMap((job) => blocks(job.at, job.text, /^ {6}- /));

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
      for (const install of blocks(at, text, /^ {6}- /).filter((step) => step.text.includes('setup-workspace'))) {
        expect(install.text, at).toMatch(/ignore-scripts: 'true'|install: 'false'/);
      }
    }
  });
});
