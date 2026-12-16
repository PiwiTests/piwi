import { describe, expect, test } from 'vitest';
import { RECORD_CHANNEL_ENV } from '../src/ide-recorder';
import { MAX_LIVE_HEADER } from '../src/live-view';
import { MAX_VIEW_EVENTS, MAX_VIEW_FRAME, MAX_VIEW_FRAME_BASE64, type ViewInput } from '../src/run-view';
import {
  MAX_BROWSER_SERVER,
  MAX_LANE_PAGES,
  MAX_LANE_PAGE_URL,
  MAX_LANE_PINS,
  RUN_RECORD_MARK,
  RUNS_WINDOW_REF_PREFIX,
  runsWindowAskedAt,
  encodeRunRecord,
  readRunRecord,
  runChannelReader,
  MAX_KEPT_BODY,
  MAX_KEPT_RESPONSES,
  MAX_LIVE_WHY,
  MAX_PERSON_TEXT,
  MAX_REGION_SNAPSHOT,
  MAX_ACT_VALUE,
  MAX_AGENT_SNAPSHOT,
  MAX_ELEMENT_TEXT,
  MAX_RUN_EVENT_TEXT,
  MAX_SNAPSHOT_DEPTH,
  MAX_STOP_ERROR,
  MAX_WAITING_TITLE,
  MAX_POSITION_TITLE,
  POSITIONS_PER_SECOND,
  ENDED_AT_STOP_REASON,
  RUN_ACT_ACTIONS,
  RUN_CHANNEL_ENV,
  RUN_FEATURES,
  RUN_HOLDS,
  RUN_TAKES,
  parseHubToRun,
  parseHubToMain,
  checkoutCommitOf,
  endedAtStopIn,
  withoutCheckout,
  isSnapshotRef,
  parseRunMainToHub,
  parseRunToHub,
  type HubToRun,
  type KeptRequest,
  type KeptResponse,
  type RunToHub,
} from '../src/run-channel';

const line = (message: unknown) => JSON.stringify(message);

describe('the run channel', () => {
  test('is named apart from the record channel', () => {
    expect(RUN_CHANNEL_ENV).toBe('PIWI_RUN_CHANNEL');
    expect(RUN_CHANNEL_ENV).not.toBe(RECORD_CHANNEL_ENV);
  });

  describe('what a worker sends', () => {
    const attach = {
      type: 'run-attach',
      token: 't'.repeat(32),
      ref: 'ed-0a1b2c3d',
      cwd: '/work/shop',
      workerIndex: 2,
      parallelIndex: 0,
      pid: 4242,
      playwright: '1.64.1',
      reporter: '0.60.0',
      takes: [
        'pick',
        'record',
        'assert',
        'assert-region',
        'requests',
        'mock',
        'locator',
        'view',
        'input',
        'input-clicks',
        'pick-at',
        'agent',
        'events',
        'bind',
        'end',
        'share',
      ],
      holds: ['failure'],
    } satisfies RunToHub;

    test('reads its attach, and refuses one without a ref, a folder or a worker', () => {
      expect(parseRunToHub(line(attach))).toEqual(attach);
      expect(parseRunToHub(line({ ...attach, playwright: 3, reporter: undefined }))).toEqual({
        ...attach,
        playwright: '',
        reporter: '',
      });
      // A reporter that predates the intents lists none; one names only those this side knows.
      expect(parseRunToHub(line({ ...attach, takes: undefined }))).toEqual({ ...attach, takes: [] });
      expect(parseRunToHub(line({ ...attach, takes: ['dance', 'record'] }))).toMatchObject({ takes: ['record'] });
      expect(parseRunToHub(line({ ...attach, takes: ['mock', 'pick'] }))).toMatchObject({ takes: ['pick', 'mock'] });
      expect(RUN_TAKES).toEqual(attach.takes);
      // An editor service released before `agent` reads a list of more than 16 as none: the list stays within it.
      expect(RUN_TAKES.length).toBeLessThanOrEqual(16);
      expect(parseRunToHub(line({ ...attach, takes: 'pick' }))).toMatchObject({ takes: [] });
      // A longer list a newer reporter sends is read for the names this side knows, up to 64 of them.
      const longer = [...RUN_TAKES, ...Array.from({ length: 40 }, (_, i) => `later-${i}`)];
      expect(parseRunToHub(line({ ...attach, takes: longer }))).toMatchObject({ takes: RUN_TAKES });
      expect(parseRunToHub(line({ ...attach, takes: [...longer, ...longer] }))).toMatchObject({ takes: [] });
      // The stops it holds once the service says it shows them: none named by a reporter that predates them.
      expect(parseRunToHub(line({ ...attach, holds: undefined }))).not.toHaveProperty('holds');
      expect(parseRunToHub(line({ ...attach, holds: 'failure' }))).not.toHaveProperty('holds');
      expect(parseRunToHub(line({ ...attach, holds: ['dance', 'failure'] }))).toMatchObject({ holds: ['failure'] });
      expect(parseRunToHub(line({ ...attach, holds: [] }))).toMatchObject({ holds: [] });
      expect(RUN_HOLDS).toEqual(attach.holds);
      // An editor's own test runner started the run: said by `true` alone, absent otherwise.
      expect(parseRunToHub(line({ ...attach, runner: true }))).toEqual({ ...attach, runner: true });
      for (const runner of [false, 'true', 1, null]) {
        expect(parseRunToHub(line({ ...attach, runner })), String(runner)).not.toHaveProperty('runner');
      }
      for (const broken of [
        { ...attach, ref: '' },
        { ...attach, ref: 'ed 1' },
        { ...attach, ref: undefined },
        { ...attach, token: 5 },
        { ...attach, cwd: '' },
        { ...attach, cwd: '/a\0b' },
        { ...attach, workerIndex: -1 },
        { ...attach, parallelIndex: 1.5 },
        { ...attach, pid: '4242' },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken)).toBeNull();
      }
    });

    test('reads a test that begins and ends', () => {
      const begin = {
        type: 'test-begin',
        testId: 'abc-123',
        title: ['checkout', 'pays with a coupon'],
        file: 'tests/checkout.spec.ts',
        line: 12,
        project: 'chromium',
        retry: 1,
        cannotPause: null,
      } satisfies RunToHub;
      expect(parseRunToHub(line(begin))).toEqual(begin);
      expect(parseRunToHub(line({ ...begin, cannotPause: 'running under CI' }))).toMatchObject({
        cannotPause: 'running under CI',
      });
      expect(parseRunToHub(line({ ...begin, title: [] }))).toBeNull();
      expect(parseRunToHub(line({ ...begin, title: ['a', 1] }))).toBeNull();
      expect(parseRunToHub(line({ ...begin, line: 0 }))).toBeNull();
      expect(parseRunToHub(line({ ...begin, retry: -1 }))).toBeNull();
      expect(parseRunToHub(line({ ...begin, cannotPause: false }))).toBeNull();

      const end = { type: 'test-end', testId: 'abc-123', status: 'passed', pausedMs: 4012 } satisfies RunToHub;
      expect(parseRunToHub(line(end))).toEqual(end);
      expect(parseRunToHub(line({ ...end, status: 'pass ed' }))).toBeNull();
      expect(parseRunToHub(line({ ...end, pausedMs: -1 }))).toBeNull();
      expect(parseRunToHub(line({ ...end, pausedMs: null }))).toBeNull();
      // The status a `test.fail()` test was expected to end with; an older reporter sends none, and one it cannot read
      // is left out, never the test's end.
      expect(parseRunToHub(line({ ...end, expectedStatus: 'failed' }))).toEqual({ ...end, expectedStatus: 'failed' });
      expect(parseRunToHub(line({ ...end, expectedStatus: 'fail ed' }))).toEqual(end);
      expect(parseRunToHub(line({ ...end, expectedStatus: null }))).toEqual(end);
    });

    test('reads a stop and its end, a reason it does not know as a plain stop', () => {
      const stopped = {
        type: 'stopped',
        stop: 3,
        reason: 'run-to',
        title: "Click getByRole('button', { name: 'Pay' })",
        place: { file: 'tests/pages/checkout.page.ts', line: 30, column: 5 },
        locator: "getByRole('button', { name: 'Pay' })",
        bar: false,
      } satisfies RunToHub;
      expect(parseRunToHub(line(stopped))).toEqual(stopped);
      expect(parseRunToHub(line({ ...stopped, reason: 'failure' }))).toMatchObject({ reason: 'failure' });
      expect(parseRunToHub(line({ ...stopped, reason: 'dance' }))).toMatchObject({ reason: 'other' });
      expect(parseRunToHub(line({ ...stopped, place: { file: '../shared/a.ts', line: 2 } }))).toMatchObject({
        place: { file: '../shared/a.ts', line: 2 },
      });
      for (const broken of [
        { ...stopped, stop: 0 },
        { ...stopped, reason: '' },
        { ...stopped, reason: 7 },
        { ...stopped, place: null },
        { ...stopped, place: { file: '', line: 3 } },
        { ...stopped, place: { file: 'a.ts', line: 3, column: 0 } },
        { ...stopped, locator: 5 },
        { ...stopped, bar: 'yes' },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken)).toBeNull();
      }
      expect(parseRunToHub(line({ type: 'running', stop: 3 }))).toEqual({ type: 'running', stop: 3 });
      expect(parseRunToHub(line({ type: 'running' }))).toBeNull();
    });

    test('reads the error a failure’s stop names, cut short, and no error of another stop', () => {
      const failed = {
        type: 'stopped',
        stop: 4,
        reason: 'failure',
        title: 'Failed: expect(locator).toBeVisible() failed',
        place: { file: 'tests/checkout.spec.ts', line: 12, column: 5 },
        locator: "getByRole('button', { name: 'Pay' })",
        bar: true,
        error: "expect(locator).toBeVisible() failed\nLocator: getByRole('button', { name: 'Pay' })",
      } satisfies RunToHub;
      expect(parseRunToHub(line(failed))).toEqual(failed);
      expect(parseRunToHub(line({ ...failed, error: 'x'.repeat(MAX_STOP_ERROR + 50) }))).toMatchObject({
        error: 'x'.repeat(MAX_STOP_ERROR),
      });
      // A reporter that predates it sends none; one that is no text, or no words, is left out, as is another stop's.
      for (const without of [
        { ...failed, error: undefined },
        { ...failed, error: 5 },
        { ...failed, error: ' \n ' },
        { ...failed, reason: 'breakpoint' },
      ]) {
        const read = parseRunToHub(line(without));
        expect(read, JSON.stringify(without)).toMatchObject({ type: 'stopped', stop: 4 });
        expect(read, JSON.stringify(without)).not.toHaveProperty('error');
      }
    });

    test('reads an image of the stopped page, or none, and refuses anything else', () => {
      const image = { mime: 'image/jpeg', data: '/9j/4AAQSkZJRg==' };
      expect(parseRunToHub(line({ type: 'answer', request: 1, what: 'image', value: image }))).toEqual({
        type: 'answer',
        request: 1,
        what: 'image',
        value: image,
      });
      expect(parseRunToHub(line({ type: 'answer', request: 2, what: 'image', value: null }))).toMatchObject({
        value: null,
      });
      expect(
        parseRunToHub(line({ type: 'answer', request: 2, what: 'image', value: { ...image, mime: 'text/html' } })),
      ).toBeNull();
      expect(
        parseRunToHub(line({ type: 'answer', request: 2, what: 'image', value: { ...image, data: '<svg>' } })),
      ).toBeNull();
      expect(parseRunToHub(line({ type: 'answer', request: 2, what: 'aria', value: null }))).toBeNull();
      expect(parseRunToHub(line({ type: 'answer', request: 0, what: 'image', value: null }))).toBeNull();
    });

    test('reads whether an intent started in the test’s window, and refuses an answer without both fields', () => {
      const started = { type: 'answer', request: 3, what: 'pick', value: { ok: true, message: 'Pick an element.' } };
      expect(parseRunToHub(line(started))).toEqual(started);
      expect(
        parseRunToHub(line({ ...started, what: 'record', value: { ok: false, message: 'x'.repeat(600) } })),
      ).toEqual({ ...started, what: 'record', value: { ok: false, message: 'x'.repeat(500) } });
      for (const value of [null, { ok: true }, { ok: 'yes', message: '' }, { message: 'x' }]) {
        expect(parseRunToHub(line({ ...started, value })), JSON.stringify(value)).toBeNull();
      }
    });

    test('reads what an input showed that the frames do not carry, and leaves out one it cannot read', () => {
      const played = { type: 'answer', request: 5, what: 'input', value: { ok: true, message: 'Played.' } };
      const pointer = { kind: 'pointer', cursor: 'pointer', title: 'Opens the help' };
      expect(parseRunToHub(line({ ...played, value: { ...played.value, overlay: pointer } }))).toEqual({
        ...played,
        value: { ...played.value, overlay: pointer },
      });
      const menu = { kind: 'menu', x: 4, y: 8, back: true, forward: false };
      expect(
        parseRunToHub(line({ ...played, what: 'assist-input', value: { ...played.value, overlay: menu } })),
      ).toEqual({ ...played, what: 'assist-input', value: { ...played.value, overlay: menu } });
      expect(
        parseRunToHub(line({ ...played, value: { ...played.value, overlay: { kind: 'pointer', cursor: 'url(x)' } } })),
      ).toEqual(played);
    });

    test('reads the responses a test kept, each field checked, and refuses a list it cannot read whole', () => {
      const kept = {
        id: 3,
        method: 'POST',
        url: 'https://shop.test/api/cart?id=4',
        status: 201,
        type: 'application/json',
        size: 812,
        time: 1450,
      } satisfies KeptRequest;
      const listed = {
        type: 'answer',
        request: 4,
        what: 'requests',
        value: { ok: true, message: 'The test kept 1 response.', requests: [kept] },
      } satisfies RunToHub;
      expect(parseRunToHub(line(listed))).toEqual(listed);
      expect(
        parseRunToHub(line({ ...listed, value: { ...listed.value, requests: [{ ...kept, method: 'post' }] } })),
      ).toMatchObject({ value: { requests: [{ method: 'POST' }] } });
      // A body that said no size is listed without one.
      const chunked = { ...listed, value: { ...listed.value, requests: [{ ...kept, size: null }] } };
      expect(parseRunToHub(line(chunked))).toEqual(chunked);
      expect(parseRunToHub(line({ ...listed, value: { ok: false, message: 'gone', requests: [] } }))).toMatchObject({
        value: { ok: false, requests: [] },
      });
      for (const broken of [
        { ...kept, id: 0 },
        { ...kept, method: 'GE T' },
        { ...kept, url: '' },
        { ...kept, url: 'https://a.test/\nb' },
        { ...kept, status: 99 },
        { ...kept, status: 600 },
        { ...kept, type: 'application/json; charset=utf-8' },
        { ...kept, size: MAX_KEPT_BODY + 1 },
        { ...kept, size: -1 },
        { ...kept, time: -1 },
      ]) {
        expect(
          parseRunToHub(line({ ...listed, value: { ...listed.value, requests: [kept, broken] } })),
          JSON.stringify(broken),
        ).toBeNull();
      }
      const many = Array.from({ length: MAX_KEPT_RESPONSES + 1 }, (_, i) => ({ ...kept, id: i + 1 }));
      expect(parseRunToHub(line({ ...listed, value: { ...listed.value, requests: many } }))).toBeNull();
      expect(parseRunToHub(line({ ...listed, value: { ok: true, message: 'x' } }))).toBeNull();
    });

    test('reads the one response to mock with its body, or none, and refuses a body past the cap', () => {
      const response = {
        method: 'GET',
        url: 'https://shop.test/api/cart',
        status: 200,
        type: 'application/json',
        body: '{"items":[]}',
      } satisfies KeptResponse;
      const mock = {
        type: 'answer',
        request: 5,
        what: 'mock',
        value: { ok: true, message: 'The response.', response },
      } satisfies RunToHub;
      expect(parseRunToHub(line(mock))).toEqual(mock);
      expect(
        parseRunToHub(
          line({ ...mock, value: { ok: false, message: 'The test kept no such response.', response: null } }),
        ),
      ).toMatchObject({ value: { ok: false, response: null } });
      for (const broken of [
        { ...response, body: 'x'.repeat(MAX_KEPT_BODY + 1) },
        { ...response, body: null },
        { ...response, status: 0 },
        { ...response, url: 'a\rb' },
      ]) {
        expect(parseRunToHub(line({ ...mock, value: { ...mock.value, response: broken } }))).toBeNull();
      }
      expect(parseRunToHub(line({ ...mock, value: { ok: true, message: 'x' } }))).toBeNull();
    });

    test('reads a locator’s count, or none, whether it was outlined, and a region picked with its ARIA snapshot', () => {
      const counted = {
        type: 'answer',
        request: 6,
        what: 'locator',
        value: { ok: true, message: '2 elements match.', count: 2 },
      } satisfies RunToHub;
      expect(parseRunToHub(line(counted))).toEqual(counted);
      expect(
        parseRunToHub(line({ ...counted, value: { ok: false, message: 'It does not parse.', count: null } })),
      ).toMatchObject({ value: { count: null } });
      expect(parseRunToHub(line({ ...counted, value: { ok: true, message: '', count: -1 } }))).toBeNull();
      expect(parseRunToHub(line({ ...counted, value: { ok: true, message: '' } }))).toBeNull();
      // Whether the matches were outlined: a reporter that does not say leaves it out.
      const outlined = { ...counted, value: { ...counted.value, outlined: true } } satisfies RunToHub;
      expect(parseRunToHub(line(outlined))).toEqual(outlined);
      expect(parseRunToHub(line({ ...counted, value: { ...counted.value, outlined: 'yes' } }))).toBeNull();

      const region = {
        type: 'region',
        stop: 2,
        locator: "getByRole('region', { name: 'Order summary' })",
        snapshot: '- heading "Order summary" [level=2]\n- text: Total €72.00',
      } satisfies RunToHub;
      expect(parseRunToHub(line(region))).toEqual(region);
      // Why the region picked brought no snapshot.
      const refused = { type: 'region', stop: 2, refused: "getByRole('list') finds 3 elements." } satisfies RunToHub;
      expect(parseRunToHub(line(refused))).toEqual(refused);
      expect(parseRunToHub(line({ ...refused, refused: 'x'.repeat(600) }))).toEqual({
        ...refused,
        refused: 'x'.repeat(500),
      });
      expect(parseRunToHub(line({ ...refused, refused: ' ' }))).toBeNull();
      expect(parseRunToHub(line({ ...refused, stop: 0 }))).toBeNull();
      for (const broken of [
        { ...region, stop: 0 },
        { ...region, locator: '' },
        { ...region, locator: "getByRole('a')\n.click()" },
        { ...region, locator: 'x'.repeat(1001) },
        { ...region, snapshot: '  ' },
        { ...region, snapshot: 'x'.repeat(MAX_REGION_SNAPSHOT + 1) },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken).slice(0, 80)).toBeNull();
      }
    });

    test('reads a notice, cut short, and ignores what it does not know', () => {
      expect(parseRunToHub(line({ type: 'notice', message: 'x'.repeat(600) }))).toEqual({
        type: 'notice',
        message: 'x'.repeat(500),
      });
      expect(parseRunToHub(line({ type: 'notice' }))).toBeNull();
      expect(parseRunToHub(line({ type: 'attach', token: 'x' }))).toBeNull();
      expect(parseRunToHub(line({ type: 'frame' }))).toBeNull();
      expect(parseRunToHub(line({ type: 'view', stop: 1 }))).toBeNull();
      expect(parseRunToHub('not json')).toBeNull();
      expect(parseRunToHub('[]')).toBeNull();
    });
  });

  describe('what the editor service sends', () => {
    test('reads the stops it shows, answering a worker that listed the ones it holds', () => {
      expect(parseHubToRun(line({ type: 'attached', holds: ['failure'] }))).toEqual({
        type: 'attached',
        holds: ['failure'],
      });
      expect(parseHubToRun(line({ type: 'attached', holds: ['failure', 'dance'] }))).toEqual({
        type: 'attached',
        holds: ['failure'],
      });
      expect(parseHubToRun(line({ type: 'attached', holds: [] }))).toEqual({ type: 'attached', holds: [] });
      expect(parseHubToRun(line({ type: 'attached' }))).toBeNull();
      expect(parseHubToRun(line({ type: 'attached', holds: 'failure' }))).toBeNull();
    });

    test('reads what the worker’s lines call the service, leaving out a name it could not print', () => {
      expect(parseHubToRun(line({ type: 'attached', holds: ['failure'], host: 'the desktop app' }))).toEqual({
        type: 'attached',
        holds: ['failure'],
        host: 'the desktop app',
      });
      for (const host of ['', 7, 'the\neditor', '\u001b[31mred', 'a'.repeat(65), ' leading space']) {
        expect(parseHubToRun(line({ type: 'attached', holds: [], host }))).toEqual({ type: 'attached', holds: [] });
      }
    });

    test('reads the breakpoints, all of them or none', () => {
      const breakpoints = {
        type: 'breakpoints',
        places: [
          { file: 'tests/a.spec.ts', line: 4 },
          { file: 'tests/pages/b.page.ts', line: 9, column: 3 },
        ],
      } satisfies HubToRun;
      expect(parseHubToRun(line(breakpoints))).toEqual(breakpoints);
      expect(parseHubToRun(line({ type: 'breakpoints', places: [] }))).toEqual({ type: 'breakpoints', places: [] });
      expect(
        parseHubToRun(line({ type: 'breakpoints', places: [...breakpoints.places, { file: 'c.ts' }] })),
      ).toBeNull();
      expect(parseHubToRun(line({ type: 'breakpoints' }))).toBeNull();
    });

    test('reads the controls, each answering a stop but Pause', () => {
      expect(parseHubToRun(line({ type: 'control', action: 'pause' }))).toEqual({ type: 'control', action: 'pause' });
      for (const action of ['step', 'resume', 'finish', 'end'] as const) {
        expect(parseHubToRun(line({ type: 'control', action, stop: 2 }))).toEqual({ type: 'control', action, stop: 2 });
        expect(parseHubToRun(line({ type: 'control', action }))).toBeNull();
      }
      expect(parseHubToRun(line({ type: 'run-to', stop: 2, place: { file: 'tests/a.spec.ts', line: 7 } }))).toEqual({
        type: 'run-to',
        stop: 2,
        place: { file: 'tests/a.spec.ts', line: 7 },
      });
      expect(parseHubToRun(line({ type: 'run-to', stop: 2, place: { file: 'tests/a.spec.ts' } }))).toBeNull();
      expect(parseHubToRun(line({ type: 'control', action: 7 }))).toBeNull();
    });

    test('reads a request for an image of the stopped page', () => {
      expect(parseHubToRun(line({ type: 'request', request: 4, what: 'image' }))).toEqual({
        type: 'request',
        request: 4,
        what: 'image',
      });
      expect(parseHubToRun(line({ type: 'request', request: 0, what: 'image' }))).toBeNull();
    });

    test('reads a request to start an intent or to answer a query at a stop, which names that stop', () => {
      for (const what of ['pick', 'record', 'assert', 'assert-region', 'requests'] as const) {
        expect(parseHubToRun(line({ type: 'request', request: 6, what, stop: 2 }))).toEqual({
          type: 'request',
          request: 6,
          what,
          stop: 2,
        });
        expect(parseHubToRun(line({ type: 'request', request: 6, what }))).toBeNull();
        expect(parseHubToRun(line({ type: 'request', request: 6, what, stop: 0 }))).toBeNull();
      }
      expect(parseHubToRun(line({ type: 'request', request: 7, what: 'mock', stop: 2, id: 4 }))).toEqual({
        type: 'request',
        request: 7,
        what: 'mock',
        stop: 2,
        id: 4,
      });
      expect(parseHubToRun(line({ type: 'request', request: 7, what: 'mock', stop: 2 }))).toBeNull();
      expect(parseHubToRun(line({ type: 'request', request: 7, what: 'mock', stop: 2, id: 0 }))).toBeNull();
      const locator = { type: 'request', request: 8, what: 'locator', stop: 2, locator: "getByText('Pay')" };
      expect(parseHubToRun(line(locator))).toEqual(locator);
      expect(parseHubToRun(line({ ...locator, locator: null }))).toEqual({ ...locator, locator: null });
      expect(parseHubToRun(line({ ...locator, locator: undefined }))).toBeNull();
      expect(parseHubToRun(line({ ...locator, locator: '' }))).toBeNull();
      expect(parseHubToRun(line({ ...locator, locator: "getByText('a')\ngetByText('b')" }))).toBeNull();
    });

    test('names what a newer service sends that this version does not know, and refuses what is malformed', () => {
      expect(parseHubToRun(line({ type: 'control', action: 'stop', stop: 2 }))).toEqual({
        type: 'unknown',
        what: 'control stop',
      });
      expect(parseHubToRun(line({ type: 'request', request: 5, what: 'aria' }))).toEqual({
        type: 'unknown',
        what: 'request aria',
      });
      expect(parseHubToRun(line({ type: 'frame-on' }))).toEqual({ type: 'unknown', what: 'frame-on' });
      expect(parseHubToRun(line({ type: '' }))).toBeNull();
      expect(parseHubToRun(line({ kind: 'control' }))).toBeNull();
      expect(parseHubToRun('{')).toBeNull();
    });
  });

  describe('what an agent asks of a stopped page', () => {
    test('takes a snapshot to a depth, with or without its image, and refuses a depth out of range', () => {
      const asked = {
        type: 'request',
        request: 7,
        what: 'snapshot',
        stop: 2,
        depth: 3,
        image: true,
      } satisfies HubToRun;
      expect(parseHubToRun(line(asked))).toEqual(asked);
      expect(parseHubToRun(line({ ...asked, depth: null, image: false }))).toEqual({
        ...asked,
        depth: null,
        image: false,
      });
      for (const broken of [
        { ...asked, depth: 0 },
        { ...asked, depth: MAX_SNAPSHOT_DEPTH + 1 },
        { ...asked, depth: 2.5 },
        { ...asked, depth: undefined },
        { ...asked, image: 'yes' },
        { ...asked, stop: 0 },
      ]) {
        expect(parseHubToRun(line(broken)), JSON.stringify(broken)).toBeNull();
      }
    });

    test('reads a snapshot answered, the page’s address, title, snapshot and image, and refuses one too long', () => {
      const answer = {
        type: 'answer',
        request: 7,
        what: 'snapshot',
        value: {
          ok: true,
          message: 'The stopped page.',
          url: 'http://shop.test/cart',
          title: 'Cart',
          snapshot: '- button "Pay" [ref=e5]',
          cut: false,
          image: { mime: 'image/jpeg', data: '/9j/', width: 800, height: 600 },
        },
      } satisfies RunToHub;
      expect(parseRunToHub(line(answer))).toEqual(answer);
      const none = { ...answer, value: { ...answer.value, ok: false, snapshot: null, image: null } };
      expect(parseRunToHub(line(none))).toEqual(none);
      expect(parseRunToHub(line({ ...answer, value: { ...answer.value, title: 'x'.repeat(2000) } }))).toMatchObject({
        value: { title: 'x'.repeat(1000) },
      });
      for (const value of [
        { ...answer.value, snapshot: 'x'.repeat(MAX_AGENT_SNAPSHOT + 1) },
        { ...answer.value, url: 'http://a\nb' },
        { ...answer.value, cut: 'no' },
        { ...answer.value, image: { mime: 'image/png', data: '/9j/' } },
        { ...answer.value, image: undefined },
        { ...answer.value, message: undefined },
      ]) {
        expect(parseRunToHub(line({ ...answer, value })), JSON.stringify(value).slice(0, 80)).toBeNull();
      }
    });

    test('acts by a ref with a value only where the action takes one, and refuses any other action or key', () => {
      const act = (action: string, value: unknown) =>
        parseHubToRun(line({ type: 'request', request: 8, what: 'act', stop: 2, ref: 'e5', action, value }));
      expect(act('click', null)).toEqual({
        type: 'request',
        request: 8,
        what: 'act',
        stop: 2,
        ref: 'e5',
        action: 'click',
        value: null,
      });
      expect(act('fill', 'dev@example.com')).toMatchObject({ action: 'fill', value: 'dev@example.com' });
      expect(act('fill', '')).toMatchObject({ action: 'fill', value: '' });
      expect(act('press', 'Shift+Tab')).toMatchObject({ action: 'press', value: 'Shift+Tab' });
      expect(act('select', 'France')).toMatchObject({ action: 'select', value: 'France' });
      const values: Record<string, string | null> = { fill: 'x', press: 'Enter', select: 'x' };
      for (const action of RUN_ACT_ACTIONS) expect(act(action, values[action] ?? null), action).not.toBeNull();
      for (const [action, value] of [
        ['click', 'x'],
        ['check', 'x'],
        ['fill', 'x'.repeat(MAX_ACT_VALUE + 1)],
        ['fill', null],
        ['press', 'Hyper+Q'],
        ['press', 'Enter; rm -rf'],
        ['select', 'a\nb'],
        ['evaluate', '1'],
        ['dblclick', null],
      ] as const) {
        expect(act(action, value), `${action} ${String(value).slice(0, 20)}`).toBeNull();
      }
      for (const ref of ['', 'e', '5', 'e5 ', 'f1', 'f1e2x', 'button', 'e1234567890']) {
        expect(isSnapshotRef(ref), ref).toBe(false);
      }
      expect(isSnapshotRef('f12e340')).toBe(true);
    });

    test('reads an element’s ranked locators, and never a password field’s value', () => {
      const element = {
        tagName: 'button',
        role: 'button',
        name: 'Pay',
        testId: 'pay',
        text: 'Pay',
        textCut: false,
        value: null,
        valueCut: false,
        checked: null,
        secret: false,
      };
      const answer = {
        type: 'answer',
        request: 9,
        what: 'ref-locator',
        value: {
          ok: true,
          message: '2 locators.',
          element,
          locators: [
            { locator: "getByTestId('pay')", method: 'getByTestId', score: 100, unique: true },
            { locator: "getByRole('button', { name: 'Pay' })", method: 'getByRole', score: 90, unique: false },
          ],
        },
      } satisfies RunToHub;
      expect(parseRunToHub(line(answer))).toEqual(answer);
      expect(parseRunToHub(line({ ...answer, what: 'act' }))).toEqual({ ...answer, what: 'act' });
      // An action the page did not answer in time may still be played: said so, on a refusal alone.
      const late = { ok: false, message: 'Late.', element: null, locators: [], late: true };
      expect(parseRunToHub(line({ ...answer, what: 'act', value: late }))).toMatchObject({ value: { late: true } });
      expect(parseRunToHub(line({ ...answer, what: 'act', value: { ...answer.value, late: true } }))).toEqual({
        ...answer,
        what: 'act',
      });
      expect(parseRunToHub(line({ ...answer, value: late }))).not.toHaveProperty('value.late');
      const secret = { ...element, tagName: 'input', role: 'textbox', value: 'hunter2', secret: true };
      expect(parseRunToHub(line({ ...answer, value: { ...answer.value, element: secret } }))).toMatchObject({
        value: { element: { value: null, valueCut: false, secret: true } },
      });
      // A text or a value longer than this side reads is cut, and says so; one the worker cut says so too.
      const long = { ...element, text: 'a'.repeat(MAX_ELEMENT_TEXT + 5), value: 'b'.repeat(MAX_ACT_VALUE + 5) };
      expect(parseRunToHub(line({ ...answer, value: { ...answer.value, element: long } }))).toMatchObject({
        value: {
          element: {
            text: 'a'.repeat(MAX_ELEMENT_TEXT),
            textCut: true,
            value: 'b'.repeat(MAX_ACT_VALUE),
            valueCut: true,
          },
        },
      });
      const cut = { ...element, textCut: true };
      expect(parseRunToHub(line({ ...answer, value: { ...answer.value, element: cut } }))).toMatchObject({
        value: { element: { textCut: true } },
      });
      for (const value of [
        { ...answer.value, element: { ...element, tagName: 'a b' } },
        { ...answer.value, element: { ...element, checked: 'yes' } },
        { ...answer.value, element: { ...element, secret: undefined } },
        { ...answer.value, locators: [{ locator: 'a\nb', method: 'locator', score: 1, unique: true }] },
        { ...answer.value, locators: Array(17).fill(answer.value.locators[0]) },
        { ...answer.value, locators: undefined },
      ]) {
        expect(parseRunToHub(line({ ...answer, value })), JSON.stringify(value).slice(0, 80)).toBeNull();
      }
    });

    test('binds and unbinds the browser at a stop, and reads the name and endpoint it was bound under', () => {
      const asked = { type: 'request', request: 10, what: 'bind', stop: 2, on: true } satisfies HubToRun;
      expect(parseHubToRun(line(asked))).toEqual(asked);
      expect(parseHubToRun(line({ ...asked, on: 'yes' }))).toBeNull();
      const bound = {
        type: 'answer',
        request: 10,
        what: 'bind',
        value: { ok: true, message: 'Bound.', name: 'piwi-ed-1-w0', endpoint: '/tmp/pw/browser.sock' },
      } satisfies RunToHub;
      expect(parseRunToHub(line(bound))).toEqual(bound);
      const unbound = { ...bound, value: { ok: true, message: 'Unbound.', name: null, endpoint: null } };
      expect(parseRunToHub(line(unbound))).toEqual(unbound);
      expect(parseRunToHub(line({ ...bound, value: { ...bound.value, name: 'a b' } }))).toBeNull();
    });

    test('turns the events on and off, and reads each event, its texts cut short', () => {
      expect(parseHubToRun(line({ type: 'events', on: true }))).toEqual({ type: 'events', on: true });
      expect(parseHubToRun(line({ type: 'events', on: 1 }))).toBeNull();
      const event = (e: unknown) => parseRunToHub(line({ type: 'event', event: e }));
      const call = {
        kind: 'call',
        title: 'locator.click',
        place: { file: 'tests/cart.spec.ts', line: 4, column: 9 },
        ok: false,
        error: 'Timeout 5000ms exceeded.',
        ms: 5003.4,
      };
      expect(event(call)).toEqual({ type: 'event', event: { ...call, ms: 5003 } });
      expect(event({ ...call, place: null, error: null })).toMatchObject({ event: { place: null, error: null } });
      expect(event({ kind: 'navigation', url: 'http://shop.test/' })).toEqual({
        type: 'event',
        event: { kind: 'navigation', url: 'http://shop.test/' },
      });
      expect(event({ kind: 'console', level: 'error', text: 'x'.repeat(5000) })).toMatchObject({
        event: { text: 'x'.repeat(MAX_RUN_EVENT_TEXT) },
      });
      expect(event({ kind: 'page-error', text: 'boom' })).toMatchObject({ event: { kind: 'page-error' } });
      expect(
        event({ kind: 'request-failed', method: 'get', url: 'http://shop.test/api', status: 500, failure: null }),
      ).toMatchObject({ event: { method: 'GET', status: 500 } });
      expect(event({ kind: 'dropped', count: 3 })).toMatchObject({ event: { count: 3 } });
      for (const broken of [
        { ...call, title: '' },
        { ...call, ms: -1 },
        { ...call, place: { file: '', line: 1 } },
        { kind: 'console', level: 'info', text: 'x' },
        { kind: 'navigation', url: 'a\nb' },
        { kind: 'request-failed', method: 'GET', url: 'http://a', status: 99, failure: null },
        { kind: 'dropped', count: 0 },
        { kind: 'evaluate', code: '1' },
      ]) {
        expect(event(broken), JSON.stringify(broken)).toBeNull();
      }
    });
  });

  describe('Share live', () => {
    test('turns the sharing on and off', () => {
      expect(parseHubToRun(line({ type: 'share', on: true }))).toEqual({ type: 'share', on: true });
      expect(parseHubToRun(line({ type: 'share', on: false }))).toEqual({ type: 'share', on: false });
      expect(parseHubToRun(line({ type: 'share', on: 'yes' }))).toBeNull();
      expect(parseHubToRun(line({ type: 'share' }))).toBeNull();
    });

    test('reads how a worker stands, its sentence cut short, and refuses a page that is no web address', () => {
      const live = {
        type: 'live',
        can: true,
        on: true,
        viewers: 2,
        page: 'https://piwi.example.com/test-runs/42',
        why: null,
      } satisfies RunToHub;
      expect(parseRunToHub(line(live))).toEqual(live);
      expect(parseRunToHub(line({ ...live, can: false, on: false, page: null, why: 'x'.repeat(900) }))).toEqual({
        ...live,
        can: false,
        on: false,
        page: null,
        why: 'x'.repeat(MAX_LIVE_WHY),
      });
      expect(parseRunToHub(line({ ...live, why: '  ' }))).toMatchObject({ why: null });
      for (const broken of [
        { ...live, can: 1 },
        { ...live, on: undefined },
        { ...live, viewers: -1 },
        { ...live, viewers: 1.5 },
        { ...live, page: 'javascript:alert(1)' },
        { ...live, page: 'https://user:pass@piwi.example.com/test-runs/42' },
        { ...live, page: undefined },
        { ...live, why: 3 },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken)).toBeNull();
      }
    });
  });

  describe('what the run’s own process sends', () => {
    const begin = {
      type: 'run-begin',
      token: 't'.repeat(32),
      ref: 'terminal-41-1730000000000',
      cwd: '/work/shop',
      pid: 41,
      playwright: '1.64.1',
      reporter: '0.70.0',
      total: 9,
      workers: 2,
      shard: { current: 1, total: 3 },
    } as const;

    test('reads its begin, and refuses one without a ref, a folder, a count or a shard it can read', () => {
      expect(parseRunMainToHub(line(begin))).toEqual(begin);
      expect(parseRunMainToHub(line({ ...begin, shard: null }))).toEqual({ ...begin, shard: null });
      expect(parseRunMainToHub(line({ ...begin, playwright: 3 }))).toEqual({ ...begin, playwright: '' });
      for (const broken of [
        { ...begin, ref: 'a ref' },
        { ...begin, cwd: '' },
        { ...begin, total: -1 },
        { ...begin, workers: 0 },
        { ...begin, shard: { current: 4, total: 3 } },
        { ...begin, shard: 'one' },
        { ...begin, token: 7 },
      ]) {
        expect(parseRunMainToHub(line(broken)), JSON.stringify(broken)).toBeNull();
      }
      // A worker's reader takes none of them, nor the run's reader a worker's attach.
      expect(parseRunToHub(line(begin))).toBeNull();
      expect(parseRunMainToHub(line({ type: 'run-attach' }))).toBeNull();
    });

    test('reads the CPU of a Chromium a worker connected to, and refuses one it cannot read', () => {
      const cost = { type: 'browser-cost', server: 'localhost:3000', pid: 7, cpu: 0.42 } as const;
      expect(parseRunToHub(line(cost))).toEqual(cost);
      for (const broken of [
        { ...cost, server: '' },
        { ...cost, server: 'h'.repeat(MAX_BROWSER_SERVER + 1) },
        { ...cost, pid: -1 },
        { ...cost, pid: 1.5 },
        { ...cost, cpu: -0.1 },
        { ...cost, cpu: 5000 },
        { ...cost, cpu: '1' },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken)).toBeNull();
      }
      // The run's reader takes none of it.
      expect(parseRunMainToHub(line(cost))).toBeNull();
    });

    test('reads what each worker costs, and refuses a cost it cannot read', () => {
      const cost = {
        type: 'run-cost',
        memory: 'pss',
        workers: [
          { pid: 41, cpu: 0.75, memoryBytes: 300_000_000 },
          { pid: 42, cpu: 0, memoryBytes: null },
        ],
      } as const;
      expect(parseRunMainToHub(line(cost))).toEqual(cost);
      expect(parseRunMainToHub(line({ ...cost, memory: null, workers: [] }))).toEqual({
        ...cost,
        memory: null,
        workers: [],
      });
      for (const broken of [
        { ...cost, memory: 'vsz' },
        { ...cost, workers: 'all' },
        { ...cost, workers: [{ pid: -1, cpu: 1, memoryBytes: 1 }] },
        { ...cost, workers: [{ pid: 1, cpu: -0.5, memoryBytes: 1 }] },
        { ...cost, workers: [{ pid: 1, cpu: 1, memoryBytes: 1.5 }] },
        { ...cost, workers: Array.from({ length: 257 }, (_, pid) => ({ pid, cpu: 0, memoryBytes: null })) },
      ]) {
        expect(parseRunMainToHub(line(broken)), JSON.stringify(broken).slice(0, 80)).toBeNull();
      }
    });

    test('reads its counts, none above what ended', () => {
      const progress = { type: 'run-progress', done: 4, failed: 1, flaky: 1, skipped: 1 };
      expect(parseRunMainToHub(line(progress))).toEqual(progress);
      expect(parseRunMainToHub(line({ ...progress, failed: 3 }))).toBeNull();
      expect(parseRunMainToHub(line({ ...progress, done: 1.5 }))).toBeNull();
    });

    test('reads how many of the skipped were ended at a stop, and leaves out a count it cannot read', () => {
      const progress = { type: 'run-progress', done: 4, failed: 0, flaky: 0, skipped: 2 };
      expect(parseRunMainToHub(line({ ...progress, endedAtStop: 1 }))).toEqual({ ...progress, endedAtStop: 1 });
      expect(parseRunMainToHub(line({ ...progress, endedAtStop: 0 }))).toEqual({ ...progress, endedAtStop: 0 });
      // More than the skipped, or no count: the counts stand without it.
      for (const wrong of [3, -1, 1.5, '1', null]) {
        expect(parseRunMainToHub(line({ ...progress, endedAtStop: wrong })), String(wrong)).toEqual(progress);
      }
      const end = { ...progress, type: 'run-end', status: 'passed', failure: null, endedAtStop: 2 };
      expect(parseRunMainToHub(line(end))).toEqual(end);
    });

    test('names the skip of a test ended at a stop as results already stored read it', () => {
      expect(ENDED_AT_STOP_REASON).toBe('Ended from Piwi');
      expect(endedAtStopIn([{ type: 'skip', description: 'Ended from Piwi' }])).toBe(true);
      expect(
        endedAtStopIn([
          { type: 'tag', description: '@cart' },
          { type: 'skip', description: 'Ended from Piwi' },
        ]),
      ).toBe(true);
      expect(endedAtStopIn([{ type: 'skip', description: 'not ready' }])).toBe(false);
      expect(endedAtStopIn([{ type: 'fixme', description: 'Ended from Piwi' }])).toBe(false);
      expect(endedAtStopIn([{ type: 'skip' }])).toBe(false);
      expect(endedAtStopIn(null)).toBe(false);
    });

    test('reads how the run ended, a status of a newer Playwright as other, its failure cut short', () => {
      const end = {
        type: 'run-end',
        status: 'failed',
        failure: { title: 'cart › adds a mug', error: 'expect(locator).toBeVisible() failed' },
        done: 9,
        failed: 1,
        flaky: 0,
        skipped: 0,
      };
      expect(parseRunMainToHub(line(end))).toEqual(end);
      expect(parseRunMainToHub(line({ ...end, status: 'crashed' }))).toMatchObject({ status: 'other' });
      expect(parseRunMainToHub(line({ ...end, failure: null }))).toMatchObject({ failure: null });
      expect(parseRunMainToHub(line({ ...end, failure: { title: 'x'.repeat(900), error: null } }))).toMatchObject({
        failure: { title: 'x'.repeat(500), error: null },
      });
      expect(parseRunMainToHub(line({ ...end, failure: { title: ' ', error: null } }))).toBeNull();
      expect(parseRunMainToHub(line({ ...end, status: 4 }))).toBeNull();
    });
  });

  describe('the lane view', () => {
    test('reads the action that runs in the test’s window at a stop, and its end', () => {
      for (const what of ['pick', 'assert', 'assert-region'] as const) {
        expect(parseRunToHub(line({ type: 'acting', stop: 3, what }))).toEqual({ type: 'acting', stop: 3, what });
      }
      expect(parseRunToHub(line({ type: 'acting', stop: 3, what: null }))).toEqual({
        type: 'acting',
        stop: 3,
        what: null,
      });
      // A recording takes no Escape of its own: it records it.
      for (const wrong of [{ what: 'record' }, { what: 'dance' }, { what: undefined }, { stop: 0 }, { stop: '3' }]) {
        expect(parseRunToHub(line({ type: 'acting', stop: 3, what: 'pick', ...wrong }))).toBeNull();
      }
    });

    test('reads the call a pausing worker waits in, and End the test there', () => {
      const waiting = {
        type: 'waiting',
        title: "Click getByRole('button', { name: 'Pay' })",
        place: { file: 'tests/pages/checkout.page.ts', line: 12, column: 5 },
        ms: 4200,
        endable: true,
      } satisfies RunToHub;
      expect(parseRunToHub(line(waiting))).toEqual(waiting);
      expect(parseRunToHub(line({ ...waiting, place: null }))).toEqual({ ...waiting, place: null });
      expect(parseRunToHub(line({ ...waiting, ms: null }))).toEqual({ ...waiting, ms: null });
      expect(parseRunToHub(line({ ...waiting, title: 'x'.repeat(MAX_WAITING_TITLE + 10) }))).toMatchObject({
        title: 'x'.repeat(MAX_WAITING_TITLE),
      });
      for (const wrong of [{ title: '' }, { ms: -1 }, { endable: 'yes' }, { place: { file: '', line: 0 } }]) {
        expect(parseRunToHub(line({ ...waiting, ...wrong }))).toBeNull();
      }
      // Once it waits in no call, a null title, whatever else the line says.
      expect(parseRunToHub(line({ ...waiting, title: null }))).toEqual({
        type: 'waiting',
        title: null,
        place: null,
        ms: null,
        endable: false,
      });
      // End the test names the test the call was waited in.
      expect(parseHubToRun(line({ type: 'control', action: 'give-up', testId: 't1' }))).toEqual({
        type: 'control',
        action: 'give-up',
        testId: 't1',
      });
      expect(parseHubToRun(line({ type: 'control', action: 'give-up' }))).toBeNull();
      expect(parseHubToRun(line({ type: 'control', action: 'give-up', testId: '' }))).toBeNull();
    });

    test('reads where a call of the running test begins, and the ask for it', () => {
      const position = {
        type: 'position',
        testId: 'id-adds a mug',
        title: "Click getByRole('button', { name: 'Add' })",
        place: { file: 'tests/pages/cart.page.ts', line: 12, column: 5 },
      } satisfies RunToHub;
      expect(parseRunToHub(line(position))).toEqual(position);
      const noColumn = { ...position, place: { file: 'tests/cart.spec.ts', line: 4 } };
      expect(parseRunToHub(line(noColumn))).toEqual(noColumn);
      expect(parseRunToHub(line({ ...position, title: 'x'.repeat(MAX_POSITION_TITLE + 10) }))).toMatchObject({
        title: 'x'.repeat(MAX_POSITION_TITLE),
      });
      for (const wrong of [
        { testId: '' },
        { testId: 4 },
        { testId: 'x'.repeat(257) },
        { title: '' },
        { place: null },
        { place: { file: '', line: 3 } },
        { place: { file: 'tests/cart.spec.ts', line: 0 } },
      ]) {
        expect(parseRunToHub(line({ ...position, ...wrong }))).toBeNull();
      }
      expect(parseHubToRun(line({ type: 'positions', on: true }))).toEqual({ type: 'positions', on: true });
      expect(parseHubToRun(line({ type: 'positions', on: false }))).toEqual({ type: 'positions', on: false });
      expect(parseHubToRun(line({ type: 'positions', on: 'yes' }))).toBeNull();
      expect(POSITIONS_PER_SECOND).toBe(4);
    });

    test('reads Show the browser at a stop, and its answer', () => {
      const asked = { type: 'request', request: 7, what: 'front', stop: 2 } satisfies HubToRun;
      expect(parseHubToRun(line(asked))).toEqual(asked);
      expect(parseHubToRun(line({ ...asked, stop: 0 }))).toBeNull();
      const answered = {
        type: 'answer',
        request: 7,
        what: 'front',
        value: { ok: true, message: "The test's window is in front." },
      } satisfies RunToHub;
      expect(parseRunToHub(line(answered))).toEqual(answered);
      expect(parseRunToHub(line({ ...answered, value: { ok: 'yes' } }))).toBeNull();
    });

    test('reads what a worker does beyond its takes, those this side knows, as none from an older reporter', () => {
      const attach = {
        type: 'run-attach',
        token: 't'.repeat(32),
        ref: 'ed-0a1b2c3d',
        cwd: '/work/shop',
        workerIndex: 2,
        parallelIndex: 1,
        pid: 4242,
        playwright: '1.64.1',
        reporter: '0.70.0',
        takes: ['view'],
        features: ['view-lane'],
      } satisfies RunToHub;
      expect(parseRunToHub(line(attach))).toEqual(attach);
      expect(RUN_FEATURES).toEqual([
        'view-lane',
        'give-up',
        'front',
        'layers',
        'trace',
        'positions',
        'bytes',
        'pages',
        'pace',
        'assist',
        'person',
      ]);
      expect(parseRunToHub(line({ ...attach, features: ['fly', 'view-lane'] }))).toMatchObject({
        features: ['view-lane'],
      });
      expect(parseRunToHub(line({ ...attach, features: 'view-lane' }))).not.toHaveProperty('features');
      expect(parseRunToHub(line({ ...attach, features: Array(65).fill('view-lane') }))).toMatchObject({
        features: [],
      });
    });

    test('reads a request for the running attempt’s trace, which names no stop, and its answer', () => {
      const asked = { type: 'request', request: 9, what: 'trace' } satisfies HubToRun;
      expect(parseHubToRun(line(asked))).toEqual(asked);
      expect(parseHubToRun(line({ ...asked, stop: 3 }))).toEqual(asked);
      expect(parseHubToRun(line({ ...asked, request: 0 }))).toBeNull();
      const file = '/work/shop/test-results/.playwright-artifacts-1/traces/a1b2-c3.trace';
      const answered = {
        type: 'answer',
        request: 9,
        what: 'trace',
        value: { ok: true, message: 'The trace grows there.', file },
      } satisfies RunToHub;
      expect(parseRunToHub(line(answered))).toEqual(answered);
      const refused = {
        type: 'answer',
        request: 9,
        what: 'trace',
        value: { ok: false, message: 'No test runs on this worker now.' },
      } satisfies RunToHub;
      expect(parseRunToHub(line(refused))).toEqual(refused);
      // A refusal carries no file, whatever the line says.
      expect(parseRunToHub(line({ ...refused, value: { ...refused.value, file } }))).toEqual(refused);
      expect(parseRunToHub(line({ ...answered, value: { ...answered.value, message: 'x'.repeat(600) } }))).toEqual({
        ...answered,
        value: { ...answered.value, message: 'x'.repeat(500) },
      });
      for (const wrong of [
        { ok: true, message: 'Here.' },
        { ok: true, message: 'Here.', file: '' },
        { ok: true, message: 'Here.', file: 4 },
        { ok: true, message: 'Here.', file: '/a\0b.trace' },
        { ok: true, message: 'Here.', file: `/${'x'.repeat(4096)}.trace` },
        { ok: 'yes', message: 'Here.', file },
        { ok: true, file },
        null,
      ]) {
        expect(parseRunToHub(line({ ...answered, value: wrong })), JSON.stringify(wrong)?.slice(0, 80)).toBeNull();
      }
    });

    test('reads a request to turn the lane view on or off, which names no stop', () => {
      for (const on of [true, false]) {
        const asked = { type: 'request', request: 7, what: 'view-lane', on } satisfies HubToRun;
        expect(parseHubToRun(line(asked))).toEqual(asked);
      }
      expect(parseHubToRun(line({ type: 'request', request: 7, what: 'view-lane' }))).toBeNull();
      expect(parseHubToRun(line({ type: 'request', request: 0, what: 'view-lane', on: true }))).toBeNull();
      const answer = { type: 'answer', request: 7, what: 'view-lane', value: { ok: true, message: 'On.' } };
      expect(parseRunToHub(line(answer))).toEqual(answer);
    });

    test('reads a request to assist a running test and its input, which name the test and no stop', () => {
      for (const on of [true, false]) {
        const asked = { type: 'request', request: 8, what: 'assist', test: 'a1b2-c3', on } satisfies HubToRun;
        expect(parseHubToRun(line(asked))).toEqual(asked);
      }
      const events: ViewInput[] = [{ type: 'mouse', action: 'click', x: 10, y: 20, button: 'left', clickCount: 1 }];
      const input = { type: 'request', request: 9, what: 'assist-input', test: 'a1b2-c3', events } satisfies HubToRun;
      expect(parseHubToRun(line(input))).toEqual(input);
      for (const wrong of [
        { type: 'request', request: 8, what: 'assist', test: 'a1b2-c3' },
        { type: 'request', request: 8, what: 'assist', test: '', on: true },
        { type: 'request', request: 8, what: 'assist', test: 'x'.repeat(257), on: true },
        { type: 'request', request: 9, what: 'assist-input', test: 'a1b2-c3', events: [{ type: 'code' }] },
        { type: 'request', request: 9, what: 'assist-input', events },
      ]) {
        expect(parseHubToRun(line(wrong)), JSON.stringify(wrong).slice(0, 80)).toBeNull();
      }
      for (const what of ['assist', 'assist-input'] as const) {
        const answer = { type: 'answer', request: 8, what, value: { ok: false, message: 'The test went on.' } };
        expect(parseRunToHub(line(answer))).toEqual(answer);
      }
    });

    test('reads a frame of the lane, of its test and of the stop it stands at, and why none goes', () => {
      const frame = {
        type: 'lane-frame',
        test: 'a1b2-c3',
        stop: null,
        width: 1280,
        height: 720,
        data: '/9j/4AAQ',
      } satisfies RunToHub;
      expect(parseRunToHub(line(frame))).toEqual(frame);
      expect(parseRunToHub(line({ ...frame, stop: 3 }))).toEqual({ ...frame, stop: 3 });
      for (const broken of [
        { ...frame, stop: 0 },
        { ...frame, stop: undefined },
        { ...frame, test: null },
        { ...frame, test: '' },
        { ...frame, test: 'x'.repeat(257) },
        { ...frame, width: 0 },
        { ...frame, data: 'not base64' },
        { ...frame, data: 'A'.repeat(MAX_VIEW_FRAME_BASE64 + 4) },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken).slice(0, 80)).toBeNull();
      }
      const refused = { type: 'lane-frame', test: null, stop: null, refused: 'No page.' } satisfies RunToHub;
      expect(parseRunToHub(line(refused))).toEqual(refused);
      expect(parseRunToHub(line({ ...refused, test: 'a1', stop: 2, refused: 'x'.repeat(600) }))).toEqual({
        ...refused,
        test: 'a1',
        stop: 2,
        refused: 'x'.repeat(500),
      });
      expect(parseRunToHub(line({ ...refused, refused: ' ' }))).toBeNull();
      expect(parseRunToHub(line({ ...refused, test: 4 }))).toBeNull();
    });
  });

  describe('the live view of a stopped page', () => {
    test('reads a frame of a stop, its viewport and its data, and refuses one too long or not base64', () => {
      const frame = { type: 'frame', stop: 2, width: 1280, height: 720, data: '/9j/4AAQ' } satisfies RunToHub;
      expect(parseRunToHub(line(frame))).toEqual(frame);
      expect(parseRunToHub(line({ ...frame, extra: 'x' }))).toEqual(frame);
      expect(parseRunToHub(line({ ...frame, data: 'A'.repeat(MAX_VIEW_FRAME_BASE64) }))).toMatchObject({ stop: 2 });
      for (const broken of [
        { ...frame, stop: 0 },
        { ...frame, width: 0 },
        { ...frame, height: 720.5 },
        { ...frame, width: '1280' },
        { ...frame, data: '' },
        { ...frame, data: 'not base64' },
        { ...frame, data: 'A'.repeat(MAX_VIEW_FRAME_BASE64 + 4) },
        { ...frame, data: undefined },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken).slice(0, 80)).toBeNull();
      }
    });

    test('reads why a view sends no frame of a stop, its sentence cut short', () => {
      const refused = {
        type: 'frame',
        stop: 2,
        refused: 'This page is too heavy for the live view.',
      } satisfies RunToHub;
      expect(parseRunToHub(line(refused))).toEqual(refused);
      expect(parseRunToHub(line({ ...refused, refused: 'x'.repeat(600) }))).toEqual({
        ...refused,
        refused: 'x'.repeat(500),
      });
      for (const broken of [
        { ...refused, stop: 0 },
        { ...refused, refused: ' ' },
        { ...refused, refused: 4 },
      ]) {
        expect(parseRunToHub(line(broken)), JSON.stringify(broken)).toBeNull();
      }
    });

    test('reads the answers to a view, an input and a pick on an image', () => {
      for (const what of ['view', 'input'] as const) {
        const answer = { type: 'answer', request: 3, what, value: { ok: true, message: 'The live view is on.' } };
        expect(parseRunToHub(line(answer))).toEqual(answer);
        expect(parseRunToHub(line({ ...answer, value: { ok: true } }))).toBeNull();
      }
      const picked = {
        type: 'answer',
        request: 4,
        what: 'pick-at',
        value: { ok: true, message: 'sent', locator: "getByRole('button', { name: 'Go' })" },
      } satisfies RunToHub;
      expect(parseRunToHub(line(picked))).toEqual(picked);
      const none = { ...picked, value: { ok: false, message: 'No element there.', locator: null } };
      expect(parseRunToHub(line(none))).toEqual(none);
      for (const locator of [undefined, '', 'a\nb', 'x'.repeat(1001), 5]) {
        expect(parseRunToHub(line({ ...picked, value: { ...picked.value, locator } })), String(locator)).toBeNull();
      }
    });

    test('reads the viewport of an image when it names both of it, and an image without one', () => {
      const image = {
        type: 'answer',
        request: 5,
        what: 'image',
        value: { mime: 'image/jpeg', data: '/9j/', width: 800, height: 600 },
      };
      expect(parseRunToHub(line(image))).toEqual(image);
      expect(parseRunToHub(line({ ...image, value: { mime: 'image/jpeg', data: '/9j/', width: 800 } }))).toEqual({
        ...image,
        value: { mime: 'image/jpeg', data: '/9j/' },
      });
      expect(
        parseRunToHub(line({ ...image, value: { mime: 'image/jpeg', data: '/9j/', width: -1, height: 2 } })),
      ).toEqual({
        ...image,
        value: { mime: 'image/jpeg', data: '/9j/' },
      });
    });

    test('reads a request to start or stop a view, to play input and to pick at a point, each naming its stop', () => {
      expect(parseHubToRun(line({ type: 'request', request: 9, what: 'view', stop: 2, on: true }))).toEqual({
        type: 'request',
        request: 9,
        what: 'view',
        stop: 2,
        on: true,
      });
      expect(parseHubToRun(line({ type: 'request', request: 9, what: 'view', stop: 2, on: 'yes' }))).toBeNull();
      expect(parseHubToRun(line({ type: 'request', request: 9, what: 'view', on: false }))).toBeNull();
      const events = [
        { type: 'mouse', action: 'click', x: 4, y: 5, button: 'left', clickCount: 1 },
        { type: 'key', action: 'press', key: 'Enter' },
      ];
      expect(parseHubToRun(line({ type: 'request', request: 10, what: 'input', stop: 2, events }))).toEqual({
        type: 'request',
        request: 10,
        what: 'input',
        stop: 2,
        events,
      });
      const move = { type: 'mouse', action: 'move', x: 1, y: 1 };
      for (const broken of [
        [],
        Array.from({ length: MAX_VIEW_EVENTS + 1 }, () => move),
        [{ type: 'key', action: 'press', key: 'NotAKey' }],
        [{ type: 'evaluate', code: '1' }],
      ]) {
        expect(
          parseHubToRun(line({ type: 'request', request: 10, what: 'input', stop: 2, events: broken })),
        ).toBeNull();
      }
      expect(parseHubToRun(line({ type: 'request', request: 11, what: 'pick-at', stop: 2, x: 20, y: 90.5 }))).toEqual({
        type: 'request',
        request: 11,
        what: 'pick-at',
        stop: 2,
        x: 20,
        y: 90.5,
      });
      for (const [x, y] of [
        [-1, 0],
        [0, 10_001],
        ['1', 1],
        [null, 1],
      ]) {
        expect(parseHubToRun(line({ type: 'request', request: 11, what: 'pick-at', stop: 2, x, y }))).toBeNull();
      }
    });

    test('reads any line without throwing, every message it takes within its bounds', () => {
      let state = 11;
      const next = () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
      };
      const odd = [
        null,
        undefined,
        0,
        -1,
        1,
        2.5,
        1e9,
        '',
        'x',
        '/9j/',
        'a\0',
        [],
        {},
        true,
        [{ type: 'text', text: 'a' }],
      ];
      const types = ['frame', 'answer', 'request', 'stopped', 'running', 'view'];
      const whats = ['view', 'input', 'pick-at', 'image', 'locator', 'pick'];
      const pick = () => odd[Math.floor(next() * odd.length)];
      for (let i = 0; i < 20_000; i++) {
        const message = {
          type: types[i % types.length],
          what: whats[Math.floor(next() * whats.length)],
          request: pick(),
          stop: next() < 0.5 ? 2 : pick(),
          on: pick(),
          events: pick(),
          x: pick(),
          y: pick(),
          width: next() < 0.5 ? 640 : pick(),
          height: next() < 0.5 ? 480 : pick(),
          data: pick(),
          value:
            next() < 0.5 ? { ok: pick(), message: pick(), locator: pick(), mime: 'image/jpeg', data: pick() } : pick(),
        };
        const toHub = parseRunToHub(line(message));
        if (toHub?.type === 'frame') {
          if ('data' in toHub) expect(toHub.data.length).toBeLessThanOrEqual(MAX_VIEW_FRAME_BASE64);
          else expect(toHub.refused.length).toBeLessThanOrEqual(500);
        }
        const toRun = parseHubToRun(line(message));
        if (toRun?.type === 'request' && toRun.what === 'input') {
          expect(toRun.events.length).toBeGreaterThan(0);
          expect(toRun.events.length).toBeLessThanOrEqual(MAX_VIEW_EVENTS);
        }
      }
    });
  });
});

describe('a teammate’s ask to watch, between the run’s own process and its hub', () => {
  test('reads the ask the run passes on, and the answer the hub gives back', () => {
    expect(parseRunMainToHub(JSON.stringify({ type: 'run-ask', id: 'a1', by: 'Dana' }))).toEqual({
      type: 'run-ask',
      id: 'a1',
      by: 'Dana',
    });
    expect(parseRunMainToHub(JSON.stringify({ type: 'run-ask', id: 'a 1', by: 'Dana' }))).toBeNull();
    expect(parseHubToMain(JSON.stringify({ type: 'ask-answer', id: 'a1', answer: 'not-now' }))).toEqual({
      type: 'ask-answer',
      id: 'a1',
      answer: 'not-now',
    });
    expect(parseHubToMain(JSON.stringify({ type: 'ask-answer', id: 'a1', answer: 'share' }))).toBeNull();
    expect(parseHubToMain(JSON.stringify({ type: 'share', on: true }))).toBeNull();
  });

  test('reads the run a shared run continues, and none that is not a run', () => {
    expect(parseHubToRun(JSON.stringify({ type: 'share', on: true, after: 77 }))).toEqual({
      type: 'share',
      on: true,
      after: 77,
    });
    expect(parseHubToRun(JSON.stringify({ type: 'share', on: true, after: 'x' }))).toEqual({ type: 'share', on: true });
  });
});

describe('a job the desktop app runs in a throwaway checkout', () => {
  test('names its commit in its ref, before the mark of a job nobody attends', () => {
    expect(checkoutCommitOf('desktop-12-at-abc1234')).toBe('abc1234');
    expect(checkoutCommitOf('desktop-3-at-0123456789ab-unattended')).toBe('0123456789ab');
    for (const ref of [
      'desktop-12',
      'desktop-12-unattended',
      'terminal-1-2',
      'terminal-1-at-abc1234',
      'desktop-12-at-abc12',
      'desktop-12-at-ABC1234',
      'desktop-12-at-0123456789abc',
      'desktop-x-at-abc1234',
      'desktop-12-at-abc1234-more',
    ]) {
      expect(checkoutCommitOf(ref), ref).toBeNull();
    }
  });

  test('is known by the desktop app under the name of its run alone', () => {
    expect(withoutCheckout('desktop-12-at-abc1234')).toBe('desktop-12');
    expect(withoutCheckout('desktop-3-at-0123456789ab-unattended')).toBe('desktop-3-unattended');
    expect(withoutCheckout('desktop-12-unattended')).toBe('desktop-12-unattended');
    expect(withoutCheckout('terminal-1-at-abc1234')).toBe('terminal-1-at-abc1234');
  });
});

describe('images as run records', () => {
  const jpeg = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) % 256);
  const laneFrame = { type: 'lane-frame', test: 't1', stop: null, width: 1280, height: 720, data: jpeg } as const;
  const stopFrame = { type: 'frame', stop: 3, width: 640, height: 400, data: jpeg } as const;

  /** What a reader hears of `chunks`, in order. */
  function hear(chunks: Uint8Array[]): { lines: string[]; records: unknown[]; overflows: number } {
    const heard = { lines: [] as string[], records: [] as unknown[], overflows: 0 };
    const read = runChannelReader(
      (line) => heard.lines.push(line),
      (header, data) => heard.records.push(readRunRecord(header, data)),
      () => heard.overflows++,
    );
    for (const chunk of chunks) read(chunk);
    return heard;
  }

  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const joined = (...parts: Uint8Array[]): Uint8Array => {
    const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
      all.set(part, at);
      at += part.length;
    }
    return all;
  };

  test('are read among the lines, in the order they came, whatever the chunks', () => {
    const stream = joined(
      text('{"type":"test-begin"}\n'),
      encodeRunRecord(laneFrame),
      text('\n{"type":"position","é":"ü"}\n'),
      encodeRunRecord(stopFrame),
    );
    for (const size of [1, 2, 5, 9, 64, 4096, stream.length]) {
      const chunks: Uint8Array[] = [];
      for (let at = 0; at < stream.length; at += size) chunks.push(stream.subarray(at, at + size));
      const heard = hear(chunks);
      expect(heard.lines).toEqual(['{"type":"test-begin"}', '{"type":"position","é":"ü"}']);
      expect(heard.records).toEqual([laneFrame, stopFrame]);
      expect(heard.overflows).toBe(0);
    }
  });

  test('begin with a byte no line of JSON begins with, and carry the image as it was', () => {
    const record = encodeRunRecord(laneFrame);
    expect(record[0]).toBe(RUN_RECORD_MARK);
    const heard = hear([record]);
    expect((heard.records[0] as { data: Uint8Array }).data).toEqual(jpeg);
  });

  test('are checked as the message is as a line', () => {
    const check = (header: Record<string, unknown>, data: Uint8Array = jpeg) => readRunRecord(header, data);
    expect(check({ type: 'lane-frame', test: 't1', stop: 2, width: 10, height: 10 })).not.toBeNull();
    expect(check({ type: 'lane-frame', test: '', stop: null, width: 10, height: 10 })).toBeNull();
    expect(check({ type: 'lane-frame', test: 't1', stop: 0, width: 10, height: 10 })).toBeNull();
    expect(check({ type: 'frame', stop: null, width: 10, height: 10 })).toBeNull();
    expect(check({ type: 'frame', stop: 1, width: 0, height: 10 })).toBeNull();
    expect(check({ type: 'test-begin', stop: 1, width: 10, height: 10 })).toBeNull();
    expect(check({ type: 'frame', stop: 1, width: 10, height: 10 }, new Uint8Array(0))).toBeNull();
    expect(check({ type: 'frame', stop: 1, width: 10, height: 10 }, new Uint8Array(MAX_VIEW_FRAME + 1))).toBeNull();
  });

  test('stop the reader at a header or an image too long, or a header that is not JSON', () => {
    const header = (length: number) => {
      const bytes = new Uint8Array(5);
      new DataView(bytes.buffer).setUint32(1, length);
      return bytes;
    };
    expect(hear([header(MAX_LIVE_HEADER + 1), text('{"type":"late"}\n')])).toEqual({
      lines: [],
      records: [],
      overflows: 1,
    });
    const long = encodeRunRecord({ ...stopFrame, data: new Uint8Array(MAX_VIEW_FRAME + 1) });
    expect(hear([long.subarray(0, 64)]).overflows).toBe(1);
    const notJson = joined(header(3), text('abc'), new Uint8Array(4), text('{"type":"late"}\n'));
    expect(hear([notJson])).toEqual({ lines: [], records: [], overflows: 1 });
  });

  test('are sent only once the service says it reads them', () => {
    expect(RUN_FEATURES).toContain('bytes');
    expect(parseHubToRun('{"type":"bytes"}')).toEqual({ type: 'bytes' });
  });
});

describe('a lane’s pages', () => {
  const page = { page: 'p2', url: 'https://shop.test/cart', width: 1280, height: 720, shown: true };

  test('reads lane-pages, each page checked, its address cut and its credentials hidden', () => {
    const line = (pages: unknown, test: unknown = 'id-1') => JSON.stringify({ type: 'lane-pages', test, pages });
    expect(parseRunToHub(line([page]))).toEqual({ type: 'lane-pages', test: 'id-1', pages: [page] });
    expect(parseRunToHub(line([], null))).toEqual({ type: 'lane-pages', test: null, pages: [] });
    const popup = { page: 'p3', url: 'about:blank', width: null, height: null, shown: false };
    expect(parseRunToHub(line([page, popup]))).toMatchObject({ pages: [page, popup] });
    // A page that is not one, or named twice, is passed over; past `MAX_LANE_PAGES` none is read.
    const bad = [
      { ...page, page: 'x2' },
      { ...page, page: 'p0' },
      { ...page, width: 0 },
      { ...page, width: 100, height: null },
      { ...page, shown: 'yes' },
      { ...page, url: 3 },
    ];
    expect(parseRunToHub(line([...bad, page, page]))).toMatchObject({ pages: [page] });
    const many = Array.from({ length: MAX_LANE_PAGES + 4 }, (_, i) => ({ ...page, page: `p${i + 1}` }));
    expect((parseRunToHub(line(many)) as { pages: unknown[] }).pages).toHaveLength(MAX_LANE_PAGES);
    const secret = parseRunToHub(line([{ ...page, url: 'https://shop.test/?token=hunter2' }]));
    expect(JSON.stringify(secret)).not.toContain('hunter2');
    const long = parseRunToHub(line([{ ...page, url: `https://shop.test/${'a'.repeat(MAX_LANE_PAGE_URL)}` }]));
    expect((long as { pages: Array<{ url: string }> }).pages[0]!.url.length).toBeLessThanOrEqual(MAX_LANE_PAGE_URL);
    expect(parseRunToHub(line('p1'))).toBeNull();
    expect(parseRunToHub(line([page], ''))).toBeNull();
  });

  test('reads the page a lane-frame shows, and whether a viewer pinned it, as a line and as a run record', () => {
    const frame = { type: 'lane-frame' as const, test: 'id-1', stop: null, width: 800, height: 600, data: '/9j/AA==' };
    expect(parseRunToHub(JSON.stringify({ ...frame, page: 'p2' }))).toEqual({ ...frame, page: 'p2' });
    expect(parseRunToHub(JSON.stringify({ ...frame, page: 'p2', pinned: true }))).toEqual({
      ...frame,
      page: 'p2',
      pinned: true,
    });
    expect(parseRunToHub(JSON.stringify({ ...frame, page: 'two', pinned: true }))).toEqual(frame);
    expect(parseRunToHub(JSON.stringify({ ...frame, pinned: true }))).toEqual(frame);
    const data = new Uint8Array([0xff, 0xd8]);
    const record = { ...frame, data, page: 'p3', pinned: true as const };
    const bytes = encodeRunRecord(record);
    const headerLength = new DataView(bytes.buffer).getUint32(1);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(5, 5 + headerLength)));
    expect(readRunRecord(header, data)).toEqual(record);
  });

  test('reads pins, at most MAX_LANE_PINS pages named as lane-pages names them', () => {
    expect(parseHubToRun(JSON.stringify({ type: 'pins', pages: ['p2', 'p3', 'p2'] }))).toEqual({
      type: 'pins',
      pages: ['p2', 'p3'],
    });
    expect(parseHubToRun(JSON.stringify({ type: 'pins', pages: [] }))).toEqual({ type: 'pins', pages: [] });
    const many = Array.from({ length: MAX_LANE_PINS + 1 }, (_, i) => `p${i + 1}`);
    for (const pages of [many, ['page'], 'p1', [2]]) {
      expect(parseHubToRun(JSON.stringify({ type: 'pins', pages }))).toBeNull();
    }
  });

  test('reads a pace: the lane’s, and each pinned page’s, within the bounds a viewer may ask', () => {
    const lane = { fps: 5, width: 640, height: 400 };
    const pinned = { page: 'p2', fps: 15, width: 1280, height: 800 };
    expect(RUN_FEATURES).toContain('pace');
    expect(parseHubToRun(JSON.stringify({ type: 'pace', lane, pins: [pinned] }))).toEqual({
      type: 'pace',
      lane,
      pins: [pinned],
    });
    expect(parseHubToRun(JSON.stringify({ type: 'pace', lane, pins: [] }))).toEqual({ type: 'pace', lane, pins: [] });
    const many = Array.from({ length: MAX_LANE_PINS + 1 }, (_, i) => ({ ...pinned, page: `p${i + 1}` }));
    for (const pace of [
      { lane: { ...lane, fps: 0 }, pins: [] },
      { lane: { ...lane, fps: 16 }, pins: [] },
      { lane: { ...lane, width: 63 }, pins: [] },
      { lane: { ...lane, height: 801 }, pins: [] },
      { lane: { ...lane, fps: 2.5 }, pins: [] },
      { lane, pins: many },
      { lane, pins: [pinned, pinned] },
      { lane, pins: [{ ...pinned, page: 'page' }] },
      { lane },
      { pins: [] },
    ]) {
      expect(parseHubToRun(JSON.stringify({ type: 'pace', ...pace }))).toBeNull();
    }
  });
});

describe('a test that waits for a person', () => {
  test('reads the wait and its end from a worker, its text cut short, and refuses one it cannot read', () => {
    expect(parseRunToHub(line({ type: 'person', testId: 't1', text: 'Type the code' }))).toEqual({
      type: 'person',
      testId: 't1',
      text: 'Type the code',
    });
    expect(parseRunToHub(line({ type: 'person', testId: 't1', text: null }))).toEqual({
      type: 'person',
      testId: 't1',
      text: null,
    });
    const long = parseRunToHub(line({ type: 'person', testId: 't1', text: 'x'.repeat(MAX_PERSON_TEXT + 50) }));
    expect(long).toMatchObject({ type: 'person', text: 'x'.repeat(MAX_PERSON_TEXT) });
    for (const value of [
      { testId: '', text: 'Type' },
      { testId: 't1', text: '  ' },
      { testId: 't1' },
      { testId: 'x'.repeat(300), text: 'Type' },
    ]) {
      expect(parseRunToHub(line({ type: 'person', ...value }))).toBeNull();
    }
  });

  test('reads that the service shows the wait, and the person’s Done for one test', () => {
    expect(parseHubToRun(line({ type: 'person' }))).toEqual({ type: 'person' });
    expect(parseHubToRun(line({ type: 'person-done', testId: 't1' }))).toEqual({ type: 'person-done', testId: 't1' });
    expect(parseHubToRun(line({ type: 'person-done' }))).toBeNull();
    expect(parseHubToRun(line({ type: 'person-done', testId: '' }))).toBeNull();
  });
});

describe('the ref of a run that asks for the Runs window', () => {
  test('is a terminal run’s, and says when it asked, attended or not', () => {
    expect(RUNS_WINDOW_REF_PREFIX).toBe('terminal-runs-');
    expect(runsWindowAskedAt('terminal-runs-4242-1765900000000')).toBe(1765900000000);
    expect(runsWindowAskedAt('terminal-runs-4242-1765900000000-unattended')).toBe(1765900000000);
    expect(runsWindowAskedAt('terminal-4242-1765900000000')).toBeNull();
    expect(runsWindowAskedAt('terminal-runs-4242-1765900000000-other')).toBeNull();
    expect(runsWindowAskedAt('desktop-12')).toBeNull();
  });
});
