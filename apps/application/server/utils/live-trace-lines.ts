/**
 * What the instance keeps of a worker's running test's trace for the trace view (`@piwitests/core/live-trace`): the
 * lines the reporter posts while a watch has Inspect open on it, file by file, in memory alone, for its current test.
 * They are of one stream of the worker's (`stream`): a larger one starts over, a smaller one is let go. A file's lines
 * are kept only while they arrive whole and in order (`from`); a message it already holds is taken again as it is.
 * `MAX_LIVE_TRACE_BYTES` at most a worker, counted against the instance's budget of Inspect (`InspectBudget`) at
 * `HELD_PER_BYTE` times their bytes, as memory holds them. The trace view is built from them (`buildRunningTrace`)
 * when asked, again only once lines came since, and no more often than `rereadsRunningTrace` allows.
 */
import {
  MAX_LIVE_TRACE_BYTES,
  isLiveNetworkFile,
  type LiveTraceFile,
  type LiveTraceLinesAt,
} from '@piwitests/core/live-trace';
import { isLayerCallId } from '@piwitests/core/live-layers';
import { LIVE_TRACE_EMPTY, buildRunningTrace, rereadsRunningTrace, type RunningTraceRead } from './running-trace';

/** What keeping a message of trace lines did. */
export type TraceLinesAdded = 'kept' | 'out-of-order' | 'too-large' | 'full' | 'ignored';

/**
 * How many bytes of memory a byte of lines is counted as: the text as a string holds it (two bytes a character at
 * most), and the trace built from it.
 */
export const HELD_PER_BYTE = 3;

/** Whose bytes the lines count against: the instance's budget of Inspect, shared by every run. */
export interface TraceLinesBudget {
  used: number;
  fits(bytes: number): boolean;
}

const BEFORE_LINE = /^\{"type":"before"/;

interface FileLines {
  chunks: string[];
  bytes: number;
}

/** One worker's lines of its current test's trace. */
export class WorkerTraceLines {
  private readonly files = new Map<LiveTraceFile, FileLines>();
  private bytes = 0;
  /** The worker's stream of lines kept; -1 before any. */
  private stream = -1;
  /** Why no more lines come, as the reporter said; null while they come. */
  refused: string | null = null;
  /** Each call's runner step, by the trace's id of it: Inspect keeps a page under its call's step. */
  private readonly steps = new Map<string, string>();
  private version = 0;
  private read: { version: number; at: number; cost: number; read: RunningTraceRead | null } | null = null;

  constructor(private readonly budget: TraceLinesBudget) {}

  /** Whether a message of `stream` is of the stream kept, a larger one starting over; false for an older one. */
  private follows(stream: number): boolean {
    if (stream < this.stream) return false;
    if (stream > this.stream) {
      this.clear();
      this.stream = stream;
    }
    return true;
  }

  /**
   * Keep a message's lines at `at`, within the bounds and `room`, the memory the run's other workers leave this one;
   * one already kept is taken as it is.
   */
  add(at: LiveTraceLinesAt, text: string, room = Number.POSITIVE_INFINITY): TraceLinesAdded {
    if (!this.follows(at.stream)) return 'ignored';
    let file = this.files.get(at.file);
    const kept = file?.bytes ?? 0;
    const bytes = Buffer.byteLength(text);
    if (at.from + bytes <= kept) return 'kept';
    if (at.from !== kept) return 'out-of-order';
    if (this.bytes + bytes > MAX_LIVE_TRACE_BYTES) return 'too-large';
    if (this.held() + bytes * HELD_PER_BYTE > room || !this.budget.fits(bytes * HELD_PER_BYTE)) return 'full';
    if (!file) {
      file = { chunks: [], bytes: 0 };
      this.files.set(at.file, file);
    }
    file.chunks.push(text);
    file.bytes += bytes;
    this.bytes += bytes;
    this.budget.used += bytes * HELD_PER_BYTE;
    if (!isLiveNetworkFile(at.file)) this.learnSteps(text);
    this.version++;
    return 'kept';
  }

  /** The worker's stream `stream` says why no more of its lines come; an older stream's word is let go. */
  refuse(stream: number, why: string): void {
    if (this.follows(stream)) this.refused = why;
  }

  /** The step a page of the call `call` is kept under: its runner step, which a call id the lines hold names. */
  stepOf(call: string): string {
    return this.steps.get(call) ?? call;
  }

  /** The trace view of the lines kept, built again only once lines came since; null while they hold no action. */
  trace(now = Date.now()): RunningTraceRead | null {
    const known = this.read;
    if (known && (known.version === this.version || !rereadsRunningTrace(known, now))) return known.read;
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

  /** How many bytes of memory its lines are counted as. */
  held(): number {
    return this.bytes * HELD_PER_BYTE;
  }

  /** Everything goes, its bytes given back to the budget. */
  clear(): void {
    for (const file of this.files.values()) this.drop(file);
    this.files.clear();
    this.steps.clear();
    this.refused = null;
    this.read = null;
    this.version++;
  }

  private drop(file: FileLines): void {
    this.bytes -= file.bytes;
    this.budget.used -= file.bytes * HELD_PER_BYTE;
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
 * with the worker's sentence once it said why no more come (`note`), else why there is none (404 while none came, 410
 * with that sentence).
 */
export function liveRunningTrace(
  inspect: { traceLines(worker: string): WorkerTraceLines | null },
  worker: string,
): (RunningTraceRead & { note: string | null }) | LiveTraceRefusal {
  const lines = inspect.traceLines(worker);
  const read = lines?.trace() ?? null;
  if (read) return { ...read, note: lines?.refused ?? null };
  if (lines?.refused) return { status: 410, message: lines.refused };
  return { status: 404, message: LIVE_TRACE_EMPTY };
}
