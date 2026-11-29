import { describe, expect, test } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Every X server CI starts, through `xvfb-run` or `Xvfb` itself, in a workflow or a composite action, runs with
 * `-noreset`. Without it the server resets each time its last client leaves, and a browser that connects during the
 * reset exits with "Missing X server or $DISPLAY".
 */
const GITHUB = fileURLToPath(new URL('../../../../.github/', import.meta.url));

function ciFiles(): string[] {
  const workflows = readdirSync(`${GITHUB}workflows`)
    .filter((name) => /\.ya?ml$/.test(name))
    .map((name) => `workflows/${name}`);
  const actions = readdirSync(`${GITHUB}actions`)
    .flatMap((name) => ['action.yml', 'action.yaml'].map((file) => `actions/${name}/${file}`))
    .filter((file) => existsSync(`${GITHUB}${file}`));
  return [...workflows, ...actions];
}

/** A command that starts an X server: at the start of a line or a `run:` value, or after `;`, `&&`, `||` or `|`. */
const START = /(?:^|\brun:\s*|[;&|]\s*)(xvfb-run|Xvfb)(?=\s)(.*)$/;

/** The arguments the server itself gets: `xvfb-run`'s `-s` / `--server-args` value, or `Xvfb`'s own up to `&` or `;`. */
function serverArgs(command: string, rest: string): string {
  if (command === 'Xvfb') return rest.split(/[&;|]/)[0]!;
  const given = /\s(?:-s|--server-args)(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(rest);
  return given ? (given[1] ?? given[2] ?? given[3]!) : '';
}

const starts = ciFiles().flatMap((file) =>
  readFileSync(`${GITHUB}${file}`, 'utf8')
    .split('\n')
    .flatMap((line, i) => {
      const code = line.trim().replace(/\s+#.*$/, '');
      const found = START.exec(code);
      return found ? [{ at: `${file}:${i + 1}`, args: serverArgs(found[1]!, found[2]!) }] : [];
    }),
);

describe('the X servers CI starts', () => {
  test('are found', () => {
    expect(starts.length).toBeGreaterThan(0);
  });

  test('never reset as their last client leaves', () => {
    expect(starts.filter(({ args }) => !/(?:^|\s)-noreset(?:\s|$)/.test(args)).map(({ at }) => at)).toEqual([]);
  });
});
