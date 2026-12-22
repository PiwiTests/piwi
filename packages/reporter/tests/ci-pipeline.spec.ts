import { describe, expect, it } from 'vitest';
import { detectCiPipeline, resolveRunLabel } from '../src/internal/support/ci.js';

describe('detectCiPipeline', () => {
  it.each([
    [
      { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_JOB: 'e2e' },
      { provider: 'github', pipeline: '42', attempt: 2, job: 'e2e' },
    ],
    [
      { GITLAB_CI: 'true', CI_PIPELINE_ID: '7', CI_JOB_ID: '9' },
      { provider: 'gitlab', pipeline: '7', attempt: null, job: '9' },
    ],
    [
      { CIRCLECI: 'true', CIRCLE_WORKFLOW_ID: 'w', CIRCLE_BUILD_NUM: '3' },
      { provider: 'circleci', pipeline: 'w', attempt: null, job: '3' },
    ],
    [
      { TRAVIS: 'true', TRAVIS_BUILD_ID: '1', TRAVIS_JOB_ID: '2' },
      { provider: 'travis', pipeline: '1', attempt: null, job: '2' },
    ],
    [
      { TF_BUILD: 'True', BUILD_BUILDID: '5', SYSTEM_JOBID: 'j', SYSTEM_JOBATTEMPT: '3' },
      { provider: 'azure', pipeline: '5', attempt: 3, job: 'j' },
    ],
    [
      { TF_BUILD: 'True', BUILD_BUILDID: '5', SYSTEM_JOBATTEMPT: 'x' },
      { provider: 'azure', pipeline: '5', attempt: null, job: null },
    ],
    [{ JENKINS_URL: 'https://ci', BUILD_ID: '8' }, { provider: 'jenkins', pipeline: '8', attempt: null, job: null }],
    [
      { BUILDKITE_BUILD_ID: 'b', BUILDKITE_JOB_ID: 'j', BUILDKITE_RETRY_COUNT: '1' },
      { provider: 'buildkite', pipeline: 'b', attempt: 2, job: 'j' },
    ],
    [{ TEAMCITY_BUILD_ID: 't' }, { provider: 'teamcity', pipeline: 't', attempt: null, job: null }],
    [
      { BITBUCKET_BUILD_NUMBER: '87', BITBUCKET_STEP_UUID: '{s}' },
      { provider: 'bitbucket', pipeline: '87', attempt: null, job: '{s}' },
    ],
    [
      { SEMAPHORE_WORKFLOW_ID: 'w', SEMAPHORE_JOB_ID: 'j' },
      { provider: 'semaphore', pipeline: 'w', attempt: null, job: 'j' },
    ],
    [
      { APPVEYOR_BUILD_ID: '4', APPVEYOR_JOB_ID: 'j' },
      { provider: 'appveyor', pipeline: '4', attempt: null, job: 'j' },
    ],
    [{ DRONE_BUILD_NUMBER: '6' }, { provider: 'drone', pipeline: '6', attempt: null, job: null }],
  ])('names the pipeline, the attempt and the job of %j', (env, pipeline) => {
    expect(detectCiPipeline(env)).toEqual(pipeline);
  });

  it('is null outside CI, and for a run id alone', () => {
    expect(detectCiPipeline({})).toBeNull();
    expect(detectCiPipeline({ GITHUB_RUN_ID: '42' })).toBeNull();
  });
});

describe('resolveRunLabel', () => {
  const github = { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '42', GITHUB_JOB: 'e2e' };

  it('is shared by the shards of a pipeline, and one job’s own outside a sharded run', () => {
    expect(resolveRunLabel(null, true, { ...github, GITHUB_RUN_ATTEMPT: '2' })).toBe('42-2');
    expect(resolveRunLabel(null, false, { ...github, GITHUB_RUN_ATTEMPT: '2' })).toBe('42-2|e2e');
    expect(resolveRunLabel(null, true, github)).toBe('42');
    expect(resolveRunLabel('mine', true, github)).toBe('mine');
  });

  it('holds no attempt a provider counts by job, which a shard run again would not share', () => {
    expect(resolveRunLabel(null, true, { BUILDKITE_BUILD_ID: 'b', BUILDKITE_RETRY_COUNT: '1' })).toBe('b');
    expect(resolveRunLabel(null, true, { TF_BUILD: 'True', BUILD_BUILDID: '5', SYSTEM_JOBATTEMPT: '2' })).toBe('5');
  });
});
