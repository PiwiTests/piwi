import { afterEach, describe, expect, it } from 'vitest';
import { ASSISTED_ANNOTATION, ASSISTED_DESCRIPTION } from '@piwitests/core/run-channel';
import { PiwiDashboardReporter } from '../src/public/reporter.js';
import {
  fakeConfig,
  fakeResult,
  fakeSuite,
  fakeTestCase,
  jsonRes,
  startServer,
  textRes,
  type FakeServer,
} from './_helpers.js';

/**
 * A test a person assisted on its first attempt (Assist), which failed, and that passed on its retry alone: the case the
 * reporter sends carries the assisted mark, so the dashboard keeps the test's pass after a failure out of flaky scores.
 */
describe('an assisted attempt on the wire', () => {
  let server: FakeServer | undefined;

  afterEach(async () => {
    if (server) await server.close();
    server = undefined;
  });

  it('marks the test of an assisted attempt, through the attempts that follow it', async () => {
    let submitBody: any;
    server = await startServer((req, res) => {
      if (req.url === '/api/test-runs/submit') {
        submitBody = JSON.parse(req.body);
        jsonRes(res, 200, { runId: 1, projectId: 1 });
      } else {
        textRes(res, 404, 'nope');
      }
    });
    const reporter = new PiwiDashboardReporter({
      serverUrl: server.url,
      projectName: 'piwi-assisted-' + process.pid,
      streaming: false,
      uploadReport: false,
      uploadTraces: false,
      liveFileUploads: false,
    });
    const suite = fakeSuite();
    const assisted = Object.assign(fakeTestCase({ id: 'pays', title: 'pays', parent: suite }), { retries: 1 });
    const alone = Object.assign(fakeTestCase({ id: 'lists', title: 'lists', line: 9, parent: suite }), { retries: 1 });
    suite.allTests = () => [assisted, alone];
    reporter.onBegin(fakeConfig(), suite);
    const mark = { type: ASSISTED_ANNOTATION, description: ASSISTED_DESCRIPTION };
    reporter.onTestBegin(assisted, fakeResult({}));
    reporter.onTestEnd(assisted, {
      ...fakeResult({ status: 'failed', error: new Error('boom') }),
      annotations: [mark],
    });
    reporter.onTestBegin(assisted, fakeResult({ retry: 1 }));
    reporter.onTestEnd(assisted, { ...fakeResult({ retry: 1 }), annotations: [] });
    reporter.onTestBegin(alone, fakeResult({}));
    reporter.onTestEnd(alone, { ...fakeResult({}), annotations: [] });
    await reporter.onEnd({ status: 'passed' } as any);

    const cases = submitBody.testCases.map((tc: any) => [tc.title, tc.retries, tc.testAnnotations]);
    expect(cases).toContainEqual(['pays', 1, [mark]]);
    expect(cases).toContainEqual(['lists', 0, null]);
  });
});
