/**
 * Desktop build: the trace view of a lane's running test, built from its own growing trace on this machine as a stored
 * trace's view is built (`buildTraceModel`, `buildTraceActionDetails`, `buildTraceNetwork`): the actions so far, each
 * call's log, error and arguments, the events and the requests. The trace is the one Inspect reads
 * (`RunSessions.laneTrace`, its folder checked again here as each file opens), and only for a window that has Inspect
 * open on the lane, whose page pane reads Inspect's pages: those keep the reporter's secret removal, so the model offers
 * the DOM alone, never a screenshot or a tree. Nothing is written: the latest reads are kept in memory
 * (`MAX_KEPT_READS`), each until its files grow, its lane runs another test or none, or nobody read it for
 * `KEPT_IDLE_MS`. A read that took long is answered again for a while (`REUSE_COST_FACTOR`), so a large trace is not
 * parsed again on every look, and the routes asking at once share one read. A trace past `MAX_LANE_TRACE_BYTES` is not
 * read, saying why.
 */
import * as path from 'node:path';
import type { LaneTrace } from '@piwitests/editor/run-host';
import { parseTraceTexts, type ParsedTraceData } from './trace-events';
import { buildTraceNetwork, parseNetworkTexts, type TraceResourceSnapshot } from './trace-insights';
import { buildTraceActionDetails, buildTraceModel } from './trace-model';
import { desktopAttemptFiles, openDesktopTraceFile, sameDesktopTraceFolder } from './desktop-inspect';
import type { TraceActionResponse, TraceModel, TraceNetworkResponse } from '~~/types/api';

const MB = 1024 * 1024;
/** The most bytes of a running test's trace files read for its trace view, its network files included. */
export const MAX_LANE_TRACE_BYTES = 96 * MB;
/** The most lanes' reads kept at once: past them, the least recently read goes. */
const MAX_KEPT_READS = 2;
/** How long a read nobody asks for is kept. */
export const KEPT_IDLE_MS = 10_000;
/** A read that took over `SLOW_READ_MS` is answered again, though its trace grew, for this many times its cost. */
const REUSE_COST_FACTOR = 4;
const SLOW_READ_MS = 250;

/** What the trace view of a lane reads of its running test's trace so far. */
export interface LaneTraceRead {
  parsed: ParsedTraceData;
  network: TraceResourceSnapshot[];
  model: TraceModel;
}

/** Why a lane's trace cannot be read now, in a sentence that names no file. */
export interface LaneTraceRefusal {
  status: 404 | 409 | 410 | 413;
  message: string;
}

/** What a lane's trace answers. */
export type LaneTraceAnswer = LaneTraceRead | LaneTraceRefusal;

export const LANE_TRACE_TOO_LARGE = `This test's trace is over ${MAX_LANE_TRACE_BYTES / MB} MB so far: open it in Playwright's trace viewer.`;
export const LANE_TRACE_UNREADABLE = "This test's trace could not be read on this machine.";
export const LANE_TRACE_EMPTY = "This test's trace holds no action yet.";

interface Kept {
  signature: string;
  read: LaneTraceRead;
  /** When it was read, and how long reading it took, in ms. */
  at: number;
  cost: number;
  idle: ReturnType<typeof setTimeout>;
}
const kept = new Map<string, Kept>();
/** The reads under way, which an ask for the same trace waits for. */
const reading = new Map<string, Promise<LaneTraceAnswer>>();
/** The trace each lane read last, by its run and lane. */
const laneKeys = new Map<string, string>();

function forget(key: string): void {
  const known = kept.get(key);
  if (known) clearTimeout(known.idle);
  kept.delete(key);
}

/** Keep `known` as the latest read of `key`, until nobody asked for it for `KEPT_IDLE_MS`. */
function keep(key: string, known: Omit<Kept, 'idle'>): Kept {
  forget(key);
  const idle = setTimeout(() => {
    if (kept.get(key) === entry) kept.delete(key);
  }, KEPT_IDLE_MS);
  idle.unref?.();
  const entry: Kept = { ...known, idle };
  kept.set(key, entry);
  for (const old of kept.keys()) {
    if (kept.size <= MAX_KEPT_READS) break;
    forget(old);
  }
  return entry;
}

/** A file's complete lines: a growing file may end inside one, which a later read finds whole. */
function completeLines(text: string): string {
  const end = text.lastIndexOf('\n');
  return end < 0 ? '' : text.slice(0, end + 1);
}

/** One file of the trace, opened never through a link, with its size; null when it cannot be opened. */
async function sizeOf(file: string): Promise<number | null> {
  const handle = await openDesktopTraceFile(file);
  if (!handle) return null;
  try {
    return (await handle.stat()).size;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** One file of the trace read whole, `size` bytes at most, never through a link; null when it cannot be read. */
async function readFile(file: string, size: number): Promise<string | null> {
  const handle = await openDesktopTraceFile(file);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return completeLines(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The trace so far of the attempt `trace` names: its `.trace` files and their `.network`, parsed and modeled, the model
 * offering each action's DOM alone. The files' sizes are read first: a trace that did not grow is answered as kept.
 */
export function readLaneTrace(trace: Pick<LaneTrace, 'traces' | 'base'>): Promise<LaneTraceAnswer> {
  const key = laneTraceKey(trace);
  const under = reading.get(key);
  if (under) return under;
  const read = readLaneTraceNow(trace, key).finally(() => reading.delete(key));
  reading.set(key, read);
  return read;
}

function laneTraceKey(trace: Pick<LaneTrace, 'traces' | 'base'>): string {
  return path.join(trace.traces, trace.base);
}

async function readLaneTraceNow(trace: Pick<LaneTrace, 'traces' | 'base'>, key: string): Promise<LaneTraceAnswer> {
  const started = Date.now();
  if ((await sameDesktopTraceFolder(trace.traces)) !== true) return { status: 410, message: LANE_TRACE_UNREADABLE };
  const traces = await desktopAttemptFiles(trace.traces, trace.base);
  if (!traces?.length) return { status: 404, message: LANE_TRACE_EMPTY };
  const files = traces.flatMap((file) => [
    { name: file, network: false },
    { name: file.replace(/\.trace$/, '.network'), network: true },
  ]);
  const sizes = await Promise.all(files.map((file) => sizeOf(file.name)));
  if (sizes.reduce<number>((sum, size) => sum + (size ?? 0), 0) > MAX_LANE_TRACE_BYTES) {
    return { status: 413, message: LANE_TRACE_TOO_LARGE };
  }
  const signature = sizes.join(',');
  const known = kept.get(key);
  const recent = known && known.cost > SLOW_READ_MS && started - known.at < known.cost * REUSE_COST_FACTOR;
  if (known && (known.signature === signature || recent)) {
    keep(key, known);
    return known.read;
  }

  const traceTexts: string[] = [];
  const networkTexts: string[] = [];
  for (const [index, file] of files.entries()) {
    const size = sizes[index];
    if (size == null) continue;
    // The folder is checked again as each file opens: neither it nor one above it became a link.
    if ((await sameDesktopTraceFolder(path.dirname(file.name))) !== true) {
      return { status: 410, message: LANE_TRACE_UNREADABLE };
    }
    const text = await readFile(file.name, size);
    if (text !== null) (file.network ? networkTexts : traceTexts).push(text);
  }
  const parsed = parseTraceTexts(traceTexts);
  if (parsed.actions.length === 0) return { status: 404, message: LANE_TRACE_EMPTY };
  const network = parseNetworkTexts(networkTexts);
  const built = buildTraceModel(parsed, { network, stacks: null, embedsSources: false });
  const model: TraceModel = {
    ...built,
    actions: built.actions.map((action) => ({ ...action, has: { ...action.has, aria: [], screen: [] } })),
  };
  const read: LaneTraceRead = { parsed, network, model };
  const now = Date.now();
  keep(key, { signature, read, at: now, cost: now - started });
  return read;
}

/** One action of a lane's trace so far in detail, as a stored trace's `trace-action` answers it. */
export function laneTraceAction(read: LaneTraceRead, id: string): Promise<TraceActionResponse> {
  return buildTraceActionDetails(read.parsed, read.model, id, { stacks: null, readSource: async () => null });
}

/** The requests of a lane's trace so far, as a stored trace's `trace-network` answers them, with no body to read. */
export function laneTraceNetwork(read: LaneTraceRead): TraceNetworkResponse {
  const network = buildTraceNetwork(read.parsed, read.network);
  if (!network.requests) return network;
  return {
    ...network,
    requests: network.requests.map(({ bodySha1: _body, ...request }) => ({ ...request, bodyPreviewable: false })),
  };
}

/** What a lane's trace is read through: the window's Inspect of the lane, and the lane's checked trace file. */
export interface DesktopLaneTraceRuns {
  inspects: { storeOf(viewer: string, ref: string, lane: number): unknown };
  sessions: { laneTrace(params: { ref: string; lane: number }): Promise<LaneTrace | { ok: false; message: string }> };
}

/**
 * The trace so far of the lane `lane` of the run `ref`, for the window `viewer`, which has Inspect open on the lane
 * (409 otherwise): the trace its worker named to the hub alone, checked (`laneTrace`); why not, in its sentence.
 */
export async function desktopLaneTrace(
  runs: DesktopLaneTraceRuns,
  at: { viewer: string; ref: string; lane: number },
): Promise<LaneTraceAnswer> {
  if (!runs.inspects.storeOf(at.viewer, at.ref, at.lane)) {
    return { status: 409, message: 'This window has no Inspect open on that lane: open it first.' };
  }
  const trace = await runs.sessions.laneTrace({ ref: at.ref, lane: at.lane });
  // The lane's test before lets its read go: it ran another test, or none.
  const lane = `${at.ref}#${at.lane}`;
  const before = laneKeys.get(lane);
  const key = trace.ok ? laneTraceKey(trace) : null;
  if (before && before !== key) forget(before);
  if (!trace.ok) {
    laneKeys.delete(lane);
    return { status: 410, message: trace.message };
  }
  laneKeys.set(lane, key!);
  return readLaneTrace(trace);
}
