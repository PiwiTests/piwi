/**
 * Desktop build: the trace view's source for a lane's running test, read by the app's server from the test's own
 * growing trace on this machine (`/api/desktop/runs/trace/*`), for a window with Inspect open on the lane. Each page is
 * Inspect's (`/api/desktop/runs/inspect/page`), which keeps the reporter's secret removal: the trace so far offers no
 * screenshot, tree, screencast or response body.
 */
import type {
  TraceActionResponse,
  TraceBodyResponse,
  TraceFramesResponse,
  TraceModelResponse,
  TraceNetworkResponse,
} from '~~/types/api';
import type { TraceSource } from './trace-source';

/** The lane a trace view reads: the window's stream, the run and its worker's lane. */
export interface LaneTraceAt {
  viewer: string;
  ref: string;
  lane: number;
}

type Fetch = <T>(path: string, options: { query: Record<string, string> }) => Promise<T>;

/** The address of a lane's trace route, `part` the route under `/api/desktop/runs/trace/`. */
function lanePath(base: string, part: string): string {
  return `${base.replace(/\/$/, '')}/api/desktop/runs/trace/${part}`;
}

function laneQuery(at: LaneTraceAt): Record<string, string> {
  return { viewer: at.viewer, ref: at.ref, lane: String(at.lane) };
}

/** The address of Inspect's page of a call at a moment, for the trace view's frame, which outlines a locator. */
export function laneTracePageUrl(base: string, at: LaneTraceAt, call: string, phase: string): string {
  const query = new URLSearchParams({ ...laneQuery(at), call, phase, mode: 'locate' });
  return `${base.replace(/\/$/, '')}/api/desktop/runs/inspect/page?${query}`;
}

/** The trace view's source for the running test of the lane `at`. A route's refusal throws, its sentence in it. */
export function laneTraceSource(base: string, at: LaneTraceAt, fetch: Fetch): TraceSource {
  const query = laneQuery(at);
  return {
    model: () => fetch<TraceModelResponse>(lanePath(base, 'model'), { query }),
    action: (id) => fetch<TraceActionResponse>(lanePath(base, 'action'), { query: { ...query, id } }),
    async snapshotDocument(id, phase) {
      return { url: laneTracePageUrl(base, at, id, phase) };
    },
    screenshot: async () => null,
    ariaTree: async () => null,
    async frames(): Promise<TraceFramesResponse> {
      return { status: 'no-trace', pages: [], total: 0, capped: false, startEpochMs: null };
    },
    image: () => '',
    attachment: () => null,
    network: () => fetch<TraceNetworkResponse>(lanePath(base, 'network'), { query }),
    async body(): Promise<TraceBodyResponse> {
      return { status: 'not-found' };
    },
  };
}
