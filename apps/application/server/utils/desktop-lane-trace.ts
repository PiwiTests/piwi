/**
 * Desktop build: the trace view of a lane's running test, built from its own growing trace on this machine as a stored
 * trace's view is built (`buildTraceModel`, `buildTraceActionDetails`, `buildTraceNetwork`): the actions so far, each
 * call's log, error and arguments, the events and the requests. The trace is the one Inspect reads
 * (`RunSessions.laneTrace`, its folder checked again here as each file opens), and only for a window that has Inspect
 * open on the lane, whose page pane reads Inspect's pages: those keep the reporter's secret removal, so the model offers
 * the DOM alone, never a screenshot or a tree. Nothing is written: the latest reads are kept in memory
 * (`MAX_KEPT_READS`), each until its files grow, and a trace past `MAX_LANE_TRACE_BYTES` is not read, saying why.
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
}
const kept = new Map<string, Kept>();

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
export async function readLaneTrace(trace: Pick<LaneTrace, 'traces' | 'base'>): Promise<LaneTraceAnswer> {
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
  const key = path.join(trace.traces, trace.base);
  const signature = sizes.join(',');
  const known = kept.get(key);
  if (known?.signature === signature) {
    kept.delete(key);
    kept.set(key, known);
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
  kept.delete(key);
  kept.set(key, { signature, read });
  for (const old of kept.keys()) {
    if (kept.size <= MAX_KEPT_READS) break;
    kept.delete(old);
  }
  return read;
}

/** One action of a lane's trace so far in detail, as a stored trace's `trace-action` answers it. */
export function laneTraceAction(read: LaneTraceRead, id: string): Promise<TraceActionResponse> {
  return buildTraceActionDetails(read.parsed, read.model, id, { stacks: null, readSource: async () => null });
}

/** The requests of a lane's trace so far, as a stored trace's `trace-network` answers them. */
export function laneTraceNetwork(read: LaneTraceRead): TraceNetworkResponse {
  return buildTraceNetwork(read.parsed, read.network);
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
  if (!trace.ok) return { status: 410, message: trace.message };
  return readLaneTrace(trace);
}
