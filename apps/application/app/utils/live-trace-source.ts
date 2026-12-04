/**
 * The trace view's source for a worker of a live run, read by the instance from the lines of its running test's trace
 * the worker sends while Inspect is open (`/api/test-runs/:id/live-view/watch/:watch/trace/*`), through the watch that
 * holds Inspect open on it. Each page is Inspect's (`…/watch/:watch/snapshot`), which keeps the reporter's secret
 * removal: the trace so far offers no screenshot, tree, screencast or response body. In the demo, each page is read as
 * a document first, since its service worker does not serve a sandboxed frame's address.
 */
import type { LiveWorkerId } from '@piwitests/core/live-view';
import type {
  TraceActionResponse,
  TraceBodyResponse,
  TraceFramesResponse,
  TraceModelResponse,
  TraceNetworkResponse,
} from '~~/types/api';
import type { TraceSource } from './trace-source';

/** The worker a trace view reads: the run, the watch that has Inspect open on it, and the worker. */
export interface LiveTraceAt {
  runId: number;
  watch: string;
  worker: LiveWorkerId;
}

type Fetch = <T>(path: string, options: { query: Record<string, string>; responseType?: 'text' }) => Promise<T>;

function watchPath(base: string, at: LiveTraceAt): string {
  return `${base.replace(/\/$/, '')}/api/test-runs/${at.runId}/live-view/watch/${encodeURIComponent(at.watch)}`;
}

function workerQuery(at: LiveTraceAt): Record<string, string> {
  const query: Record<string, string> = { worker: String(at.worker.worker) };
  if (at.worker.shard !== null) query.shard = String(at.worker.shard);
  return query;
}

/** The address of Inspect's page of a call at a moment, for the trace view's frame, which outlines a locator. */
export function liveTracePageUrl(base: string, at: LiveTraceAt, call: string, phase: string): string {
  const query = new URLSearchParams({ ...workerQuery(at), call, phase, mode: 'locate' });
  return `${watchPath(base, at)}/snapshot?${query}`;
}

/**
 * The trace view's source for the running test of the worker `at`. A route's refusal throws, its sentence in it;
 * `inline` reads each page as a document (the demo).
 */
export function liveTraceSource(base: string, at: LiveTraceAt, fetch: Fetch, inline = false): TraceSource {
  const query = workerQuery(at);
  const path = (part: string) => `${watchPath(base, at)}/trace/${part}`;
  return {
    model: () => fetch<TraceModelResponse>(path('model'), { query }),
    action: (id) => fetch<TraceActionResponse>(path('action'), { query: { ...query, action: id } }),
    async snapshotDocument(id, phase) {
      const url = liveTracePageUrl(base, at, id, phase);
      if (!inline) return { url };
      const html = await fetch<string>(url, { query: {}, responseType: 'text' }).catch(() => null);
      return html ? { html } : null;
    },
    screenshot: async () => null,
    ariaTree: async () => null,
    async frames(): Promise<TraceFramesResponse> {
      return { status: 'no-trace', pages: [], total: 0, capped: false, startEpochMs: null };
    },
    image: () => '',
    attachment: () => null,
    network: () => fetch<TraceNetworkResponse>(path('network'), { query }),
    async body(): Promise<TraceBodyResponse> {
      return { status: 'not-found' };
    },
  };
}
