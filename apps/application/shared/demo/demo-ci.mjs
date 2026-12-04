/**
 * The demo's Jenkins jobs: each job's latest build in the seed, from which the seeded runs of the job count back and a
 * simulated run counts on, and the page of a job's builds.
 */

/** Each Jenkins job's latest build number in the seed. A multibranch job's pull request jobs count from their first. */
export const DEMO_JOB_LATEST_BUILDS = {
  checkout: 2418,
  'checkout/PR-412': 1,
  'checkout/PR-418': 2,
  'api/smoke': 1563,
  'design-system/components': 874,
  'mobile-web/safari': 3127,
  'admin-dashboard/e2e': 1291,
};

/** The page of a Jenkins job, a folder per segment of its name, with a trailing slash. */
export function jenkinsJobUrl(job) {
  return `https://jenkins.example.com/${job
    .split('/')
    .map((name) => `job/${name}`)
    .join('/')}/`;
}

/** Whether a deploy pipeline deploys a commit: one that ships code, which a `test:` or `chore:` commit does not. */
export function shipsCode(message) {
  return !/^(test|chore)(\(.*\))?:/.test(message);
}
