import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { MAX_LIVE_TRACE_BYTES, liveTraceHider, liveTraceLine } from '@piwitests/core/live-trace';
import { readZipEntries } from '../../app/utils/trace-zip';
import { InspectBudget, RunInspect } from '../../server/utils/live-inspect';
import { WorkerTraceLines, liveRunningTrace } from '../../server/utils/live-trace-lines';
import { LIVE_TRACE_EMPTY, runningTraceAction, runningTraceNetwork } from '../../server/utils/running-trace';

/**
 * What the instance keeps of a worker's running test's trace for the trace view (`server/utils/live-trace-lines.ts`),
 * fed the lines a 1.65 run wrote (`trace-evidence-1.65.zip`) as the reporter sends them (`liveTraceLine`): the trace
 * view built from them, the order and bounds the lines are kept in, and their lifetime in a run's Inspect store.
 */

const WORKER = ':1';
const FILES: Record<string, string> = {
  '0-trace.trace': 'trace',
  '1-trace.trace': 'recording1.trace',
  '1-trace.network': 'recording1.network',
  '2-trace.trace': 'recording2.trace',
  '2-trace.network': 'recording2.network',
};
/** Each file's lines as the reporter sends them, one text a file. */
const sent = new Map<string, string>();

beforeAll(async () => {
  const zip = new Uint8Array(readFileSync(new URL('../fixtures/trace-evidence-1.65.zip', import.meta.url)));
  const hider = liveTraceHider([]);
  for (const entry of await readZipEntries(zip, (name) => name in FILES)) {
    const lines = Buffer.from(entry.data)
      .toString('utf8')
      .split('\n')
      .map((line) => liveTraceLine(line, hider))
      .filter((line): line is string => line !== null);
    sent.set(FILES[entry.name]!, `${lines.join('\n')}\n`);
  }
});

function storeWith(budget = new InspectBudget()): RunInspect {
  const inspect = new RunInspect(budget);
  for (const [file, text] of sent) expect(inspect.addTraceLines(WORKER, { file, from: 0 }, text, 'pays')).toBe('kept');
  return inspect;
}

describe('the trace lines a worker sends', () => {
  it('build the trace view of its running test, each action offering its page as a document alone', async () => {
    const read = liveRunningTrace(storeWith(), WORKER);
    if ('status' in read) throw new Error(read.message);
    expect(read.model.actions.length).toBeGreaterThan(10);
    expect(read.model.actions.some((a) => a.has.dom.length > 0)).toBe(true);
    expect(read.model.actions.every((a) => a.has.screen.length === 0 && a.has.aria.length === 0)).toBe(true);
    // What the test typed into a field is hidden, as in a stored trace's model.
    expect(JSON.stringify(read.model)).not.toContain('a@b.test');
    const failing = read.model.actions.find((a) => a.error)!;
    expect((await runningTraceAction(read, failing.id)).status).toBe('ok');
    const network = runningTraceNetwork(read);
    expect(network.requests!.length).toBeGreaterThan(0);
    expect(network.requests!.every((r) => !r.bodyPreviewable && !r.bodySha1)).toBe(true);
  });

  it('are kept only whole and in order, a file sent again from its start starting over', () => {
    const budget = new InspectBudget();
    const lines = new WorkerTraceLines(budget);
    const text = sent.get('trace')!;
    expect(lines.add({ file: 'trace', from: 0 }, text, 'pays')).toBe('kept');
    expect(lines.add({ file: 'trace', from: 5 }, text, 'pays')).toBe('out-of-order');
    expect(lines.add({ file: 'trace', from: Buffer.byteLength(text) }, '{"type":"log"}\n', 'pays')).toBe('kept');
    expect(lines.size()).toBe(Buffer.byteLength(text) + 15);
    expect(lines.add({ file: 'trace', from: 0 }, text, 'pays')).toBe('kept');
    expect(lines.size()).toBe(Buffer.byteLength(text));
    expect(budget.used).toBe(lines.size());
    // Another test's lines start over.
    expect(lines.add({ file: 'network', from: 0 }, '{"type":"x"}\n', 'refunds')).toBe('kept');
    expect(lines.size()).toBe(13);
  });

  it('are kept within their bound and the budget every run shares, given back as they go', () => {
    const lines = new WorkerTraceLines(new InspectBudget());
    expect(lines.add({ file: 'trace', from: 0 }, 'x'.repeat(MAX_LIVE_TRACE_BYTES + 1), null)).toBe('too-large');
    const tight = new InspectBudget(10);
    expect(new WorkerTraceLines(tight).add({ file: 'trace', from: 0 }, sent.get('trace')!, null)).toBe('full');

    const budget = new InspectBudget();
    const inspect = storeWith(budget);
    expect(budget.used).toBeGreaterThan(0);
    inspect.endTest(WORKER);
    expect(budget.used).toBe(0);
    expect(liveRunningTrace(inspect, WORKER)).toEqual({ status: 404, message: LIVE_TRACE_EMPTY });
    const masked = storeWith(budget);
    masked.mask();
    expect(budget.used).toBe(0);
    const ended = storeWith(budget);
    ended.clear();
    expect(budget.used).toBe(0);
    expect(ended.addTraceLines(WORKER, { file: 'trace', from: 0 }, sent.get('trace')!, 'pays')).toBe('ignored');
  });

  it('say the worker’s sentence once it said none comes, and name each call’s step for its page', () => {
    const inspect = new RunInspect(new InspectBudget());
    inspect.refuseTraceLines(WORKER, 'The trace view has the test’s trace up to 16 MB of it.');
    expect(liveRunningTrace(inspect, WORKER)).toEqual({
      status: 410,
      message: 'The trace view has the test’s trace up to 16 MB of it.',
    });
    const lines = new WorkerTraceLines(new InspectBudget());
    lines.add({ file: 'trace', from: 0 }, '{"type":"before","callId":"call@5","stepId":"step@9"}\n', null);
    expect(lines.stepOf('call@5')).toBe('step@9');
    expect(lines.stepOf('call@6')).toBe('call@6');
  });
});
