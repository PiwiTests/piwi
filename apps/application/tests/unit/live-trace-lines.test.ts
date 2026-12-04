import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { LiveTraceCleaner, MAX_LIVE_TRACE_BYTES } from '@piwitests/core/live-trace';
import { readZipEntries } from '../../app/utils/trace-zip';
import { InspectBudget, RunInspect } from '../../server/utils/live-inspect';
import { HELD_PER_BYTE, WorkerTraceLines, liveRunningTrace } from '../../server/utils/live-trace-lines';
import { LIVE_TRACE_EMPTY, runningTraceAction, runningTraceNetwork } from '../../server/utils/running-trace';

/**
 * What the instance keeps of a worker's running test's trace for the trace view (`server/utils/live-trace-lines.ts`),
 * fed the lines a 1.65 run wrote (`trace-evidence-1.65.zip`) as the reporter sends them (`LiveTraceCleaner`): the trace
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
  for (const entry of await readZipEntries(zip, (name) => name in FILES)) {
    const cleaner = new LiveTraceCleaner();
    const lines = Buffer.from(entry.data)
      .toString('utf8')
      .split('\n')
      .map((line) => cleaner.line(line))
      .filter((line): line is string => line !== null);
    sent.set(FILES[entry.name]!, `${lines.join('\n')}\n`);
  }
});

function storeWith(budget = new InspectBudget()): RunInspect {
  const inspect = new RunInspect(budget);
  for (const [file, text] of sent)
    expect(inspect.addTraceLines(WORKER, { stream: 1, file, from: 0 }, text)).toBe('kept');
  return inspect;
}

const at = (from: number, stream = 1, file = 'trace') => ({ stream, file, from });

describe('the trace lines a worker sends', () => {
  it('build the trace view of its running test, each action offering its page as a document alone', async () => {
    const read = liveRunningTrace(storeWith(), WORKER);
    if ('status' in read) throw new Error(read.message);
    expect(read.note).toBeNull();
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

  it('are kept whole and in order, a message kept already taken as it is, a newer stream starting over', () => {
    const budget = new InspectBudget();
    const lines = new WorkerTraceLines(budget);
    const text = sent.get('trace')!;
    const bytes = Buffer.byteLength(text);
    expect(lines.add(at(0), text)).toBe('kept');
    expect(lines.add(at(5), text)).toBe('out-of-order');
    // A message whose answer was lost, posted again.
    expect(lines.add(at(0), text)).toBe('kept');
    expect(lines.size()).toBe(bytes);
    expect(lines.add(at(bytes), '{"type":"log"}\n')).toBe('kept');
    expect(lines.size()).toBe(bytes + 15);
    expect(budget.used).toBe(lines.held());
    expect(lines.held()).toBe(lines.size() * HELD_PER_BYTE);
    // A newer stream (Inspect opened again, the next test) starts over; an older one is let go.
    expect(lines.add(at(0, 2, 'network'), '{"type":"x"}\n')).toBe('kept');
    expect(lines.size()).toBe(13);
    expect(lines.add(at(bytes + 15, 1), '{"type":"log"}\n')).toBe('ignored');
    expect(lines.size()).toBe(13);
  });

  it('are kept within their bound, the run’s and the budget every run shares, given back as they go', () => {
    const lines = new WorkerTraceLines(new InspectBudget());
    expect(lines.add(at(0), 'x'.repeat(MAX_LIVE_TRACE_BYTES + 1))).toBe('too-large');
    const tight = new InspectBudget(10);
    expect(new WorkerTraceLines(tight).add(at(0), sent.get('trace')!)).toBe('full');

    // The run's workers together.
    const run = new RunInspect(new InspectBudget());
    const big = `${JSON.stringify({ type: 'log', message: 'x'.repeat(900_000) })}\n`;
    let worker = 0;
    let added: string = 'kept';
    while (added === 'kept' && worker < 200) {
      const key = `:${worker++}`;
      for (let from = 0; added === 'kept' && from < 15 * 1024 * 1024; from += Buffer.byteLength(big)) {
        added = run.addTraceLines(key, at(from), big);
      }
    }
    expect(added).toBe('full');
    expect(worker).toBeLessThan(200);

    const budget = new InspectBudget();
    const inspect = storeWith(budget);
    expect(budget.used).toBeGreaterThan(0);
    inspect.endTest(WORKER);
    expect(budget.used).toBe(0);
    expect(liveRunningTrace(inspect, WORKER)).toEqual({ status: 404, message: LIVE_TRACE_EMPTY });
    const closed = storeWith(budget);
    closed.dropTraceLines(WORKER);
    expect(budget.used).toBe(0);
    const masked = storeWith(budget);
    masked.mask();
    expect(budget.used).toBe(0);
    const ended = storeWith(budget);
    ended.clear();
    expect(budget.used).toBe(0);
    expect(ended.addTraceLines(WORKER, at(0), sent.get('trace')!)).toBe('ignored');
  });

  it('say the worker’s sentence once it said none comes, beside the lines that came, and name each call’s step', () => {
    const inspect = new RunInspect(new InspectBudget());
    const why = 'The trace view has the test’s trace up to 16 MB of it.';
    inspect.refuseTraceLines(WORKER, 1, why);
    expect(liveRunningTrace(inspect, WORKER)).toEqual({ status: 410, message: why });

    const kept = storeWith();
    kept.refuseTraceLines(WORKER, 1, why);
    const read = liveRunningTrace(kept, WORKER);
    if ('status' in read) throw new Error(read.message);
    expect(read.note).toBe(why);
    // An older stream's word is let go.
    const later = new RunInspect(new InspectBudget());
    later.addTraceLines(WORKER, at(0, 3), sent.get('trace')!);
    later.refuseTraceLines(WORKER, 2, why);
    const shown = liveRunningTrace(later, WORKER);
    expect('status' in shown ? shown : shown.note).toBeNull();

    const lines = new WorkerTraceLines(new InspectBudget());
    lines.add(at(0), '{"type":"before","callId":"call@5","stepId":"step@9"}\n');
    expect(lines.stepOf('call@5')).toBe('step@9');
    expect(lines.stepOf('call@6')).toBe('call@6');
  });
});
