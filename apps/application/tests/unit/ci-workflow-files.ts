import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WORKFLOWS = fileURLToPath(new URL('../../../../.github/workflows/', import.meta.url));

/** A part of a workflow file: where it starts (`ci.yml:42`), and its lines. */
export interface Block {
  at: string;
  text: string;
}

/** The blocks of `text` that start at a line `start` matches and go on over the lines indented deeper. */
export function blocks(at: string, text: string, start: RegExp): Block[] {
  const lines = text.split('\n');
  return lines.flatMap((line, i) => {
    if (!start.test(line)) return [];
    const indent = line.search(/\S/);
    const rest = lines.slice(i + 1);
    const end = rest.findIndex((next) => next.trim() !== '' && next.search(/\S/) <= indent);
    return [{ at: `${at}:${i + 1}`, text: [line, ...(end < 0 ? rest : rest.slice(0, end))].join('\n') }];
  });
}

/** The text of a workflow file. */
export const workflowText = (name: string): string => readFileSync(`${WORKFLOWS}${name}`, 'utf8');

/** Every job of every workflow, or of the one named. */
export function workflowJobs(only?: string): Block[] {
  return readdirSync(WORKFLOWS)
    .filter((name) => (only ? name === only : /\.ya?ml$/.test(name)))
    .flatMap((name) => {
      const text = workflowText(name);
      const at = text.search(/^jobs:$/m);
      const head = text.slice(0, at).split('\n').length - 1;
      return blocks(name, '\n'.repeat(head) + text.slice(at), /^ {2}[\w-]+:$/);
    });
}

/** The key of a job (`app-unit`). */
export const jobKey = (job: Block): string => /^ {2}([\w-]+):/.exec(job.text)![1]!;

/** The steps of a job, in order. */
export const jobSteps = (job: Block): Block[] => blocks(job.at, job.text, /^ {6}- /);

/** What a step runs: the commands of its `run`, without the workflow's indentation. */
export function stepCommands(step: Block): string {
  const inline = /^ {8}run: (?!\|)(.+)$/m.exec(step.text);
  if (inline) return inline[1]!;
  const block = blocks(step.at, step.text, /^ {8}run: \|$/)[0];
  return block
    ? block.text
        .split('\n')
        .slice(1)
        .join('\n')
        .replace(/^ {10}/gm, '')
    : '';
}
