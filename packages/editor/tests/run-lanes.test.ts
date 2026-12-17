/**
 * A lane watched while its tests run: the run sessions as workers on fake sockets tell them, then the hub's WebSocket
 * as Piwi Picker reaches it, against a service started in-process.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import type { LaneLayer } from '@piwitests/core/live-layers';
import {
  RUN_TAKES,
  runChannelReader,
  type HubToRun,
  type RunFeature,
  type RunToHub,
} from '@piwitests/core/run-channel';
import {
  parseHubMessage,
  type HubAnswer,
  type HubLaneFrameMessage,
  type HubMessage,
  type HubSession,
} from '@piwitests/core/run-hub';
import { ClientLaneView } from '../src/client-page-view';
import { laneFrameMessage } from '../src/lane-stream';
import type { LaneFrame, LaneStreamResult, RunningLine, RunningLinesChoice, RunSession } from '../src/protocol';
import {
  RunSessions,
  type LaneViewFrame,
  type LaneViewLayer,
  type RunSessionsOptions,
  type Viewer,
} from '../src/run-sessions';
import { RunningLines } from '../src/running-lines';
import { FakeWorker, last, service, waitFor, writeRunWorkspace, type Service } from './run-fixtures';

const ORIGIN = `chrome-extension://${'c'.repeat(32)}`;
const UPDATE = 'Update the reporter to watch a running test: this one shows a stopped test alone.';

function fakeSocket() {
  const socket = Object.assign(new EventEmitter(), {
    destroyed: false,
    written: [] as string[],
    write(line: string) {
      socket.written.push(line);
      return true;
    },
    destroy() {
      if (socket.destroyed) return;
      socket.destroyed = true;
      queueMicrotask(() => socket.emit('close'));
    },
  });
  return socket;
}

/** The run `ed-1` in sessions of its own, and how each of its workers joins, talks and hears. */
function harness(requestMs = 2000, laneTextMs = 40, more: Partial<RunSessionsOptions> = {}) {
  const sent: RunSession[] = [];
  const sessions = new RunSessions({
    notify: (session) => void sent.push(session),
    answersStops: () => true,
    notice: () => {},
    rootOf: () => '/work/shop',
    paceMs: 5,
    burstMs: 0,
    requestMs,
    lingerMs: 60_000,
    laneTextMs,
    ...more,
  });
  const join = (workerIndex: number, parallelIndex: number, features: RunFeature[] = ['view-lane']) => {
    const socket = fakeSocket();
    const reader = sessions.attach(socket as unknown as net.Socket, {
      type: 'run-attach',
      token: 't',
      ref: 'ed-1',
      cwd: '/work/shop',
      workerIndex,
      parallelIndex,
      pid: 1,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features,
    });
    const read = (message: RunToHub) => reader(JSON.stringify(message));
    const heard = (): HubToRun[] => socket.written.map((line) => JSON.parse(line) as HubToRun);
    const asked = (on?: boolean) =>
      heard().filter(
        (m): m is Extract<HubToRun, { what: 'view-lane' }> =>
          m.type === 'request' && m.what === 'view-lane' && (on === undefined || m.on === on),
      );
    /** The worker answers each lane view request it heard and has not answered yet. */
    let answered = 0;
    const answerAll = () => {
      for (const request of asked().slice(answered)) {
        answered++;
        read({ type: 'answer', request: request.request, what: 'view-lane', value: { ok: true, message: 'On.' } });
      }
    };
    const begin = () =>
      read({
        type: 'test-begin',
        testId: `t${workerIndex}`,
        title: ['a'],
        file: 'tests/a.spec.ts',
        line: 1,
        project: '',
        retry: 0,
        cannotPause: null,
      });
    read({
      type: 'test-begin',
      testId: `t${workerIndex}`,
      title: ['a'],
      file: 'tests/a.spec.ts',
      line: 1,
      project: '',
      retry: 0,
      cannotPause: null,
    });
    return { socket, read, heard, asked, answerAll, begin };
  };
  return { sessions, sent, join };
}

/** The running lines of `sessions` as a client that marks them as `choice` says hears them (`told`), told at once. */
function runningLines(
  sessions: () => RunSessions,
  told: RunningLine[],
  choice: () => RunningLinesChoice | null = () => 'all',
  paceMs = 0,
): RunningLines {
  return new RunningLines({
    laneRunning: (ref, lane) => sessions().laneRunning(ref, lane),
    lanePositions: (ref, lane) => sessions().lanePositions(ref, lane),
    notify: async (line) => void told.push(line),
    choice,
    paceMs,
  });
}

function viewer(): Viewer & { lanes: LaneViewFrame[]; layers: LaneViewLayer[] } {
  const lanes: LaneViewFrame[] = [];
  const layers: LaneViewLayer[] = [];
  return {
    lanes,
    layers,
    frame: () => {},
    laneFrame: (frame) => void lanes.push(frame),
    laneLayer: (layer) => void layers.push(layer),
  };
}

const AT = 1_800_000_000_000;
const pageError: RunToHub = {
  type: 'lane-layer',
  test: 't0',
  layer: 'events',
  event: { kind: 'page-error', text: 'boom' },
  at: AT,
};
const pageText: RunToHub = {
  type: 'lane-layer',
  test: 't0',
  layer: 'text',
  text: { call: null, source: 'snapshot', text: '- heading "Shop"', cut: false, at: AT },
};

/** What `run` answers once the worker answered the lane view requests it heard. */
async function watch<T>(worker: { asked(): unknown[]; answerAll(): void }, run: Promise<T>): Promise<T> {
  await waitFor(() => (worker.asked().length ? true : undefined));
  worker.answerAll();
  return run;
}

const laneFrame = (test: string, stop: number | null, data = '/9j/AA=='): RunToHub => ({
  type: 'lane-frame',
  test,
  stop,
  width: 800,
  height: 600,
  data,
});

/** A call log of the lane's test: the call `title` at line `line` of its spec, running unless said. */
const callLogOf = (title: string, line: number, status: 'running' | 'passed' | 'failed' = 'running') => ({
  id: `call@${line}`,
  call: { title, file: 'tests/a.spec.ts', line },
  status,
  lines: [],
  point: null,
  target: null,
  viewport: null,
  ms: 10,
  error: null,
});

const callLog = (test: string, title: string, line: number, status?: 'running' | 'passed' | 'failed'): RunToHub => ({
  type: 'lane-layer',
  test,
  layer: 'calls',
  log: callLogOf(title, line, status),
});

/** The worker stops at `stop`, headless, before a click of its test. */
const stopAt = (w: { read(message: RunToHub): void }, stop: number) =>
  w.read({
    type: 'stopped',
    stop,
    reason: 'pause',
    title: 'Click',
    place: { file: 'tests/a.spec.ts', line: 4 },
    locator: null,
    bar: false,
  });

describe('a lane watched in the run sessions', () => {
  test('starts with its first viewer and stops with its last, its frames to its viewers alone', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0);
    const [a, b, other] = [viewer(), viewer(), viewer()];
    expect(await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a))).toEqual({
      ok: true,
      message: 'On.',
    });
    expect(w.asked(true)).toHaveLength(1);
    // A second viewer has the worker send its latest frame again.
    expect(await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, b))).toMatchObject({ ok: true });
    expect(w.asked(true)).toHaveLength(2);

    w.read(laneFrame('t0', null));
    expect(a.lanes).toEqual([
      { ref: 'ed-1', lane: 0, worker: 0, since: null, test: 't0', width: 800, height: 600, data: '/9j/AA==' },
    ]);
    expect(b.lanes).toHaveLength(1);
    expect(other.lanes).toEqual([]);
    const running = { ref: 'ed-1', lane: 0, worker: 0, since: null };
    expect(sessions.laneFrameGoes(a, running)).toBe(true);
    expect(sessions.laneFrameGoes(other, running)).toBe(false);

    expect(await sessions.watchLane({ ref: 'ed-1', lane: 0, on: false }, b)).toMatchObject({ ok: true });
    expect(w.asked(false)).toHaveLength(0);
    sessions.unwatchAll(a);
    expect(w.asked(false)).toHaveLength(1);
    w.read(laneFrame('t0', null, '/9j/BB=='));
    expect(a.lanes).toHaveLength(1);
  });

  test('names the stop a frame shows, and takes a lane viewer’s input at that stop', async () => {
    const { sessions, sent, join } = harness();
    const w = join(0, 0);
    const a = viewer();
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a));
    w.read({
      type: 'stopped',
      stop: 1,
      reason: 'pause',
      title: 'Click',
      place: { file: 'tests/a.spec.ts', line: 4 },
      locator: null,
      bar: false,
    });
    const since = await waitFor(() => last(sent)?.workers[0]?.stop?.since);
    w.read(laneFrame('t0', 1));
    expect(a.lanes[a.lanes.length - 1]).toMatchObject({ since, test: 't0' });
    expect(sessions.stopIntentsOf('ed-1', 0, a)).toContain('input');
    expect(sessions.stopIntentsOf('ed-1', 0, viewer())).not.toContain('input');
    const played = sessions.input({ ref: 'ed-1', worker: 0, since }, a, [
      { type: 'mouse', action: 'move', x: 1, y: 1 },
    ]);
    const asked = await waitFor(() =>
      w.heard().find((m): m is Extract<HubToRun, { what: 'input' }> => m.type === 'request' && m.what === 'input'),
    );
    w.read({ type: 'answer', request: asked.request, what: 'input', value: { ok: true, message: 'Played.' } });
    expect(await played).toMatchObject({ ok: true });
    // A frame of a stop the hub no longer stands at names none.
    w.read({ type: 'running', stop: 1 });
    w.read(laneFrame('t0', 1, '/9j/CC=='));
    expect(a.lanes[a.lanes.length - 1]).toMatchObject({ since: null, data: '/9j/CC==' });
  });

  test('follows its lane into the worker Playwright starts in its place, and waits for one that is not there', async () => {
    const { sessions, join } = harness();
    const first = join(0, 1);
    const a = viewer();
    await watch(first, sessions.watchLane({ ref: 'ed-1', lane: 1, on: true }, a));
    first.socket.destroy();
    const next = join(3, 1);
    await waitFor(() => (next.asked(true).length ? true : undefined));
    next.answerAll();
    next.read(laneFrame('t3', null));
    expect(a.lanes[a.lanes.length - 1]).toMatchObject({ lane: 1, worker: 3, test: 't3' });
    // A lane no worker stands in now is watched from the next one.
    const b = viewer();
    expect(await sessions.watchLane({ ref: 'ed-1', lane: 2, on: true }, b)).toEqual({
      ok: true,
      message: 'You watch worker 3 from its next test.',
    });
    const later = join(4, 2);
    await waitFor(() => (later.asked(true).length ? true : undefined));
  });

  test('refuses the lane of a reporter that shows a stopped test alone, and offers watch only where it can', async () => {
    const { sessions, join } = harness();
    const old = join(0, 0, []);
    join(1, 1);
    expect(await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, viewer())).toEqual({
      ok: false,
      message: UPDATE,
    });
    expect(old.asked()).toEqual([]);
    expect(sessions.intentsOf('ed-1', 0)).not.toContain('watch');
    expect(sessions.intentsOf('ed-1', 1)).toContain('watch');
    expect(await sessions.watchLane({ ref: 'ed-9', lane: 0, on: true }, viewer())).toMatchObject({ ok: false });
  });
});

describe('a test that waits for a person in the run sessions', () => {
  const latest = (sent: RunSession[]) => sent[sent.length - 1]?.workers.find((w) => w.worker === 0);

  test('tells a worker that a host shows the wait, keeps the wait while its test waits, and ends it on Done', async () => {
    const { sessions, sent, join } = harness(2000, 40, { showsPerson: true });
    const w = join(0, 0, ['view-lane', 'person']);
    const old = join(1, 1);
    expect(sessions.showsPerson).toBe(true);
    expect(w.heard()).toContainEqual({ type: 'person' });
    expect(old.heard()).not.toContainEqual({ type: 'person' });
    expect(sessions.personDone({ ref: 'ed-1', lane: 0 })).toEqual({
      ok: false,
      message: 'No test waits for a person here.',
    });
    // A wait said for a test the worker does not run is not its test's.
    w.read({ type: 'person', testId: 'another', text: 'Type the code' });
    w.read({ type: 'person', testId: 't0', text: 'Type the code' });
    const waiting = await waitFor(() => latest(sent)?.person);
    expect(waiting.text).toBe('Type the code');
    expect(Number.isNaN(Date.parse(waiting.since))).toBe(false);
    expect(sessions.personDone({ ref: 'ed-1', lane: 0 })).toEqual({ ok: true, message: '' });
    expect(w.heard()).toContainEqual({ type: 'person-done', testId: 't0' });
    w.read({ type: 'person', testId: 't0', text: null });
    await waitFor(() => (latest(sent) && !latest(sent)!.person ? true : undefined));
    // A test that ends while it waits waits no more.
    w.read({ type: 'person', testId: 't0', text: 'Approve on the phone' });
    await waitFor(() => latest(sent)?.person);
    w.read({ type: 'test-end', testId: 't0', status: 'passed', pausedMs: 0 });
    await waitFor(() => (latest(sent) && !latest(sent)!.person ? true : undefined));
  });

  test('tells no worker at a host that shows no wait, nor in a run nobody attends', async () => {
    const plain = harness();
    const w = plain.join(0, 0, ['view-lane', 'person']);
    expect(plain.sessions.showsPerson).toBe(false);
    expect(w.heard()).not.toContainEqual({ type: 'person' });
    w.read({ type: 'person', testId: 't0', text: 'Type the code' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(latest(plain.sent)).not.toHaveProperty('person');
    const unattended = harness(2000, 40, { showsPerson: true, holdsFailures: () => false });
    expect(unattended.join(0, 0, ['view-lane', 'person']).heard()).not.toContainEqual({ type: 'person' });
  });
});

describe('a running test assisted in the run sessions', () => {
  /** The worker answers the latest request of `what` it heard, with `value`. */
  async function answer(
    w: { heard(): HubToRun[]; read(message: RunToHub): void },
    what: 'assist' | 'assist-input',
    value = { ok: true, message: 'Done.' },
    seen = 0,
  ) {
    const asked = await waitFor(() => {
      const all = w.heard().filter((m) => m.type === 'request' && m.what === what);
      return all.length > seen ? all[all.length - 1] : undefined;
    });
    if (asked.type !== 'request') throw new Error('not a request');
    w.read({ type: 'answer', request: asked.request, what, value });
    return asked;
  }

  test('lets one person watching the lane assist its test, plays their input alone, and shows them to every viewer', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'assist']);
    const old = join(1, 1);
    const picker = { ...viewer(), who: { kind: 'picker' as const, name: 'Piwi Picker' } };
    const desktop = { ...viewer(), who: { kind: 'desktop' as const, name: 'the desktop app' } };
    expect(sessions.intentsOf('ed-1', 0)).toContain('assist');
    expect(sessions.intentsOf('ed-1', 1)).not.toContain('assist');
    expect(await sessions.assist({ ref: 'ed-1', lane: 0 }, picker, true)).toEqual({
      ok: false,
      message: 'Watch the lane to assist its test.',
    });
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, picker));
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, desktop));
    await watch(old, sessions.watchLane({ ref: 'ed-1', lane: 1, on: true }, picker));
    expect(await sessions.assist({ ref: 'ed-1', lane: 1 }, picker, true)).toEqual({
      ok: false,
      message: 'Update the reporter to assist a running test.',
    });
    expect(await sessions.assist({ ref: 'ed-1', lane: 0 }, viewer(), true)).toMatchObject({ ok: false });

    const assisting = sessions.assist({ ref: 'ed-1', lane: 0 }, picker, true);
    expect(await answer(w, 'assist')).toMatchObject({ test: 't0', on: true });
    expect(await assisting).toMatchObject({ ok: true });
    expect(sessions.attemptsOf('ed-1').find((attempt) => attempt.test === 't0')).toMatchObject({ assisted: true });
    expect(sessions.attemptsOf('ed-1').find((attempt) => attempt.test === 't1')).not.toHaveProperty('assisted');
    expect(sessions.presenceFor('ed-1', desktop)?.workers.get(0)?.assistant).toEqual({
      kind: 'picker',
      name: 'Piwi Picker',
    });
    expect(sessions.presenceFor('ed-1', picker)?.workers.get(0)?.assistant).toMatchObject({ self: true });
    expect(await sessions.assist({ ref: 'ed-1', lane: 0 }, desktop, true)).toEqual({
      ok: false,
      message: 'Piwi Picker assists this test now.',
    });

    const click = [
      { type: 'mouse' as const, action: 'click' as const, x: 5, y: 6, button: 'left' as const, clickCount: 1 },
    ];
    expect(await sessions.assistInput({ ref: 'ed-1', worker: 0, test: 't0' }, desktop, click)).toEqual({
      ok: false,
      message: 'Assist the test first.',
    });
    expect(await sessions.assistInput({ ref: 'ed-1', worker: 0, test: 't9' }, picker, click)).toEqual({
      ok: false,
      message: 'The test ended.',
    });
    const played = sessions.assistInput({ ref: 'ed-1', worker: 0, test: 't0' }, picker, click);
    expect(await answer(w, 'assist-input', { ok: true, message: 'Played 1 event.' })).toMatchObject({
      test: 't0',
      events: click,
    });
    expect(await played).toEqual({ ok: true, message: 'Played 1 event.' });

    // At a stop, the stop's own input plays: none goes to the running test, and assist is not offered.
    stopAt(w, 1);
    await waitFor(() => (sessions.intentsOf('ed-1', 0).includes('assist') ? undefined : true));
    expect(await sessions.assistInput({ ref: 'ed-1', worker: 0, test: 't0' }, picker, click)).toEqual({
      ok: false,
      message: 'The test stands at a stop: its input plays there.',
    });
    w.read({ type: 'running', stop: 1 });

    // Leaving the lane gives it back, and the worker hears it.
    const leaving = sessions.watchLane({ ref: 'ed-1', lane: 0, on: false }, picker);
    expect(await answer(w, 'assist', undefined, 1)).toMatchObject({ test: 't0', on: false });
    await leaving;
    expect(sessions.presenceFor('ed-1', desktop)?.workers.get(0)?.assistant).toBeNull();
  });

  test('refuses a viewer that names no person or pins another page, and ends a person’s Assist as they pin one', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'pages', 'assist']);
    const person = { ...viewer(), who: { kind: 'desktop' as const, name: 'the desktop app' } };
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, person));
    w.read({
      type: 'lane-pages',
      test: 't0',
      pages: [
        { page: 'p1', url: 'https://shop.test/', width: 1280, height: 720, shown: true },
        { page: 'p2', url: 'https://pay.test/', width: 500, height: 600, shown: false },
      ],
    });
    await waitFor(() => (sessions.presenceFor('ed-1', person) ? true : undefined));
    expect(await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, page: 'p9' }, person)).toEqual({
      ok: false,
      message: 'The worker has no such page open.',
    });
    expect(await sessions.assist({ ref: 'ed-1', lane: 0 }, { ...person, who: undefined }, true)).toEqual({
      ok: false,
      message: 'Assist is a person’s.',
    });

    const pinning = sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, page: 'p2' }, person);
    w.answerAll();
    expect(await pinning).toMatchObject({ ok: true });
    expect(await sessions.assist({ ref: 'ed-1', lane: 0 }, person, true)).toEqual({
      ok: false,
      message: 'Show the page the test is on to assist it: input goes to that page.',
    });

    const back = sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, person);
    w.answerAll();
    expect(await back).toMatchObject({ ok: true });
    const assisting = sessions.assist({ ref: 'ed-1', lane: 0 }, person, true);
    await answer(w, 'assist');
    expect(await assisting).toMatchObject({ ok: true });
    expect(sessions.presenceFor('ed-1', person)?.workers.get(0)?.assistant).not.toBeNull();

    // Pinning another page gives the Assist back, and the worker hears it.
    const repinning = sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, page: 'p2' }, person);
    w.answerAll();
    expect(await answer(w, 'assist', undefined, 1)).toMatchObject({ test: 't0', on: false });
    await repinning;
    expect(sessions.presenceFor('ed-1', person)?.workers.get(0)?.assistant).toBeNull();
  });

  test('ends with its test: the next test of the worker is nobody’s to assist', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'assist']);
    const person = { ...viewer(), who: { kind: 'desktop' as const, name: 'the desktop app' } };
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, person));
    const assisting = sessions.assist({ ref: 'ed-1', lane: 0 }, person, true);
    await answer(w, 'assist');
    expect(await assisting).toMatchObject({ ok: true });
    w.read({ type: 'test-end', testId: 't0', status: 'passed', pausedMs: 0, expectedStatus: 'passed' });
    expect(sessions.presenceFor('ed-1', person)?.workers.get(0)?.assistant).toBeNull();
    w.begin();
    expect(sessions.presenceFor('ed-1', person)?.workers.get(0)?.assistant).toBeNull();
    // A refused assist leaves nobody assisting.
    const refused = sessions.assist({ ref: 'ed-1', lane: 0 }, person, true);
    await answer(w, 'assist', { ok: false, message: 'The test went on.' }, 1);
    expect(await refused).toEqual({ ok: false, message: 'The test went on.' });
    expect(sessions.presenceFor('ed-1', person)?.workers.get(0)?.assistant).toBeNull();
  });
});

describe('the layers of a lane watched in the run sessions', () => {
  test('go to the lane’s viewers that asked for each alone, the worker hearing what they ask together', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'layers']);
    const [a, b, c, other] = [viewer(), viewer(), viewer(), viewer()];
    const layersHeard = () =>
      w.heard().flatMap((m) => (m.type === 'layers' ? [m.layers] : ([] as Array<readonly string[]>)));
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['events', 'calls'] }, a));
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['text'] }, b));
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, c));
    // A viewer that asks for nothing more than the others leaves the worker as it was.
    expect(layersHeard()).toEqual([
      ['calls', 'events'],
      ['calls', 'events', 'text'],
    ]);

    w.read(pageError);
    w.read(pageText);
    expect(a.layers).toEqual([
      {
        ref: 'ed-1',
        lane: 0,
        worker: 0,
        test: 't0',
        layer: 'events',
        event: { kind: 'page-error', text: 'boom' },
        at: AT,
      },
    ]);
    expect(b.layers.map((layer) => layer.layer)).toEqual(['text']);
    expect(c.layers).toEqual([]);
    expect(other.layers).toEqual([]);

    // A viewer that leaves takes its layers with it; the last one turns them off with the lane view.
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: false }, b);
    expect(last(layersHeard())).toEqual(['calls', 'events']);
    sessions.unwatchAll(a);
    sessions.unwatchAll(c);
    expect(last(layersHeard())).toEqual([]);
    expect(w.asked(false)).toHaveLength(1);
    w.read(pageError);
    expect(a.layers).toHaveLength(1);
  });

  test('never tells a worker that sends no layers about them, and forgets a lane’s layers with the run', async () => {
    const { sessions, join } = harness();
    const old = join(0, 0);
    const a = viewer();
    await watch(old, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['events'] }, a));
    expect(old.heard().some((m) => m.type === 'layers')).toBe(false);
    // A worker Playwright starts in the lane later, which sends layers, hears what the lane's viewers ask.
    old.socket.destroy();
    const next = join(1, 0, ['view-lane', 'layers']);
    await waitFor(() => (next.heard().some((m) => m.type === 'layers') ? true : undefined));
    expect(next.heard().find((m) => m.type === 'layers')).toEqual({ type: 'layers', layers: ['events'] });

    // The run ends: the viewer watches it no more, and a rerun under its ref starts with no lane watched, no layers.
    sessions.commandEnded('ed-1');
    expect(sessions.watchesLane(a, 'ed-1', 0)).toBe(false);
    next.read(pageError);
    expect(a.layers).toEqual([]);
    const rerun = join(0, 0, ['view-lane', 'layers']);
    await new Promise((r) => setTimeout(r, 20));
    expect(rerun.heard().filter((m) => m.type === 'layers' || m.type === 'request')).toEqual([]);
    rerun.read(pageError);
    expect(a.layers).toEqual([]);
    expect(await sessions.laneText({ ref: 'ed-1', lane: 0 }, a)).toEqual({
      ok: false,
      message: 'Watch the worker first.',
    });
  });

  test('tells the worker the layers again only as they change, or as a viewer asks anew for what it sends again', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'layers']);
    const [a, b] = [viewer(), viewer()];
    const layersHeard = () => w.heard().flatMap((m) => (m.type === 'layers' ? [m.layers] : []));
    const both: LaneLayer[] = ['calls', 'events', 'filmstrip'];
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: both }, a));
    // The same watch asked again changes nothing the worker hears, nor does a viewer that asks for no more than it.
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: both }, a);
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['events'] }, b);
    expect(layersHeard()).toEqual([both]);
    // A viewer asking for the filmstrip anew has the worker send again what it keeps (its lane view asked on again),
    // the layers as they were.
    const lanesAsked = () => w.heard().filter((m) => m.type === 'request' && m.what === 'view-lane' && m.on).length;
    const asked = lanesAsked();
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['events', 'filmstrip'] }, b);
    expect(layersHeard()).toEqual([both]);
    expect(lanesAsked()).toBe(asked + 1);
    // Leaving it asks for nothing less: the worker hears nothing; the last viewer of it to leave turns it off.
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['events'] }, b);
    expect(layersHeard()).toHaveLength(1);
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['calls', 'events'] }, a);
    expect(last(layersHeard())).toEqual(['calls', 'events']);
  });

  test('asks a worker for its page’s text once for the asks that come together, and once a moment at most', async () => {
    const { sessions, join } = harness(2000, 60);
    const w = join(0, 0, ['view-lane', 'layers']);
    const [a, b] = [viewer(), viewer()];
    const texts = () => w.heard().filter((m) => m.type === 'request' && m.what === 'text');
    const moment = () => new Promise((r) => setTimeout(r, 80));
    const onItsWay = { ok: true, message: 'The page’s text is on its way.' };
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['calls', 'text'] }, a));
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true, layers: ['text'] }, b);
    // The layers listing the text anew had the worker take it: an ask right after is that one.
    expect(await sessions.laneText({ ref: 'ed-1', lane: 0 }, b)).toEqual(onItsWay);
    expect(texts()).toHaveLength(0);

    await moment();
    // Two viewers asking together: the worker hears one request, and both get its answer.
    const first = sessions.laneText({ ref: 'ed-1', lane: 0 }, a);
    const second = sessions.laneText({ ref: 'ed-1', lane: 0 }, b);
    const request = await waitFor(() => texts()[0]);
    w.read({ type: 'answer', request: request.request, what: 'text', value: { ok: true, message: 'On its way.' } });
    expect(await first).toEqual({ ok: true, message: 'On its way.' });
    expect(await second).toEqual({ ok: true, message: 'On its way.' });
    // Within a moment of it, another ask is that one too; after it, the worker is asked again.
    expect(await sessions.laneText({ ref: 'ed-1', lane: 0 }, a)).toEqual({ ok: true, message: 'On its way.' });
    expect(texts()).toHaveLength(1);
    await moment();
    void sessions.laneText({ ref: 'ed-1', lane: 0 }, a);
    await waitFor(() => texts()[1]);
    expect(texts()).toHaveLength(2);
  });
});

describe('a lane view the worker answers late, or never', () => {
  test('is turned off again once its start was given up, and an answer that comes too late starts nothing', async () => {
    const { sessions, join } = harness(80);
    const w = join(0, 0);
    const a = viewer();
    expect(await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a)).toEqual({
      ok: false,
      message: 'The test did not answer.',
    });
    expect(w.asked(false)).toHaveLength(1);
    // The late answer, and a frame after it, reach nobody.
    w.answerAll();
    w.read(laneFrame('t0', null));
    expect(a.lanes).toEqual([]);
  });

  test('keeps a lane on for its viewers when a later viewer’s resend goes unanswered', async () => {
    const { sessions, join } = harness(80);
    const w = join(0, 0);
    const [a, b] = [viewer(), viewer()];
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a));
    expect(await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, b)).toMatchObject({ ok: true });
    await new Promise((resolve) => setTimeout(resolve, 150));
    w.read(laneFrame('t0', null));
    expect(a.lanes).toHaveLength(1);
    expect(b.lanes).toHaveLength(1);
    expect(w.asked(false)).toEqual([]);
  });

  test('answers a viewer that asks twice once the worker answered, and the start is asked once', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0);
    const a = viewer();
    const first = sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a);
    const second = sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a);
    w.answerAll();
    expect(await Promise.all([first, second])).toEqual([
      { ok: true, message: 'On.' },
      { ok: true, message: 'On.' },
    ]);
    expect(w.asked(true)).toHaveLength(1);
  });

  test('watches the next worker of the lane when its worker left before it answered', async () => {
    const { sessions, join } = harness();
    const first = join(0, 0);
    const a = viewer();
    const asked = sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a);
    first.socket.destroy();
    expect(await asked).toEqual({ ok: true, message: 'You watch worker 1 from its next test.' });
    const next = join(1, 0);
    await waitFor(() => (next.asked(true).length ? true : undefined));
  });

  test('asks no worker that does not show its lane, though its lane is watched', async () => {
    const { sessions, join } = harness();
    const a = viewer();
    await sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a);
    const old = join(0, 0, []);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(old.asked()).toEqual([]);
  });

  test('grants a lane viewer no input at a stop outside a test, which the lane does not show', async () => {
    const { sessions, sent, join } = harness();
    const w = join(0, 0);
    const a = viewer();
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a));
    w.read({ type: 'test-end', testId: 't0', status: 'failed', pausedMs: 0 });
    stopAt(w, 1);
    await waitFor(() => last(sent)?.workers[0]?.stop ?? undefined);
    expect(sessions.stopIntentsOf('ed-1', 0, a)).not.toContain('input');
    expect(sessions.stopIntentsOf('ed-1', 0, a)).not.toContain('watch');
  });

  test('lets no paced frame of a stop that ended, or of a worker that left, go', async () => {
    const { sessions, sent, join } = harness();
    const w = join(0, 0);
    const a = viewer();
    await watch(w, sessions.watchLane({ ref: 'ed-1', lane: 0, on: true }, a));
    stopAt(w, 1);
    const since = await waitFor(() => last(sent)?.workers[0]?.stop?.since);
    const atStop = { ref: 'ed-1', lane: 0, worker: 0, since };
    expect(sessions.laneFrameGoes(a, atStop)).toBe(true);
    w.read({ type: 'running', stop: 1 });
    expect(sessions.laneFrameGoes(a, atStop)).toBe(false);
    expect(sessions.laneFrameGoes(a, { ...atStop, since: null })).toBe(true);
    w.socket.destroy();
    await waitFor(() => (sessions.laneFrameGoes(a, { ...atStop, since: null }) ? undefined : true));
  });
});

describe('a lane the editor client watches', () => {
  const inputs = (w: { heard(): HubToRun[] }) =>
    w.heard().filter((m): m is Extract<HubToRun, { what: 'input' }> => m.type === 'request' && m.what === 'input');

  test('sends its frames with their test and stop, and takes its input at a stop of the lane alone', async () => {
    const { sessions, sent, join } = harness();
    const w = join(0, 0);
    const frames: LaneFrame[] = [];
    const client = new ClientLaneView(sessions, async (frame) => void frames.push(laneFrameMessage(frame)));
    expect(await watch(w, client.watch({ ref: 'ed-1', lane: 0, on: true }))).toMatchObject({ ok: true });
    w.read(laneFrame('t0', null));
    expect(await waitFor(() => last(frames))).toEqual({
      ref: 'ed-1',
      lane: 0,
      worker: 0,
      test: 't0',
      since: null,
      data: '/9j/AA==',
      width: 800,
      height: 600,
    });
    // While the test runs, no stop takes its input.
    expect(client.takes({ ref: 'ed-1', worker: 0, since: 'x', events: [] })).toBe(false);
    stopAt(w, 1);
    const since = await waitFor(() => last(sent)?.workers[0]?.stop?.since);
    w.read(laneFrame('t0', 1, '/9j/BB=='));
    await waitFor(() => (last(frames)?.since === since ? true : undefined));
    expect(client.takes({ ref: 'ed-1', worker: 0, since, events: [] })).toBe(true);
    expect(client.takes({ ref: 'ed-1', worker: 1, since, events: [] })).toBe(false);
    const played = client.input({
      ref: 'ed-1',
      worker: 0,
      since,
      events: [{ type: 'mouse', action: 'down', x: 3, y: 4, button: 'left' }],
    });
    const asked = await waitFor(() => inputs(w)[0]);
    w.read({ type: 'answer', request: asked.request, what: 'input', value: { ok: true, message: 'Played.' } });
    expect(await played).toMatchObject({ ok: true });
    // Leaving lets go of the button held down there, and stops the lane view.
    client.dispose();
    expect(inputs(w)[1]).toMatchObject({ events: [{ type: 'mouse', action: 'up', x: 3, y: 4, button: 'left' }] });
    expect(w.asked(false)).toHaveLength(1);
    expect(await client.input({ ref: 'ed-1', worker: 0, since, events: [] })).toMatchObject({ ok: false });
  });

  test('sends the layers it asked for alone, asks for the page’s text as asked, and none once it stops', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'layers']);
    const told: LaneViewLayer[] = [];
    const elsewhere: LaneViewLayer[] = [];
    const client = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async (layer) => void told.push(layer),
    );
    const other = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async (layer) => void elsewhere.push(layer),
    );
    const layersHeard = () => w.heard().flatMap((m) => (m.type === 'layers' ? [m.layers] : []));
    const texts = () => w.heard().filter((m) => m.type === 'request' && m.what === 'text');
    await watch(w, client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['events', 'calls'] }));
    await watch(w, other.watch({ ref: 'ed-1', lane: 0, on: true }));
    expect(last(layersHeard())).toEqual(['calls', 'events']);
    w.read(pageError);
    w.read(pageText);
    expect(told).toEqual([
      {
        ref: 'ed-1',
        lane: 0,
        worker: 0,
        test: 't0',
        layer: 'events',
        event: { kind: 'page-error', text: 'boom' },
        at: AT,
      },
    ]);
    expect(elsewhere).toEqual([]);

    // The text before the client shows it is refused; its layers then change in place, the lane view kept on.
    expect(await client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['calls', 'events'], text: true })).toEqual({
      ok: false,
      message: 'Show the page’s text first.',
    });
    expect(await client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['calls', 'events', 'text'] })).toMatchObject({
      ok: true,
    });
    expect(last(layersHeard())).toEqual(['calls', 'events', 'text']);
    expect(w.asked(false)).toHaveLength(0);
    expect(texts()).toHaveLength(0);
    // Asked again once the text the layers took is a moment old, the text alone is taken: the worker hears no layers,
    // so sends no call log nor filmstrip again.
    await new Promise((r) => setTimeout(r, 50));
    const before = layersHeard().length;
    const asked = client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['calls', 'events', 'text'], text: true });
    const request = await waitFor(() => texts()[0]);
    expect(layersHeard()).toHaveLength(before);
    w.read({ type: 'answer', request: request.request, what: 'text', value: { ok: true, message: 'On its way.' } });
    expect(await asked).toEqual({ ok: true, message: 'On its way.' });
    w.read(pageText);
    expect(told.map((layer) => layer.layer)).toEqual(['events', 'text']);
    expect(elsewhere).toEqual([]);

    // Nothing reaches a client that stopped watching, though the lane's other viewer keeps it on.
    client.dispose();
    w.read(pageError);
    w.read(pageText);
    expect(told).toHaveLength(2);
    expect(last(layersHeard())).toEqual([]);
    expect(await client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['text'], text: true })).toMatchObject({
      ok: true,
    });
    expect(texts()).toHaveLength(1);
  });

  test('tells the running call’s line to a client that marks it, and that it goes at a stop, the test’s end and the run’s', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'layers']);
    const lines: RunningLine[] = [];
    const told: LaneViewLayer[] = [];
    const marked = runningLines(() => sessions, lines);
    const client = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async (layer) => void told.push(layer),
      marked,
    );
    const layersHeard = () => w.heard().flatMap((m) => (m.type === 'layers' ? [m.layers] : []));
    await watch(w, client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['events'] }));
    // The call log is asked for the line, though the client shows no call log.
    expect(last(layersHeard())).toEqual(['calls', 'events']);
    w.read(callLog('t0', "Click getByRole('button')", 7));
    w.read(callLog('t0', "Click getByRole('button')", 7, 'passed'));
    const at = { ref: 'ed-1', lane: 0, worker: 0 };
    const uri = 'file:///work/shop/tests/a.spec.ts';
    expect(lines).toEqual([{ ...at, call: { test: 't0', title: "Click getByRole('button')", uri, line: 6 } }]);
    expect(told).toEqual([]);
    w.read(callLog('t0', "Fill getByLabel('Name')", 9));
    expect(last(lines)).toEqual({ ...at, call: { test: 't0', title: "Fill getByLabel('Name')", uri, line: 8 } });
    // A stop has a mark of its own: the line goes, and a call log heard at the stop brings none back.
    stopAt(w, 1);
    marked.changed();
    expect(last(lines)).toEqual({ ...at, call: null });
    w.read(callLog('t0', 'Click', 4));
    expect(last(lines)).toEqual({ ...at, call: null });
    w.read({ type: 'running', stop: 1 });
    w.read(callLog('t0', 'Click', 5));
    expect(last(lines)).toMatchObject({ call: { line: 4 } });
    // A call with no place in the user's code leaves the line where the last placed call was.
    const placed = lines.length;
    w.read({
      type: 'lane-layer',
      test: 't0',
      layer: 'calls',
      log: { ...callLogOf('Expect', 5), call: { title: 'Expect', file: null, line: null } },
    });
    expect(lines).toHaveLength(placed);
    w.read(callLog('t0', 'Click', 6));
    // The test's end takes it, and a late call log of that test brings none back.
    w.read({ type: 'test-end', testId: 't0', status: 'passed', pausedMs: 0 });
    marked.changed();
    expect(last(lines)).toEqual({ ...at, call: null });
    const count = lines.length;
    w.read(callLog('t0', 'Click', 6));
    expect(lines).toHaveLength(count);
    // The next test's call, then the run's end.
    w.begin();
    w.read(callLog('t0', 'Goto', 2));
    expect(last(lines)).toMatchObject({ call: { line: 1 } });
    sessions.commandEnded('ed-1');
    marked.changed();
    expect(last(lines)).toEqual({ ...at, call: null });
  });

  test('tells no running line to a client that does not mark it, and none once it stops watching', async () => {
    const { sessions, join } = harness();
    const w = join(0, 0, ['view-lane', 'layers']);
    const lines: RunningLine[] = [];
    const plain = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async () => {},
      runningLines(
        () => sessions,
        lines,
        () => null,
      ),
    );
    const layersHeard = () => w.heard().flatMap((m) => (m.type === 'layers' ? [m.layers] : []));
    await watch(w, plain.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['events'] }));
    expect(last(layersHeard())).toEqual(['events']);
    w.read(callLog('t0', 'Click', 7));
    expect(lines).toEqual([]);
    plain.dispose();

    // A lane whose worker says no position keeps no line once its watch ends.
    const marks = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async () => {},
      runningLines(() => sessions, lines),
    );
    await watch(w, marks.watch({ ref: 'ed-1', lane: 0, on: true }));
    w.read(callLog('t0', 'Click', 7));
    expect(lines).toHaveLength(1);
    marks.dispose();
    expect(last(lines)).toEqual({ ref: 'ed-1', lane: 0, worker: 0, call: null });
    w.read(callLog('t0', 'Click', 8));
    expect(lines).toHaveLength(2);
  });

  test('shows a page it pins in place of its test’s, hears its pin, and lets go of it as the page closes or another worker takes the slot', async () => {
    const { sessions, sent, join } = harness();
    const w = join(0, 0, ['view-lane', 'pages']);
    const frames: LaneFrame[] = [];
    const client = new ClientLaneView(
      sessions,
      async (frame) => void frames.push(laneFrameMessage(frame)),
      () => 'VS Code',
    );
    const pins = () => w.heard().flatMap((m) => (m.type === 'pins' ? [m.pages] : []));
    const shown = () => last(sent)?.workers.find((worker) => worker.parallelIndex === 0);
    const pages = [
      { page: 'p1', url: 'https://shop.test/cart?step=2', width: 1280, height: 720, shown: true },
      { page: 'p2', url: 'https://pay.test/', width: 500, height: 600, shown: false },
    ];
    expect(await client.pin({ ref: 'ed-1', lane: 0, page: 'p2' })).toMatchObject({ ok: false });
    await watch(w, client.watch({ ref: 'ed-1', lane: 0, on: true }));
    w.read({ type: 'lane-pages', test: 't0', pages });
    expect(await waitFor(() => shown()?.pages)).toEqual([
      { ...pages[0], name: 'shop.test/cart', size: '1280×720' },
      { ...pages[1], name: 'pay.test', size: '500×600' },
    ]);
    expect(shown()).not.toHaveProperty('pinned');
    expect(await client.pin({ ref: 'ed-1', lane: 0, page: 'p3' })).toMatchObject({
      ok: false,
      message: 'That page of the worker is closed.',
    });
    expect(await client.pin({ ref: 'ed-1', lane: 0, page: 'p2' })).toMatchObject({ ok: true });
    expect(await waitFor(() => shown()?.pinned)).toBe('p2');
    expect(last(pins())).toEqual(['p2']);
    // The pinned page's frames alone reach the client, and a change of its layers keeps the pin.
    w.read({ ...laneFrame('t0', null, '/9j/AA=='), page: 'p1' } as RunToHub);
    w.read({ ...laneFrame('t0', null, '/9j/BB=='), page: 'p2', pinned: true } as RunToHub);
    expect(await waitFor(() => last(frames)?.['data' as keyof LaneFrame])).toBe('/9j/BB==');
    expect(frames).toHaveLength(1);
    expect(await client.watch({ ref: 'ed-1', lane: 0, on: true, layers: ['events'] })).toMatchObject({ ok: true });
    expect(sessions.lanePinOf(client.viewer, 'ed-1', 0)).toBe('p2');
    // At a stop, a pinned view takes no input; following the test again, it does.
    stopAt(w, 1);
    const since = await waitFor(() => shown()?.stop?.since);
    expect(client.takes({ ref: 'ed-1', worker: 0, since, events: [] })).toBe(false);
    expect(await client.pin({ ref: 'ed-1', lane: 0 })).toMatchObject({ ok: true });
    await waitFor(() => (shown()?.pinned ? undefined : true));
    expect(client.takes({ ref: 'ed-1', worker: 0, since, events: [] })).toBe(true);
    expect(last(pins())).toEqual([]);
    // The pinned page closes: the pin lets go, and the worker sends the lane's page again.
    await client.pin({ ref: 'ed-1', lane: 0, page: 'p2' });
    const asked = w.asked(true).length;
    w.read({ type: 'lane-pages', test: 't0', pages: [pages[0]!] });
    await waitFor(() => (shown()?.pinned ? undefined : true));
    expect(sessions.lanePinOf(client.viewer, 'ed-1', 0)).toBeUndefined();
    expect(last(pins())).toEqual([]);
    expect(w.asked(true).length).toBe(asked + 1);
    // Another worker takes the slot: the pages it lists are its own, and a pin of the one before lets go.
    w.read({ type: 'lane-pages', test: 't0', pages });
    await client.pin({ ref: 'ed-1', lane: 0, page: 'p2' });
    expect(sessions.lanePinOf(client.viewer, 'ed-1', 0)).toBe('p2');
    join(1, 0, ['view-lane', 'pages']);
    expect(sessions.lanePinOf(client.viewer, 'ed-1', 0)).toBeUndefined();
  });

  test('watches one lane at a time, and ends with the run', async () => {
    const { sessions, join } = harness();
    const first = join(0, 0);
    const second = join(1, 1);
    const client = new ClientLaneView(sessions, async () => {});
    await watch(first, client.watch({ ref: 'ed-1', lane: 0, on: true }));
    await watch(second, client.watch({ ref: 'ed-1', lane: 1, on: true }));
    expect(first.asked(false)).toHaveLength(1);
    expect(sessions.watchesLane(client.viewer, 'ed-1', 1)).toBe(true);
    sessions.commandEnded('ed-1');
    client.changed();
    expect(sessions.watchesLane(client.viewer, 'ed-1', 1)).toBe(false);
    expect(await client.watch({ ref: 'ed-1', lane: -1, on: true })).toMatchObject({ ok: false });
  });
});

describe('the running line of every lane', () => {
  const position = (test: string, title: string, line: number): RunToHub => ({
    type: 'position',
    testId: test,
    title,
    place: { file: 'tests/a.spec.ts', line },
  });
  const uri = 'file:///work/shop/tests/a.spec.ts';
  const positionsHeard = (w: { heard(): HubToRun[] }) =>
    w.heard().flatMap((m) => (m.type === 'positions' ? [m.on] : []));

  /** Sessions whose workers' positions go to running lines marked as `choice` says. */
  function marked(choice: () => RunningLinesChoice | null, paceMs = 0) {
    const told: RunningLine[] = [];
    let lines: RunningLines | null = null;
    const run = harness(2000, 40, {
      wantsPositions: () => lines?.wantsPositions() ?? false,
      position: (at, call) => lines?.fromPosition(at, call),
    });
    lines = runningLines(() => run.sessions, told, choice, paceMs);
    return { ...run, told, lines };
  }

  test('marks each lane from its worker’s positions, the watched lane’s from its call log, until its test stops or ends', async () => {
    let choice: RunningLinesChoice = 'all';
    const { sessions, join, told, lines } = marked(() => choice);
    const features: RunFeature[] = ['view-lane', 'layers', 'positions'];
    const w0 = join(0, 0, features);
    const w1 = join(1, 1, features);
    const older = join(2, 2, ['view-lane', 'layers']);
    // A worker whose reporter says positions is asked for them; an older one is not.
    expect(positionsHeard(w0)).toEqual([true]);
    expect(positionsHeard(older)).toEqual([]);
    w1.read(position('t1', 'Click', 7));
    expect(told).toEqual([{ ref: 'ed-1', lane: 1, worker: 1, call: { test: 't1', title: 'Click', uri, line: 6 } }]);
    // A position of a test the lane no longer runs marks nothing.
    w1.read(position('t0', 'Fill', 9));
    expect(told).toHaveLength(1);
    // The watched lane follows its call log, whatever its worker's positions say.
    const client = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async () => {},
      lines,
    );
    await watch(w0, client.watch({ ref: 'ed-1', lane: 0, on: true }));
    w0.read(callLog('t0', 'Goto', 3));
    w0.read(position('t0', 'Goto', 30));
    expect(last(told)).toEqual({ ref: 'ed-1', lane: 0, worker: 0, call: { test: 't0', title: 'Goto', uri, line: 2 } });
    // Once its watch ends, its positions take over, its line staying until then.
    const count = told.length;
    client.dispose();
    expect(told).toHaveLength(count);
    w0.read(position('t0', 'Check', 12));
    expect(last(told)).toMatchObject({ lane: 0, call: { title: 'Check', line: 11 } });
    // A stop has a mark of its own; a test's end and a worker that leaves take the line too.
    stopAt(w1, 1);
    lines.changed();
    expect(last(told)).toEqual({ ref: 'ed-1', lane: 1, worker: 1, call: null });
    w0.read({ type: 'test-end', testId: 't0', status: 'passed', pausedMs: 0 });
    lines.changed();
    expect(last(told)).toEqual({ ref: 'ed-1', lane: 0, worker: 0, call: null });
    w0.begin();
    w0.read(position('t0', 'Goto', 3));
    w0.socket.destroy();
    await new Promise((r) => setTimeout(r, 0));
    lines.changed();
    expect(last(told)).toEqual({ ref: 'ed-1', lane: 0, worker: 0, call: null });
    // `watched` asks no worker for positions, and `all` again asks them once more.
    choice = 'watched';
    lines.switched();
    sessions.positionsChanged();
    expect(positionsHeard(w1)).toEqual([true, false]);
    choice = 'all';
    sessions.positionsChanged();
    expect(positionsHeard(w1)).toEqual([true, false, true]);
  });

  test('takes away the lines the setting no longer marks: each but the watched lane’s with watched, all with off', async () => {
    let choice: RunningLinesChoice = 'all';
    const { sessions, join, told, lines } = marked(() => choice);
    const w0 = join(0, 0, ['view-lane', 'layers', 'positions']);
    const w1 = join(1, 1, ['view-lane', 'layers', 'positions']);
    const client = new ClientLaneView(
      sessions,
      async () => {},
      undefined,
      async () => {},
      lines,
    );
    await watch(w0, client.watch({ ref: 'ed-1', lane: 0, on: true }));
    w0.read(callLog('t0', 'Goto', 3));
    w1.read(position('t1', 'Click', 7));
    expect(told.map((line) => line.lane)).toEqual([0, 1]);
    choice = 'watched';
    lines.switched();
    expect(last(told)).toEqual({ ref: 'ed-1', lane: 1, worker: 1, call: null });
    // A worker asked for none is heard no more, though one is said before it hears so.
    w1.read(position('t1', 'Click', 8));
    expect(told).toHaveLength(3);
    choice = 'off';
    lines.switched();
    await client.switched();
    expect(last(told)).toEqual({ ref: 'ed-1', lane: 0, worker: 0, call: null });
    // With none marked, the watch asks no call log.
    const layersHeard = w0.heard().flatMap((m) => (m.type === 'layers' ? [m.layers] : []));
    expect(last(layersHeard)).toEqual([]);
  });

  test('keeps the next test’s line waiting to be told, though the line shown before it went', async () => {
    const { join, told, lines } = marked(() => 'all', 40);
    const w = join(0, 0, ['view-lane', 'layers', 'positions']);
    w.read(position('t0', 'Click', 5));
    w.read({ type: 'test-end', testId: 't0', status: 'passed', pausedMs: 0 });
    lines.changed();
    w.read({
      type: 'test-begin',
      testId: 't9',
      title: ['b'],
      file: 'tests/a.spec.ts',
      line: 1,
      project: '',
      retry: 0,
      cannotPause: null,
    });
    w.read(position('t9', 'Fill', 6));
    // Another worker's change comes before the pace ends.
    lines.changed();
    await waitFor(() => (told.length > 1 ? true : undefined));
    expect(told.map((line) => line.call?.title ?? null)).toEqual(['Click', 'Fill']);
  });

  test('tells the lines that changed together, once a pace at most', async () => {
    const { join, told } = marked(() => 'all', 40);
    const workers = [0, 1, 2, 3].map((i) => join(i, i, ['view-lane', 'layers', 'positions']));
    workers.forEach((w, i) => w.read(position(`t${i}`, 'Click', 5)));
    // The first goes at once, the three that came within the pace together at its end.
    expect(told.map((line) => line.lane)).toEqual([0]);
    workers[0]!.read(position('t0', 'Fill', 6));
    workers[0]!.read(position('t0', 'Check', 7));
    await waitFor(() => (told.length > 1 ? true : undefined));
    expect(told.map((line) => [line.lane, line.call?.title])).toEqual([
      [0, 'Click'],
      [1, 'Click'],
      [2, 'Click'],
      [3, 'Click'],
      [0, 'Check'],
    ]);
  });
});

describe('a lane the editor client watches, through the language server', () => {
  let dir = '';
  let svc: Service;
  let without: Service;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-lane-lsp-')));
    writeRunWorkspace(dir);
    svc = await service(dir, true);
    without = await service(dir, false);
  });

  afterAll(() => {
    svc?.stop();
    without?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('sends a watched lane’s frames, and takes its input at a stop; a client that shows no stop watches none', async () => {
    const frames: LaneFrame[] = [];
    svc.client.onNotification('piwi/laneFrame', (frame: LaneFrame) => void frames.push(frame));
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 0,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane'],
    });
    try {
      worker.begin();
      expect(await waitFor(() => svc.latest(ref)?.workers[0])).toMatchObject({ watchable: true });
      const watching = svc.client.sendRequest('piwi/laneView', { ref, lane: 0, on: true });
      const asked = await worker.next('request');
      expect(asked).toMatchObject({ what: 'view-lane', on: true });
      worker.send({ type: 'answer', request: asked.request, what: 'view-lane', value: { ok: true, message: 'On.' } });
      expect(await watching).toMatchObject({ ok: true });
      worker.send({ type: 'lane-frame', test: 'id-adds a mug', stop: null, width: 800, height: 600, data: '/9j/AA==' });
      expect(await waitFor(() => last(frames))).toMatchObject({
        ref,
        lane: 0,
        worker: 0,
        test: 'id-adds a mug',
        since: null,
      });
      worker.stopAt(1, 4);
      const since = await waitFor(() => svc.latest(ref)?.workers[0]?.stop?.since);
      const input = svc.client.sendRequest('piwi/pageInput', {
        ref,
        worker: 0,
        since,
        events: [{ type: 'mouse', action: 'move', x: 1, y: 1 }],
      });
      const played = await worker.next('request', 1);
      expect(played).toMatchObject({ what: 'input', stop: 1 });
      const menu = { kind: 'menu', x: 1, y: 1, back: false, forward: false } as const;
      worker.send({
        type: 'answer',
        request: played.request,
        what: 'input',
        value: { ok: true, message: 'Played.', overlay: menu },
      });
      // The editor client draws no overlay: its answer stays the same.
      expect(await input).toEqual({ ok: true, message: 'Played.' });
      expect(await without.client.sendRequest('piwi/laneView', { ref, lane: 0, on: true })).toEqual({
        ok: false,
        message: 'This client does not show running tests.',
      });
    } finally {
      worker.socket.destroy();
    }
  });

  test('sends a watched lane’s frames as bytes on the lane stream while it is open, on the connection once it closes', async () => {
    const frames: LaneFrame[] = [];
    svc.client.onNotification('piwi/laneFrame', (frame: LaneFrame) => void frames.push(frame));
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 0,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane'],
    });
    let stream: http.IncomingMessage | null = null;
    try {
      worker.begin();
      expect(await waitFor(() => svc.latest(ref)?.workers[0])).toMatchObject({ watchable: true });
      const given = await svc.client.sendRequest<LaneStreamResult>('piwi/laneStream');
      expect(given.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/lane-stream$/);
      const elsewhere = await new Promise<http.IncomingMessage>((resolve, reject) =>
        http
          .get(given.url!, { headers: { Authorization: `Bearer ${given.token}`, Host: 'piwi.example' } }, resolve)
          .on('error', reject),
      );
      elsewhere.resume();
      expect(elsewhere.statusCode).toBe(403);
      stream = await new Promise<http.IncomingMessage>((resolve, reject) =>
        http.get(given.url!, { headers: { Authorization: `Bearer ${given.token}` } }, resolve).on('error', reject),
      );
      expect(stream.statusCode).toBe(200);
      const records: Array<{ header: Record<string, unknown>; data: Uint8Array }> = [];
      const take = runChannelReader(
        () => {},
        (header, data) => records.push({ header, data }),
        () => {},
      );
      stream.on('data', (chunk: Buffer) => take(new Uint8Array(chunk)));
      const watching = svc.client.sendRequest('piwi/laneView', { ref, lane: 0, on: true });
      const asked = await worker.next('request');
      worker.send({ type: 'answer', request: asked.request, what: 'view-lane', value: { ok: true, message: 'On.' } });
      expect(await watching).toMatchObject({ ok: true });
      worker.send({ type: 'lane-frame', test: 'id-adds a mug', stop: null, width: 800, height: 600, data: '/9j/AA==' });
      const record = await waitFor(() => records[0]);
      expect(record.header).toEqual({
        type: 'lane-frame',
        ref,
        lane: 0,
        worker: 0,
        test: 'id-adds a mug',
        since: null,
        width: 800,
        height: 600,
      });
      expect(Buffer.from(record.data).toString('base64')).toBe('/9j/AA==');
      const before = frames.length;
      // Another ask closes the stream: the frames go on the connection until one opens with its token.
      const ended = new Promise<void>((resolve) => stream!.on('end', resolve));
      await svc.client.sendRequest<LaneStreamResult>('piwi/laneStream');
      await ended;
      worker.send({ type: 'lane-frame', test: 'id-adds a mug', stop: null, width: 800, height: 600, data: '/9j/AQ==' });
      expect(await waitFor(() => (frames.length > before ? last(frames) : undefined))).toMatchObject({
        test: 'id-adds a mug',
        data: '/9j/AQ==',
      });
      expect(records).toHaveLength(1);
    } finally {
      stream?.destroy();
      worker.socket.destroy();
    }
  });
});

describe('a lane’s layers the editor client asks for, through the language server', () => {
  let dir = '';
  let svc: Service;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-lane-layers-lsp-')));
    writeRunWorkspace(dir);
    svc = await service(dir, true);
  });

  afterAll(() => {
    svc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('tells the client each layer it asked for as `piwi/laneLayer`, and none it did not', async () => {
    const layers: LaneViewLayer[] = [];
    svc.client.onNotification('piwi/laneLayer', (layer: LaneViewLayer) => void layers.push(layer));
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 0,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'layers'],
    });
    try {
      worker.begin();
      expect(await waitFor(() => svc.latest(ref)?.workers[0])).toMatchObject({ watchable: true, layers: true });
      const watching = svc.client.sendRequest('piwi/laneView', { ref, lane: 0, on: true, layers: ['events'] });
      const asked = await worker.next('request');
      worker.send({ type: 'answer', request: asked.request, what: 'view-lane', value: { ok: true, message: 'On.' } });
      expect(await watching).toMatchObject({ ok: true });
      expect(await worker.next('layers')).toEqual({ type: 'layers', layers: ['events'] });
      worker.send({ ...pageText, test: 'id-adds a mug' });
      worker.send({ ...pageError, test: 'id-adds a mug' });
      expect(await waitFor(() => last(layers))).toEqual({
        ref,
        lane: 0,
        worker: 0,
        test: 'id-adds a mug',
        layer: 'events',
        event: { kind: 'page-error', text: 'boom' },
        at: AT,
      });
      expect(layers).toHaveLength(1);
    } finally {
      worker.socket.destroy();
    }
  });
});

describe('the running line, through the language server', () => {
  let dir = '';
  let marks: Service;
  let plain: Service;

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-running-line-lsp-')));
    writeRunWorkspace(dir);
    marks = await service(dir, true, {}, { runningLine: true });
    plain = await service(dir, true);
  });

  afterAll(() => {
    marks?.stop();
    plain?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function watched(svc: Service, lines: RunningLine[]) {
    svc.client.onNotification('piwi/runningLine', (line: RunningLine) => void lines.push(line));
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 0,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'layers'],
    });
    worker.begin();
    await waitFor(() => svc.latest(ref)?.workers[0]?.test ?? undefined);
    const watching = svc.client.sendRequest('piwi/laneView', { ref, lane: 0, on: true, layers: ['events'] });
    const asked = await worker.next('request');
    worker.send({ type: 'answer', request: asked.request, what: 'view-lane', value: { ok: true, message: 'On.' } });
    await watching;
    const layers = await worker.next('layers');
    return { ref, worker, layers };
  }

  test('goes to a client that marks it, as `piwi/runningLine`, and to no other', async () => {
    const lines: RunningLine[] = [];
    const { ref, worker, layers } = await watched(marks, lines);
    try {
      expect(layers).toEqual({ type: 'layers', layers: ['calls', 'events'] });
      const test = marks.latest(ref)!.workers[0]!.test!.id;
      worker.send(callLog(test, 'Click', 4));
      expect(await waitFor(() => last(lines))).toEqual({
        ref,
        lane: 0,
        worker: 0,
        call: { test, title: 'Click', uri: pathToFileURL(path.join(dir, 'tests/a.spec.ts')).href, line: 3 },
      });
      await marks.client.sendRequest('piwi/laneView', { ref, lane: 0, on: false });
      expect(await waitFor(() => (last(lines)?.call === null ? last(lines) : undefined))).toMatchObject({ ref });
    } finally {
      worker.socket.destroy();
    }

    const none: RunningLine[] = [];
    const other = await watched(plain, none);
    try {
      expect(other.layers).toEqual({ type: 'layers', layers: ['events'] });
      other.worker.send(callLog(plain.latest(other.ref)!.workers[0]!.test!.id, 'Click', 4));
      await new Promise((r) => setTimeout(r, 100));
      expect(none).toEqual([]);
    } finally {
      other.worker.socket.destroy();
    }
  });
});

describe('a lane watched on the hub', () => {
  let dir = '';
  let svc: Service;
  let hub: { url: string; token: string };

  beforeAll(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-run-lanes-')));
    writeRunWorkspace(dir);
    svc = await service(dir, true);
    hub = (await waitFor(() => svc.published[0] ?? undefined)).hub!;
  });

  afterAll(() => {
    svc?.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function paired() {
    const socket = new WebSocket(hub.url, { origin: ORIGIN });
    const messages: HubMessage[] = [];
    socket.on('message', (data) => {
      const message = parseHubMessage(String(data));
      if (message) messages.push(message);
    });
    await new Promise((resolve) => socket.on('open', resolve));
    const send = (message: object) => socket.send(JSON.stringify(message));
    const answer = (id: number) =>
      waitFor(() => messages.find((m): m is HubAnswer => m.type === 'answer' && m.id === id));
    send({ type: 'hello', token: hub.token });
    const welcome = await waitFor(() => messages.find((m) => m.type === 'welcome'));
    send({ type: 'subscribe', id: 1 });
    await answer(1);
    return {
      socket,
      welcome,
      send,
      answer,
      session: (ref: string) =>
        messages
          .filter((m): m is Extract<HubMessage, { type: 'session' }> => m.type === 'session' && m.session.ref === ref)
          .pop()?.session as HubSession | undefined,
      lanes: () => messages.filter((m): m is HubLaneFrameMessage => m.type === 'lane-frame' && 'data' in m),
      layers: () => messages.filter((m) => m.type === 'lane-layer'),
      attempts: (ref: string) =>
        messages.flatMap((m) => (m.type === 'attempt' && m.ref === ref ? [{ ...m.attempt, started: m.started }] : [])),
    };
  }

  test('sends a lane’s layers to the connections that asked for them alone', async () => {
    const [a, b] = [await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 1,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'layers'],
    });
    worker.begin();
    try {
      expect(a.welcome).toMatchObject({ features: expect.arrayContaining(['layers']) });
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true, layers: ['events'] });
      const asked = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      expect(await a.answer(2)).toMatchObject({ ok: true });
      b.send({ type: 'watch', id: 3, ref, lane: 0, on: true });
      await b.answer(3);
      expect(await worker.next('layers')).toEqual({ type: 'layers', layers: ['events'] });
      worker.send({ ...pageError, test: 'id-adds a mug' });
      const [layer] = await waitFor(() => (a.layers().length ? a.layers() : undefined));
      expect(layer).toEqual({
        type: 'lane-layer',
        ref,
        lane: 0,
        worker: 1,
        test: 'id-adds a mug',
        layer: 'events',
        event: { kind: 'page-error', text: 'boom' },
        at: AT,
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(b.layers()).toEqual([]);

      // A watch that lists the page's text asks for it now: the layers listing it anew take it, and the worker hears
      // no request of it for the watches that come within a moment, then one.
      const texts = () => worker.heard.filter((m) => m.type === 'request' && m.what === 'text');
      a.send({ type: 'watch', id: 4, ref, lane: 0, on: true, layers: ['events', 'text'] });
      expect(await a.answer(4)).toMatchObject({ ok: true });
      expect(await worker.next('layers', 1)).toEqual({ type: 'layers', layers: ['events', 'text'] });
      a.send({ type: 'watch', id: 5, ref, lane: 0, on: true, layers: ['events', 'text'] });
      await a.answer(5);
      await new Promise((r) => setTimeout(r, 1100));
      expect(texts()).toEqual([]);
      a.send({ type: 'watch', id: 6, ref, lane: 0, on: true, layers: ['events', 'text'] });
      await a.answer(6);
      await waitFor(() => texts()[0]);
      expect(worker.heard.filter((m) => m.type === 'layers')).toHaveLength(2);
    } finally {
      worker.socket.destroy();
      a.socket.close();
      b.socket.close();
    }
  });

  test('offers Record at a stop a Take over reached to the connection watching the lane alone, and starts it there', async () => {
    const [a, b] = [await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 0,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane'],
    });
    worker.begin();
    try {
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      // Take over: watch the lane, then pause the test at its next call, which stops where no pause bar shows.
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true });
      const asked = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      expect(await a.answer(2)).toMatchObject({ ok: true });
      a.send({ type: 'runControl', id: 3, ref, action: 'pause' });
      await a.answer(3);
      worker.stopAt(1, 4);
      const stop = await waitFor(() => a.session(ref)?.workers[0]?.stop ?? undefined);
      expect(stop.intents).toContain('record');
      expect((await waitFor(() => b.session(ref)?.workers[0]?.stop ?? undefined)).intents).not.toContain('record');
      b.send({ type: 'record', id: 4, ref, since: stop.since });
      expect(await b.answer(4)).toMatchObject({ ok: false });
      a.send({ type: 'record', id: 5, ref, since: stop.since });
      const record = await worker.next('request', 1);
      expect(record).toMatchObject({ what: 'record', stop: 1 });
    } finally {
      worker.socket.destroy();
      a.socket.close();
      b.socket.close();
    }
  });

  test('lets a connection watching a lane assist its running test, names it to the others, and plays its input', async () => {
    const [a, b] = [await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 3,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'assist'],
    });
    worker.begin();
    try {
      expect(a.welcome).toMatchObject({ features: expect.arrayContaining(['assist']) });
      expect(await waitFor(() => a.session(ref)?.workers[0]?.intents)).toContain('assist');
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true });
      const watched = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (watched as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      await a.answer(2);
      a.send({ type: 'assist', id: 3, ref, lane: 0, on: true });
      const asked = await worker.next('request', 1);
      expect(asked).toMatchObject({ what: 'assist', test: 'id-adds a mug', on: true });
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'assist',
        value: { ok: true, message: 'The test is assisted.' },
      });
      expect(await a.answer(3)).toMatchObject({ ok: true });
      expect(await waitFor(() => a.session(ref)?.workers[0]?.assistant)).toMatchObject({ kind: 'picker', self: true });
      const others = await waitFor(() => b.session(ref)?.workers[0]?.assistant);
      expect(others).toEqual({ kind: 'picker', name: 'Piwi Picker' });

      const events = [{ type: 'key', action: 'press', key: 'Enter' }];
      b.send({ type: 'input', id: 4, ref, worker: 3, test: 'id-adds a mug', events });
      expect(await b.answer(4)).toEqual(expect.objectContaining({ ok: false, message: 'Assist the test first.' }));
      a.send({ type: 'input', id: 5, ref, worker: 3, test: 'id-adds a mug', events });
      const input = await worker.next('request', 2);
      expect(input).toMatchObject({ what: 'assist-input', test: 'id-adds a mug', events });
      worker.send({
        type: 'answer',
        request: (input as { request: number }).request,
        what: 'assist-input',
        value: { ok: true, message: 'Played 1 event.', overlay: { kind: 'pointer', cursor: 'pointer', title: 'Help' } },
      });
      // What the input showed that the frames do not carry goes to the person whose input it was.
      expect(await a.answer(5)).toMatchObject({
        ok: true,
        message: 'Played 1 event.',
        overlay: { kind: 'pointer', cursor: 'pointer', title: 'Help' },
      });
    } finally {
      worker.socket.destroy();
      a.socket.close();
      b.socket.close();
    }
  });

  test('says it shows lanes, offers watch for a worker that can, and sends its frames to its watchers alone', async () => {
    const [a, b] = [await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 2,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane'],
    });
    worker.begin();
    try {
      expect(a.welcome).toMatchObject({ features: expect.arrayContaining(['lanes']) });
      expect(await waitFor(() => a.session(ref)?.workers[0]?.intents)).toContain('watch');
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true });
      const asked = await worker.next('request');
      expect(asked).toMatchObject({ what: 'view-lane', on: true });
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      expect(await a.answer(2)).toMatchObject({ ok: true });
      worker.send({
        type: 'lane-frame',
        test: 'id-adds a mug',
        stop: null,
        width: 1280,
        height: 720,
        data: '/9j/4A==',
      });
      const [frame] = await waitFor(() => (a.lanes().length ? a.lanes() : undefined));
      expect(frame).toEqual({
        type: 'lane-frame',
        ref,
        lane: 0,
        worker: 2,
        test: 'id-adds a mug',
        since: null,
        width: 1280,
        height: 720,
        data: '/9j/4A==',
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(b.lanes()).toEqual([]);
      // The last viewer's connection closes: the worker turns its lane view off.
      a.socket.close();
      await waitFor(() =>
        worker.heard.some((m) => m.type === 'request' && m.what === 'view-lane' && !m.on) ? true : undefined,
      );
    } finally {
      worker.socket.destroy();
      a.socket.close();
      b.socket.close();
    }
  });

  test('tells a worker that lists bytes to send its images as run records, and sends them on as base64', async () => {
    const a = await paired();
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 3,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.80.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'bytes'],
    });
    worker.begin();
    try {
      expect(await worker.next('bytes')).toEqual({ type: 'bytes' });
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true });
      const asked = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      await a.answer(2);
      const data = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x0a, 0x00]);
      worker.record({ type: 'lane-frame', test: 'id-adds a mug', stop: null, width: 1280, height: 720, data });
      const [frame] = await waitFor(() => (a.lanes().length ? a.lanes() : undefined));
      expect(frame).toMatchObject({ worker: 3, width: 1280, height: 720, data: Buffer.from(data).toString('base64') });
      // A line after the record still reads.
      worker.send({ type: 'lane-frame', test: 'id-adds a mug', stop: null, width: 640, height: 400, data: '/9j/4A==' });
      await waitFor(() => (a.lanes().length > 1 ? true : undefined));
      expect(a.lanes()[1]).toMatchObject({ width: 640, data: '/9j/4A==' });
    } finally {
      worker.socket.destroy();
      a.socket.close();
    }
  });

  test('sends a pinned page’s frames to the viewers that pinned it alone, and lists the lane’s pages', async () => {
    const [a, b] = [await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 5,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.80.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'pages'],
    });
    worker.begin();
    const answerView = async (after: number) => {
      const asked = await worker.next('request', after);
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
    };
    try {
      expect(a.welcome).toMatchObject({ features: expect.arrayContaining(['pages']) });
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true });
      await answerView(0);
      expect(await a.answer(2)).toMatchObject({ ok: true });
      // The lane view began: the worker hears the pins, none yet, which asks it for the lane's pages.
      expect(await worker.next('pins')).toEqual({ type: 'pins', pages: [] });
      const pages = [
        { page: 'p1', url: 'https://shop.test/cart', width: 1280, height: 720, shown: true },
        { page: 'p2', url: 'https://pay.test/?token=hunter2', width: 500, height: 600, shown: false },
      ];
      worker.send({ type: 'lane-pages', test: 'id-adds a mug', pages });
      const listed = await waitFor(() => a.session(ref)?.workers[0]?.pages);
      expect(listed.map((page) => page.page)).toEqual(['p1', 'p2']);
      expect(JSON.stringify(listed)).not.toContain('hunter2');
      b.send({ type: 'watch', id: 3, ref, lane: 0, on: true, page: 'p2' });
      expect(await b.answer(3)).toMatchObject({ ok: true });
      expect(await worker.next('pins', 1)).toEqual({ type: 'pins', pages: ['p2'] });
      const frame = { type: 'lane-frame', test: 'id-adds a mug', stop: null, width: 1280, height: 720 } as const;
      worker.send({ ...frame, data: '/9j/4A==', page: 'p1' });
      worker.send({ ...frame, width: 500, height: 600, data: '/9j/4B==', page: 'p2', pinned: true });
      await waitFor(() => (a.lanes().length && b.lanes().length ? true : undefined));
      await new Promise((r) => setTimeout(r, 150));
      expect(a.lanes().map((m) => [m.page, m.data])).toEqual([['p1', '/9j/4A==']]);
      expect(b.lanes().map((m) => [m.page, m.data])).toEqual([['p2', '/9j/4B==']]);
      expect(b.lanes()[0]).not.toHaveProperty('pinned');
      // Unpinned again, b's frames are the lane's: the worker hears no pin.
      b.send({ type: 'watch', id: 4, ref, lane: 0, on: true });
      await b.answer(4);
      expect(await worker.next('pins', 2)).toEqual({ type: 'pins', pages: [] });
    } finally {
      worker.socket.destroy();
      a.socket.close();
      b.socket.close();
    }
  });

  test('tells the worker the pace its viewers ask: the fastest and largest of the lane’s, and each pinned page’s', async () => {
    const [a, b, c] = [await paired(), await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 7,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.80.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'pages', 'pace'],
    });
    worker.begin();
    const tile = { fps: 5, width: 320, height: 200 };
    const focused = { fps: 15, width: 1280, height: 800 };
    try {
      expect(a.welcome).toMatchObject({ features: expect.arrayContaining(['pace']) });
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true, pace: tile });
      const asked = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      expect(await a.answer(2)).toMatchObject({ ok: true });
      expect(await worker.next('pace')).toEqual({ type: 'pace', lane: tile, pins: [] });
      // A viewer that names no pace counts as a stop's own view: 10 frames a second, at most 1280 by 800.
      b.send({ type: 'watch', id: 3, ref, lane: 0, on: true });
      await b.answer(3);
      expect(await worker.next('pace', 1)).toEqual({
        type: 'pace',
        lane: { fps: 10, width: 1280, height: 800 },
        pins: [],
      });
      // The same pace asked again tells the worker nothing.
      a.send({ type: 'watch', id: 4, ref, lane: 0, on: true, pace: tile });
      await a.answer(4);
      // Both pin pages: the lane goes at a tile's pace, for its filmstrip, and each page at its viewers' pace.
      b.send({ type: 'watch', id: 5, ref, lane: 0, on: true, page: 'p2', pace: tile });
      await b.answer(5);
      a.send({ type: 'watch', id: 6, ref, lane: 0, on: true, page: 'p1', pace: focused });
      await a.answer(6);
      c.send({ type: 'watch', id: 7, ref, lane: 0, on: true, page: 'p2', pace: { fps: 8, width: 160, height: 600 } });
      await c.answer(7);
      expect(await worker.next('pace', 4)).toEqual({
        type: 'pace',
        lane: { fps: 5, width: 320, height: 200 },
        pins: [
          { page: 'p1', ...focused },
          { page: 'p2', fps: 8, width: 320, height: 600 },
        ],
      });
      expect(worker.heard.filter((m) => m.type === 'pace')).toHaveLength(5);
      // A pace no viewer may ask is refused, and changes nothing.
      c.send({ type: 'watch', id: 8, ref, lane: 0, on: true, pace: { fps: 60, width: 320, height: 200 } });
      expect(await c.answer(8)).toMatchObject({ ok: false, message: expect.stringContaining('15') });
      // The last viewer of p2 goes: its pin goes with it.
      b.socket.close();
      c.socket.close();
      expect(await worker.next('pace', 6)).toEqual({
        type: 'pace',
        lane: { fps: 5, width: 320, height: 200 },
        pins: [{ page: 'p1', ...focused }],
      });
      // A viewer that names the quality of a moving page's frames: the worker hears it with the page's pace.
      a.send({ type: 'watch', id: 9, ref, lane: 0, on: true, page: 'p1', pace: { ...focused, quality: 85 } });
      await a.answer(9);
      expect(await worker.next('pace', 7)).toEqual({
        type: 'pace',
        lane: { fps: 5, width: 320, height: 200 },
        pins: [{ page: 'p1', ...focused, quality: 85 }],
      });
    } finally {
      worker.socket.destroy();
      for (const viewer of [a, b, c]) viewer.socket.close();
    }
  });

  test('sends each connection a lane’s frames at the pace it asked', async () => {
    const [fast, slow] = [await paired(), await paired()];
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 9,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.80.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'pages', 'pace'],
    });
    worker.begin();
    try {
      await waitFor(() => fast.session(ref)?.workers[0]?.intents);
      fast.send({ type: 'watch', id: 2, ref, lane: 0, on: true, pace: { fps: 15, width: 1280, height: 800 } });
      const asked = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      await fast.answer(2);
      slow.send({ type: 'watch', id: 3, ref, lane: 0, on: true, pace: { fps: 1, width: 320, height: 200 } });
      await slow.answer(3);
      // 75 frames over a second and a half: 15 a second is more than a stop's own view's 10.
      for (let n = 0; n < 75; n++) {
        worker.send({
          type: 'lane-frame',
          test: 'id-adds a mug',
          stop: null,
          width: 1280,
          height: 720,
          data: '/9j/4A==',
        });
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 100));
      expect(fast.lanes().length).toBeGreaterThan(19);
      expect(slow.lanes().length).toBeLessThan(4);
    } finally {
      worker.socket.destroy();
      fast.socket.close();
      slow.socket.close();
    }
  });

  test('tells each attempt of a run as it begins and ends, and a connection that comes later the ones before', async () => {
    const a = await paired();
    const { ref, channel } = await svc.command();
    const before = Date.now();
    const first = new FakeWorker(channel.path, dir).attach(channel.token, ref, 0);
    const second = new FakeWorker(channel.path, dir).attach(channel.token, ref, 1);
    try {
      expect(a.welcome).toMatchObject({ features: expect.arrayContaining(['attempts']) });
      first.begin('adds a mug');
      second.begin('empties the cart');
      await waitFor(() => (a.attempts(ref).length === 2 ? true : undefined));
      const started = (await waitFor(() => a.session(ref)?.started))!;
      const running = a.attempts(ref);
      expect(running.every((attempt) => attempt.started === started)).toBe(true);
      expect(started).toBeLessThanOrEqual(running[0]!.began);
      expect(
        running.map(({ n, lane, test, title, ended, status, ok }) => ({ n, lane, test, title, ended, status, ok })),
      ).toEqual([
        { n: 0, lane: 0, test: 'id-adds a mug', title: 'cart › adds a mug', ended: null, status: null, ok: null },
        {
          n: 1,
          lane: 1,
          test: 'id-empties the cart',
          title: 'cart › empties the cart',
          ended: null,
          status: null,
          ok: null,
        },
      ]);
      expect(running[0]!.began).toBeGreaterThanOrEqual(before);
      expect(started).toBeGreaterThanOrEqual(before);
      first.send({ type: 'test-end', testId: 'id-adds a mug', status: 'failed', pausedMs: 300 });
      await waitFor(() => (a.attempts(ref).length === 3 ? true : undefined));
      expect(a.attempts(ref)[2]).toMatchObject({ n: 0, status: 'failed', ok: false, pausedMs: 300 });
      // The second worker leaves before its test ended: its attempt ends as interrupted.
      second.socket.destroy();
      await waitFor(() => (a.attempts(ref).length === 4 ? true : undefined));
      expect(a.attempts(ref)[3]).toMatchObject({ n: 1, lane: 1, status: 'interrupted', ok: false });
      // A connection that subscribes later hears the run's attempts as they stand.
      const b = await paired();
      await waitFor(() => (b.attempts(ref).length === 2 ? true : undefined));
      expect(b.attempts(ref).map(({ n, status }) => [n, status])).toEqual([
        [0, 'failed'],
        [1, 'interrupted'],
      ]);
      expect(b.attempts(ref)[0]!.ended).toBeGreaterThanOrEqual(b.attempts(ref)[0]!.began);
      b.socket.close();
    } finally {
      first.socket.destroy();
      second.socket.destroy();
      a.socket.close();
    }
  });

  test('tells no pace to a worker whose reporter does not take one', async () => {
    const a = await paired();
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 8,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.80.0',
      takes: [...RUN_TAKES],
      features: ['view-lane', 'pages'],
    });
    worker.begin();
    try {
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true, pace: { fps: 5, width: 320, height: 200 } });
      const asked = await worker.next('request');
      worker.send({
        type: 'answer',
        request: (asked as { request: number }).request,
        what: 'view-lane',
        value: { ok: true, message: 'The live view is on.' },
      });
      expect(await a.answer(2)).toMatchObject({ ok: true });
      await worker.next('pins');
      expect(worker.heard.filter((m) => m.type === 'pace')).toEqual([]);
    } finally {
      worker.socket.destroy();
      a.socket.close();
    }
  });

  test('refuses a pin for a worker whose reporter does not list its pages', async () => {
    const a = await paired();
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir);
    worker.send({
      type: 'run-attach',
      token: channel.token,
      ref,
      cwd: dir,
      workerIndex: 6,
      parallelIndex: 0,
      pid: process.pid,
      playwright: '1.64.1',
      reporter: '0.70.0',
      takes: [...RUN_TAKES],
      features: ['view-lane'],
    });
    worker.begin();
    try {
      await waitFor(() => a.session(ref)?.workers[0]?.intents);
      a.send({ type: 'watch', id: 2, ref, lane: 0, on: true, page: 'p2' });
      expect(await a.answer(2)).toMatchObject({ ok: false, message: expect.stringContaining('pin a page') });
      expect(worker.heard.filter((m) => m.type === 'pins' || m.type === 'request')).toEqual([]);
    } finally {
      worker.socket.destroy();
      a.socket.close();
    }
  });

  test('tells a worker that does not list bytes nothing of them', async () => {
    const { ref, channel } = await svc.command();
    const worker = new FakeWorker(channel.path, dir).attach(channel.token, ref, 4);
    try {
      await waitFor(() => (worker.heard.some((m) => m.type === 'attached') ? true : undefined));
      await new Promise((r) => setTimeout(r, 100));
      expect(worker.heard.filter((m) => m.type === 'bytes')).toEqual([]);
    } finally {
      worker.socket.destroy();
    }
  });
});
