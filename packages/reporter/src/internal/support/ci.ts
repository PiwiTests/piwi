/**
 * True when the environment is a CI job: one of the providers `collectCiMetadata`
 * names, a provider that sets no `CI` (TeamCity, AWS CodeBuild, Bamboo), or any
 * system that sets `CI` to anything but `false` or `0`.
 */
export function detectCi(env: NodeJS.ProcessEnv | Record<string, string | undefined>): boolean {
  return Boolean(
    env.JENKINS_URL ||
    env.GITHUB_ACTIONS ||
    env.GITLAB_CI ||
    env.CIRCLECI ||
    env.TRAVIS ||
    env.TF_BUILD ||
    env.BITBUCKET_BUILD_NUMBER ||
    env.TEAMCITY_VERSION ||
    env.CODEBUILD_BUILD_ID ||
    env.bamboo_buildKey ||
    (env.CI && env.CI.toLowerCase() !== 'false' && env.CI !== '0'),
  );
}

/** The CI pipeline a process runs in, and the job where the provider names one. */
export interface CiPipeline {
  provider: string;
  pipeline: string;
  /** The attempt, from 1, where the provider counts them: of the pipeline on GitHub Actions, else of the job. */
  attempt: number | null;
  job: string | null;
}

/** An attempt a provider counts from 1; null when it gives none. */
function attemptOf(value: string | undefined): number | null {
  const attempt = value ? Number(value) : NaN;
  return Number.isInteger(attempt) && attempt > 0 ? attempt : null;
}

/** The current pipeline and job from well-known environment variables. Null outside CI. */
export function detectCiPipeline(env: NodeJS.ProcessEnv): CiPipeline | null {
  const found = (provider: string, pipeline: string, job?: string, attempt: number | null = null): CiPipeline => ({
    provider,
    pipeline,
    attempt,
    job: job || null,
  });
  if (env.GITHUB_ACTIONS && env.GITHUB_RUN_ID) {
    return found('github', env.GITHUB_RUN_ID, env.GITHUB_JOB, attemptOf(env.GITHUB_RUN_ATTEMPT));
  }
  if (env.GITLAB_CI && env.CI_PIPELINE_ID) return found('gitlab', env.CI_PIPELINE_ID, env.CI_JOB_ID);
  if (env.CIRCLECI && env.CIRCLE_WORKFLOW_ID) return found('circleci', env.CIRCLE_WORKFLOW_ID, env.CIRCLE_BUILD_NUM);
  if (env.TRAVIS && env.TRAVIS_BUILD_ID) return found('travis', env.TRAVIS_BUILD_ID, env.TRAVIS_JOB_ID);
  if (env.TF_BUILD && env.BUILD_BUILDID) {
    return found('azure', env.BUILD_BUILDID, env.SYSTEM_JOBID, attemptOf(env.SYSTEM_JOBATTEMPT));
  }
  if (env.JENKINS_URL && env.BUILD_ID) return found('jenkins', env.BUILD_ID);
  if (env.BUILDKITE_BUILD_ID) {
    // Buildkite counts a job's retries, from 0.
    const retries = env.BUILDKITE_RETRY_COUNT;
    const attempt = retries && /^\d+$/.test(retries) ? Number(retries) + 1 : null;
    return found('buildkite', env.BUILDKITE_BUILD_ID, env.BUILDKITE_JOB_ID, attempt);
  }
  if (env.TEAMCITY_BUILD_ID) return found('teamcity', env.TEAMCITY_BUILD_ID);
  if (env.BITBUCKET_BUILD_NUMBER) return found('bitbucket', env.BITBUCKET_BUILD_NUMBER, env.BITBUCKET_STEP_UUID);
  if (env.SEMAPHORE_WORKFLOW_ID) return found('semaphore', env.SEMAPHORE_WORKFLOW_ID, env.SEMAPHORE_JOB_ID);
  if (env.APPVEYOR_BUILD_ID) return found('appveyor', env.APPVEYOR_BUILD_ID, env.APPVEYOR_JOB_ID);
  if (env.DRONE_BUILD_NUMBER) return found('drone', env.DRONE_BUILD_NUMBER);
  return null;
}

/**
 * The run label a run's instance id is derived from: the configured
 * `runLabel`, else the CI pipeline's id, which every shard of the pipeline
 * shares so the shards merge into one run. A run that is not sharded also
 * carries the CI job's id where the provider exposes one, so parallel jobs of
 * one pipeline stay separate runs. Returns null outside CI without a label.
 */
export function resolveRunLabel(
  configured: string | null | undefined,
  sharded: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (configured) return configured;
  const ci = detectCiPipeline(env);
  if (!ci) return null;
  // A re-run on GitHub Actions keeps the run's id and counts up its attempt.
  const attempt = ci.provider === 'github' ? env.GITHUB_RUN_ATTEMPT : undefined;
  const run = attempt ? `${ci.pipeline}-${attempt}` : ci.pipeline;
  return !sharded && ci.job ? `${run}|${ci.job}` : run;
}
