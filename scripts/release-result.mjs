#!/usr/bin/env node
// Says what a run of release.yml left undone: each job that did not pass, with the steps that failed (the stores have
// one each), and on a tag the installers its GitHub release lacks. A store whose secrets are not set is named too,
// without failing. The `result` job of release.yml runs it last.
//
// Usage:
//   GITHUB_REPOSITORY=<owner/repo> GITHUB_RUN_ID=<id> GITHUB_REF=refs/tags/<tag> node scripts/release-result.mjs
//
// It reads GitHub through `gh`, writes the result to the job summary too when GITHUB_STEP_SUMMARY names it, and exits
// 1 when anything is undone.

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { DOWNLOAD_APPS, DOWNLOAD_PACKAGES, assetName } from '../apps/application/shared/app-downloads.mjs';

/** The jobs of release.yml that attach each app's installers, by the name of the job that calls their workflow. */
const INSTALLERS = { desktop: 'Desktop installers', runner: 'Piwi Runner installers' };

/** What a job that ended without passing did: the steps that failed, or why it ran none. */
function outcome(job) {
  const failed = (job.steps ?? []).filter((step) => step.conclusion === 'failure').map((step) => step.name);
  if (failed.length > 0) return `failed at ${failed.join(', ')}`;
  if (job.conclusion === 'cancelled' && !job.runner_id) return 'never ran: GitHub had no machine for it';
  return job.conclusion;
}

/**
 * What a release run left undone, and the stores it skipped for want of their secrets.
 *
 * @param {{ name: string, conclusion: string | null, runner_id?: number, html_url?: string,
 *   steps?: { name: string, conclusion: string | null }[] }[]} jobs The run's jobs, each in its latest attempt.
 * @param {Set<string> | null} files The files of the GitHub release; `null` off a tag, where nothing is published.
 * @returns {{ undone: { what: string, why: string, url?: string }[], unconfigured: string[] }}
 */
export function releaseResult(jobs, files) {
  const ended = jobs.filter((job) => job.conclusion !== null);
  const undone = ended
    .filter((job) => !['success', 'skipped'].includes(job.conclusion))
    .map((job) => ({ what: job.name, why: outcome(job), url: job.html_url }));
  if (!files) return { undone, unconfigured: [] };

  for (const app of DOWNLOAD_APPS) {
    const ran = ended.some((job) => job.name.startsWith(`${INSTALLERS[app.id]} / `) && job.conclusion !== 'skipped');
    const missing = ran ? DOWNLOAD_PACKAGES.map((pkg) => assetName(app, pkg)).filter((name) => !files.has(name)) : [];
    if (missing.length > 0) undone.push({ what: app.name, why: `the GitHub release has no ${missing.join(', ')}` });
  }
  // A store's step is skipped for want of its secrets, unless the job stopped before it got to the stores.
  const store = (step) => step.name.startsWith('Publish to ');
  const unconfigured = ended
    .map((job) => job.steps ?? [])
    .filter((steps) =>
      steps.every((step) => step.conclusion !== 'cancelled' && (step.conclusion !== 'failure' || store(step))),
    )
    .flatMap((steps) => steps.filter((step) => step.conclusion === 'skipped' && store(step)))
    .map((step) => step.name.slice('Publish to '.length));
  return { undone, unconfigured };
}

/** The result as Markdown, for the job summary. */
export function resultMarkdown({ undone, unconfigured }, title) {
  return [
    `## ${title}: ${undone.length === 0 ? 'complete' : `${undone.length} left undone`}`,
    '',
    ...undone.map(({ what, why, url }) => `- **${url ? `[${what}](${url})` : what}**: ${why}`),
    ...(undone.some(({ url }) => url)
      ? ['', '**Re-run failed jobs** runs the failed ones again and leaves the rest as they are.']
      : []),
    ...(undone.some(({ url }) => !url)
      ? ['', 'For a file the release lacks, re-run the job of its installer: a job that passed is not run again.']
      : []),
    ...(unconfigured.length > 0 ? ['', `Skipped, their secrets are not set: ${unconfigured.join(', ')}.`] : []),
    '',
  ].join('\n');
}

/** Every item of a paginated GitHub list. */
function list(path, items) {
  const lines = execFileSync('gh', ['api', '--paginate', path, '--jq', `${items} | tojson`], {
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  return lines
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_REF: ref, GITHUB_STEP_SUMMARY: summary } = process.env;
  const tag = /^refs\/tags\/(v.+)$/.exec(ref ?? '')?.[1];
  const jobs = list(`repos/${repo}/actions/runs/${run}/jobs?per_page=100`, '.jobs[]');
  const files = tag ? new Set(list(`repos/${repo}/releases/tags/${tag}`, '.assets[].name')) : null;
  const result = releaseResult(jobs, files);
  const markdown = resultMarkdown(result, tag ? `Release ${tag}` : 'Dry run of the release');
  console.log(markdown);
  if (summary) fs.appendFileSync(summary, markdown);
  for (const { what, why } of result.undone) console.log(`::error title=${what.replace(/[,:]/g, ' ')}::${why}`);
  process.exit(result.undone.length > 0 ? 1 : 0);
}
