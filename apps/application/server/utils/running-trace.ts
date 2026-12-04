/**
 * The trace view of a running test, from the lines of its trace read so far, built as a stored trace's view is built
 * (`buildTraceModel`, `buildTraceActionDetails`, `buildTraceNetwork`): the actions so far, each call's log, error and
 * arguments, the events and the requests. Its pages are Inspect's, which keep the reporter's secret removal, so the
 * model offers each action's DOM alone, never a screenshot or a tree, and no request offers a body: neither is read.
 * The desktop app reads the lines from the test's own files (`desktop-lane-trace.ts`), the instance from what the
 * reporter posts while Inspect is open (`live-trace-lines.ts`), and the demo from the committed trace its Inspect's
 * pages are moments of (`app/demo/api/live-view.ts`).
 */
import { parseTraceTexts, type ParsedTraceData } from './trace-events';
import { buildTraceNetwork, parseNetworkTexts, type TraceResourceSnapshot } from './trace-insights';
import { buildTraceActionDetails, buildTraceModel } from './trace-model';
import type { TraceActionResponse, TraceModel, TraceNetworkResponse } from '~~/types/api';

/** Why a live worker's trace view has nothing to show yet, as a viewer reads it. */
export const LIVE_TRACE_EMPTY =
  "No action of this worker's test has come yet: the trace view shows its calls as they run. An older Piwi reporter sends none.";

/** What the trace view of a running test reads of its trace so far. */
export interface RunningTraceRead {
  parsed: ParsedTraceData;
  network: TraceResourceSnapshot[];
  model: TraceModel;
}

/** The trace so far of a running test, from its `.trace` and `.network` files' texts; null while it holds no action. */
export function buildRunningTrace(traceTexts: string[], networkTexts: string[]): RunningTraceRead | null {
  const parsed = parseTraceTexts(traceTexts);
  if (parsed.actions.length === 0) return null;
  return runningTraceOf(parsed, parseNetworkTexts(networkTexts));
}

/** The trace view of a running test from its trace parsed (`parseTraceTexts`) and its requests; null with no action. */
export function runningTraceOf(parsed: ParsedTraceData, network: TraceResourceSnapshot[]): RunningTraceRead | null {
  if (parsed.actions.length === 0) return null;
  const built = buildTraceModel(parsed, { network, stacks: null, embedsSources: false });
  const model: TraceModel = {
    ...built,
    actions: built.actions.map((action) => ({ ...action, has: { ...action.has, aria: [], screen: [] } })),
  };
  return { parsed, network, model };
}

/** One action of a running test's trace so far in detail, as a stored trace's `trace-action` answers it. */
export function runningTraceAction(read: RunningTraceRead, id: string): Promise<TraceActionResponse> {
  return buildTraceActionDetails(read.parsed, read.model, id, { stacks: null, readSource: async () => null });
}

/** The requests of a running test's trace so far, as a stored trace's `trace-network` answers them, no body to read. */
export function runningTraceNetwork(read: RunningTraceRead): TraceNetworkResponse {
  const network = buildTraceNetwork(read.parsed, read.network);
  if (!network.requests) return network;
  return {
    ...network,
    requests: network.requests.map(({ bodySha1: _body, ...request }) => ({ ...request, bodyPreviewable: false })),
  };
}
