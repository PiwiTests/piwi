/**
 * What the instance keeps of a worker's running test's trace for the trace view (`@piwitests/core/live-trace`): the
 * lines the reporter posts while a watch has Inspect open on it, file by file, in memory alone, for its current test.
 * A file's lines are kept only while they arrive whole and in order (`from`); a file posted again from its start
 * (Inspect opened again) starts over. `MAX_LIVE_TRACE_BYTES` at most a worker, counted against the instance's budget
 * of Inspect (`InspectBudget`). The trace view is built from them (`buildRunningTrace`) when asked, read again only
 * once lines came since, and not more often than its cost allows (`REUSE_COST_FACTOR`).
 */
import {
  MAX_LIVE_TRACE_BYTES,
  isLiveNetworkFile,
  type LiveTraceFile,
  type LiveTraceLinesAt,
} from '@piwitests/core/live-trace';
import { isLayerCallId } from '@piwitests/core/live-layers';
import { LIVE_TRACE_EMPTY, buildRunningTrace, type RunningTraceRead } from './running-trace';

/** What keeping a message of trace lines did. */
export type TraceLinesAdded = 'kept' | 'out-of-order' | 'too-large' | 'full' | 'ignored';

/** Whose bytes the lines count against: the instance's budget of Inspect, shared by every run. */
export interface TraceLinesBudget {
  used: number;
  fits(bytes: number): boolean;
}

/** A read that took over `SLOW_READ_MS` is answered again, though lines came since, for this many times its cost. */
const REUSE_COST_FACTOR = 4;
const SLOW_READ_MS = 250;

const BEFORE_LINE = /^\{"type":"before"/;

interface FileLines {
  chunks: string[];
  bytes: number;
}

/** One worker's lines of its current test's trace. */
export class WorkerTraceLines {
  private readonly files = new Map<LiveTraceFile, FileLines>();
  private bytes = 0;
  /** The test the lines are of, as the reporter names it; another test's lines start over. */
  private test: string | null = null;
  /** Why no more lines come, as the reporter said; null while they come. */
  refused: string | null = null;
  /** Each call's runner step, by the trace's id of it: Inspect keeps a page under its call's step. */
  private readonly steps = new Map<string, string>();
  private version = 0;
  private read: { version: number; at: number; cost: number; read: RunningTraceRead | null } | null = null;

  constructor(private readonly budget: TraceLinesBudget) {}

  /** Keep a message's lines of `test` at `at`, within the bounds. */
  add(at: LiveTraceLinesAt, text: string, test: string | null): TraceLinesAdded {
    if (test !== null && this.test !== null && test !== this.test) this.clear();
    if (test !== null) this.test = test;
    let file = this.files.get(at.file);
    if (file && at.from === 0 && file.bytes > 0) {
      this.drop(file);
      file = undefined;
    }
    const kept = file?.bytes ?? 0;
    if (at.from !== kept) return 'out-of-order';
    const bytes = Buffer.byteLength(text);
    if (this.bytes + bytes > MAX_LIVE_TRACE_BYTES) return 'too-large';
    if (!this.budget.fits(bytes)) return 'full';
    if (!file) {
      file = { chunks: [], bytes: 0 };
      this.files.set(at.file, file);
    }
    file.chunks.push(text);
    file.bytes += bytes;
    this.bytes += bytes;
    this.budget.used += bytes;
    if (!isLiveNetworkFile(at.file)) this.learnSteps(text);
    this.version++;
    return 'kept';
  }

  /** The step a page of the call `call` is kept under: its runner step, which a call id the lines hold names. */
  stepOf(call: string): string {
    return this.steps.get(call) ?? call;
  }

  /** The trace view of the lines kept, built again only once lines came since; null while they hold no action. */
  trace(now = Date.now()): RunningTraceRead | null {
    const known = this.read;
    if (known && known.version === this.version) return known.read;
    if (known && known.cost > SLOW_READ_MS && now - known.at < known.cost * REUSE_COST_FACTOR) return known.read;
    const started = Date.now();
    const traceTexts: string[] = [];
    const networkTexts: string[] = [];
    for (const [name, file] of this.files) {
      (isLiveNetworkFile(name) ? networkTexts : traceTexts).push(file.chunks.join(''));
    }
    const read = buildRunningTrace(traceTexts, networkTexts);
    const done = Date.now();
    this.read = { version: this.version, at: done, cost: done - started, read };
    return read;
  }

  /** How many bytes of lines it keeps. */
  size(): number {
    return this.bytes;
  }

  /** Everything goes, its bytes given back to the budget. */
  clear(): void {
    for (const file of this.files.values()) this.drop(file);
    this.files.clear();
    this.steps.clear();
    this.test = null;
    this.refused = null;
    this.read = null;
    this.version++;
  }

  private drop(file: FileLines): void {
    this.bytes -= file.bytes;
    this.budget.used -= file.bytes;
    file.chunks = [];
    file.bytes = 0;
    this.version++;
  }

  /** Each call's runner step, from the `before` lines of `text`, as Inspect's reporter reads it. */
  private learnSteps(text: string): void {
    for (const line of text.split('\n')) {
      if (!BEFORE_LINE.test(line)) continue;
      try {
        const event = JSON.parse(line) as { callId?: unknown; stepId?: unknown };
        if (isLayerCallId(event.callId) && isLayerCallId(event.stepId)) {
          this.steps.set(event.callId, event.stepId);
        }
      } catch {
        // A line that is not JSON names no call.
      }
    }
  }
}

/** Why the trace view of a worker's running test does not show, in a sentence that says why. */
export interface LiveTraceRefusal {
  status: 404 | 410;
  message: string;
}

/**
 * The trace view so far of the worker `worker` (its `liveWorkerKey`) of a run's Inspect store: what its lines build,
 * else why there is none (404 while none came, 410 with the worker's sentence once it said why none comes).
 */
export function liveRunningTrace(
  inspect: { traceLines(worker: string): WorkerTraceLines | null },
  worker: string,
): RunningTraceRead | LiveTraceRefusal {
  const lines = inspect.traceLines(worker);
  const read = lines?.trace() ?? null;
  if (read) return read;
  if (lines?.refused) return { status: 410, message: lines.refused };
  return { status: 404, message: LIVE_TRACE_EMPTY };
}
