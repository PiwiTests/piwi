import { expect, test } from '@playwright/test';

test('receives the variables the setup project set', () => {
  expect(process.env.CLI_PROJECT_PRODUCED).toBe('set by the setup project');
});

test('ends or holds the run as cli.spec.ts asks', async () => {
  if (process.env.CLI_PROJECT_KILL_RUNNER) process.kill(process.ppid, 'SIGKILL');
  if (process.env.CLI_PROJECT_HOLD) console.log('the run holds');
  await new Promise((resolve) => setTimeout(resolve, Number(process.env.CLI_PROJECT_HOLD ?? 0)));
});
