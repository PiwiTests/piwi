import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RUNNING_TRACE_REREAD_MS } from '../../server/utils/running-trace';
import { readZipEntries } from '../../app/utils/trace-zip';
import {
  LANE_TRACE_EMPTY,
  LANE_TRACE_TOO_LARGE,
  LANE_TRACE_UNREADABLE,
  MAX_LANE_TRACE_BYTES,
  desktopLaneTrace,
  laneTraceAction,
  laneTraceNetwork,
  readLaneTrace,
} from '../../server/utils/desktop-lane-trace';

/**
 * The desktop app's trace view of a lane's running test (`server/utils/desktop-lane-trace.ts`), on the files a 1.65
 * run wrote (`trace-evidence-1.65.zip`), laid out as the runner's trace folder holds an attempt's: the library's trace of
 * each context (the first as the attempt's, the next as `-recording<N>`), beside their network files.
 */

let root = '';
const BASE = 'abc123-retry0';
/** The fixture's root files, named as the runner names an attempt's in its trace folder. */
const LAYOUT: Record<string, string> = {
  '0-trace.trace': `${BASE}.trace`,
  '1-trace.trace': `${BASE}-recording1.trace`,
  '1-trace.network': `${BASE}-recording1.network`,
  '2-trace.trace': `${BASE}-recording2.trace`,
  '2-trace.network': `${BASE}-recording2.network`,
};

function folder(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

beforeAll(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-lane-trace-')));
  const zip = new Uint8Array(fs.readFileSync(new URL('../fixtures/trace-evidence-1.65.zip', import.meta.url)));
  const entries = await readZipEntries(zip, (name) => name in LAYOUT);
  const full = folder('full');
  for (const entry of entries) fs.writeFileSync(path.join(full, LAYOUT[entry.name]!), entry.data);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('readLaneTrace', () => {
  it('models the trace so far, each action offering its page as a document alone', async () => {
    const read = await readLaneTrace({ traces: path.join(root, 'full'), base: BASE });
    if ('status' in read) throw new Error(read.message);
    expect(read.model.actions.length).toBeGreaterThan(10);
    expect(read.model.actions.some((a) => a.has.dom.length > 0)).toBe(true);
    expect(read.model.actions.every((a) => a.has.screen.length === 0 && a.has.aria.length === 0)).toBe(true);
    // What the test typed into a field is hidden, as in a stored trace's model.
    expect(JSON.stringify(read.model)).not.toContain('a@b.test');

    const failing = read.model.actions.find((a) => a.error)!;
    const details = await laneTraceAction(read, failing.id);
    expect(details.status).toBe('ok');
    const network = laneTraceNetwork(read);
    expect(network.status).toBe('ok');
    // No body is read for a running test: no request offers one.
    expect(network.requests!.length).toBeGreaterThan(0);
    expect(network.requests!.every((r) => !r.bodyPreviewable && !r.bodySha1)).toBe(true);
  });

  it('shares one read between the routes that ask at once', async () => {
    const traces = path.join(root, 'full');
    fs.appendFileSync(path.join(traces, `${BASE}.trace`), '\n');
    const [a, b] = await Promise.all([readLaneTrace({ traces, base: BASE }), readLaneTrace({ traces, base: BASE })]);
    expect(a).toBe(b);
  });

  it('answers a trace that did not grow as it read it, and reads one that grew again', async () => {
    const traces = path.join(root, 'full');
    const first = await readLaneTrace({ traces, base: BASE });
    expect(await readLaneTrace({ traces, base: BASE })).toBe(first);
    fs.appendFileSync(path.join(traces, `${BASE}.trace`), '\n');
    // Within a second of its read, a grown trace is answered as it was read; after it, read again.
    expect(await readLaneTrace({ traces, base: BASE })).toBe(first);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + RUNNING_TRACE_REREAD_MS });
    try {
      expect(await readLaneTrace({ traces, base: BASE })).not.toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a line the file ends inside for a later read', async () => {
    const traces = folder('cut');
    const text = fs.readFileSync(path.join(root, 'full', `${BASE}-recording2.trace`), 'utf8');
    fs.writeFileSync(path.join(traces, `${BASE}.trace`), text.slice(0, text.lastIndexOf('\n') - 5));
    const read = await readLaneTrace({ traces, base: BASE });
    expect('status' in read ? read.status : 'ok').toBe('ok');
  });

  it('says why when the trace holds no action, is too large, or its folder is a link', async () => {
    expect(await readLaneTrace({ traces: folder('none'), base: BASE })).toEqual({
      status: 404,
      message: LANE_TRACE_EMPTY,
    });

    const large = folder('large');
    fs.writeFileSync(path.join(large, `${BASE}.trace`), '');
    fs.truncateSync(path.join(large, `${BASE}.trace`), MAX_LANE_TRACE_BYTES + 1);
    expect(await readLaneTrace({ traces: large, base: BASE })).toEqual({ status: 413, message: LANE_TRACE_TOO_LARGE });

    const link = path.join(root, 'link');
    fs.symlinkSync(path.join(root, 'full'), link);
    expect(await readLaneTrace({ traces: link, base: BASE })).toEqual({ status: 410, message: LANE_TRACE_UNREADABLE });
  });
});

describe('desktopLaneTrace', () => {
  const at = { viewer: 'v1', ref: 'run-1', lane: 0 };

  it('reads only for a window that has Inspect open on the lane', async () => {
    let asked = 0;
    const runs = {
      inspects: { storeOf: () => null },
      sessions: {
        laneTrace: async () => {
          asked += 1;
          return { ok: false as const, message: 'never' };
        },
      },
    };
    expect(await desktopLaneTrace(runs, at)).toMatchObject({ status: 409 });
    expect(asked).toBe(0);
  });

  it("says the worker's sentence when the lane names no trace, and reads the one it names", async () => {
    const refused = {
      inspects: { storeOf: () => ({}) },
      sessions: { laneTrace: async () => ({ ok: false as const, message: 'The test did not answer.' }) },
    };
    expect(await desktopLaneTrace(refused, at)).toEqual({ status: 410, message: 'The test did not answer.' });

    const named = {
      inspects: { storeOf: () => ({}) },
      sessions: {
        laneTrace: async () => ({
          ok: true as const,
          root,
          traces: path.join(root, 'full'),
          base: BASE,
          file: path.join(root, 'full', `${BASE}.trace`),
          worker: 0,
          test: { id: 'abc123', retry: 0 },
        }),
      },
    };
    const read = await desktopLaneTrace(named, at);
    expect('model' in read && read.model.actions.length).toBeGreaterThan(0);
  });

  it("lets the lane's read go once it runs another test, or none", async () => {
    const lane = { viewer: 'v1', ref: 'run-2', lane: 1 };
    let answer: { ok: true; traces: string; base: string } | { ok: false; message: string } = {
      ok: true,
      traces: path.join(root, 'full'),
      base: BASE,
    };
    const runs = {
      inspects: { storeOf: () => ({}) },
      sessions: {
        laneTrace: async () => ({ ...answer, root, file: '', worker: 0, test: { id: 'abc123', retry: 0 } }) as never,
      },
    };
    const first = await desktopLaneTrace(runs, lane);
    expect(await desktopLaneTrace(runs, lane)).toBe(first);
    answer = { ok: false, message: 'The worker runs no test.' };
    expect(await desktopLaneTrace(runs, lane)).toMatchObject({ status: 410 });
    answer = { ok: true, traces: path.join(root, 'full'), base: BASE };
    // The trace is read afresh, though it did not grow.
    expect(await desktopLaneTrace(runs, lane)).not.toBe(first);
  });
});
