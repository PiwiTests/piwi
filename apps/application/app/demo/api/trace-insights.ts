/**
 * Trace-derived "go deeper" evidence for demo mode — the full call stack and
 * full network trace, parsed in the browser from the real committed demo
 * trace. The ZIP is inflated with `../trace-zip.client.ts` and every stream
 * runs through the exact node-free builders the server uses
 * (`~~/server/utils/trace-insights`), so the demo behaves like production —
 * including source resolution from `src/` and `resources/src@{sha1}.txt`
 * entries (`traceSourceReader`) and body previews from the ZIP's own resources.
 */
import { and, eq } from 'drizzle-orm';
import { files, testCases, testRunsCases } from '~~/server/database/schema.sqlite';
import { parseTraceTexts, traceFileRank, type ParsedTraceData } from '~~/server/utils/trace-events';
import {
  buildTimelineTrace,
  buildTraceBodyPreview,
  buildTraceCallStack,
  buildTraceFrames,
  buildTraceNetwork,
  buildTraceSnapshots,
  matchNetworkBodySha1,
  parseNetworkTexts,
  parseStacksTexts,
  readSocketMessages,
  resolveSnapshotFile,
  snapshotPhaseOf,
  traceFrameSource,
  traceImageContentType,
  traceSourceReader,
  type TraceResourceReader,
  type TraceResourceSnapshot,
  type TraceSourceReader,
  type TraceStacksIndex,
} from '~~/server/utils/trace-insights';
import {
  buildTraceActionDetails,
  buildTraceModel,
  isTraceActionId,
  MAX_MODEL_ACTIONS,
  traceCallLogs,
} from '~~/server/utils/trace-model';
import type { AttemptCallLogs } from '#shared/attempt-diff';
import type { TimelineTrace } from '#shared/failure-timeline';
import { ariaJsonToText } from '#shared/aria-json';
import { getCapturedRequestEvidence } from '#shared/handlers/test-cases';
import type { TraceActionResponse, TraceModel, TraceModelResponse } from '~~/types/api';
import { readZipEntries } from '../trace-zip.client';
import { getDemoDb, getDemoDbBaseUrl } from '../db.client';
import { binaryResponse } from './files';
import { demoHttpError } from './http-error';

/** Only committed demo assets may be fetched (mirrors files.ts). */
const ALLOWED_TRACE_PREFIX = 'demo/traces/';

const SHA1_NAME_RE = /^[a-f0-9]{40}(\.[a-z0-9]{1,10})?$/;

interface DemoTraceBundle {
  parsed: ParsedTraceData | null;
  stacks: TraceStacksIndex | null;
  network: TraceResourceSnapshot[];
  readResource: TraceResourceReader;
  readSource: TraceSourceReader;
  /** Whether the trace embeds any source file, in either layout. */
  embedsSources: boolean;
  /** The trace model, once a view has built it. */
  model?: TraceModel;
  /** The trace model listing every action, once the Timeline needed more than `model` lists. */
  fullModel?: TraceModel;
  /** What the call log of each action says, once the attempt diff has read it. */
  callLogs?: AttemptCallLogs;
  /** Bytes of an `aria/*`, `screenshots/*` or `screencast/*` entry, or null when absent. */
  readSnapshot: (file: string) => Uint8Array | null;
}

// The committed trace is immutable for the lifetime of a build — inflate and
// parse it once, shared by the stacks/network/body endpoints. Failed loads are
// not cached so a transient fetch error can recover on the next request.
const bundleCache = new Map<string, Promise<DemoTraceBundle | null>>();

function getTraceBundle(path: string): Promise<DemoTraceBundle | null> {
  const cached = bundleCache.get(path);
  if (cached) return cached;
  const promise = loadTraceBundle(path)
    .catch(() => null)
    .then((result) => {
      if (!result) bundleCache.delete(path);
      return result;
    });
  bundleCache.set(path, promise);
  return promise;
}

async function loadTraceBundle(path: string): Promise<DemoTraceBundle | null> {
  if (!path.startsWith(ALLOWED_TRACE_PREFIX)) return null;

  const base = getDemoDbBaseUrl().replace(/\/$/, '');
  const response = await fetch(`${base}/${path}`);
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());

  const entries = await readZipEntries(bytes, () => true);
  const decoder = new TextDecoder();
  const textsOf = (suffix: string) =>
    entries
      .filter((e) => e.name.endsWith(suffix))
      .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
      .map((e) => decoder.decode(e.data));

  const traceTexts = textsOf('.trace');
  const resources = new Map(
    entries.filter((e) => e.name.startsWith('resources/')).map((e) => [e.name.slice('resources/'.length), e.data]),
  );
  const snapshotEntries = new Map(
    entries
      .filter(
        (e) => e.name.startsWith('aria/') || e.name.startsWith('screenshots/') || e.name.startsWith('screencast/'),
      )
      .map((e) => [e.name, e.data]),
  );
  const sourceEntries = new Map(entries.filter((e) => e.name.startsWith('src/')).map((e) => [e.name, e.data]));

  const readResource: TraceResourceReader = async (name, maxBytes) => {
    const exact = resources.get(name);
    if (exact) return maxBytes != null && exact.byteLength > maxBytes ? null : exact;
    // A body ref (v8 `_sha1` or v9 `_file`, already normalized to the bare
    // name by `matchNetworkBodySha1`) may carry the stored extension or not —
    // match on the bare hash.
    const bare = name.split('.')[0]!;
    for (const [known, data] of resources) {
      if (known.split('.')[0] === bare) return maxBytes != null && data.byteLength > maxBytes ? null : data;
    }
    return null;
  };

  return {
    parsed: traceTexts.length > 0 ? parseTraceTexts(traceTexts) : null,
    stacks: parseStacksTexts(textsOf('.stacks')),
    network: parseNetworkTexts(textsOf('.network')),
    readResource,
    readSource: traceSourceReader(sourceEntries.keys(), async (name) => sourceEntries.get(name) ?? null, readResource),
    embedsSources: sourceEntries.size > 0 || [...resources.keys()].some((name) => name.startsWith('src@')),
    readSnapshot: (file) => snapshotEntries.get(file) ?? null,
  };
}

/** The case's trace path + its spec file path, or nulls. */
async function resolveCaseTrace(testRunsCaseId: number): Promise<{ path: string | null; filePath: string | null }> {
  const db = await getDemoDb();
  const [traceRows, caseRows] = await Promise.all([
    db
      .select({ path: files.path })
      .from(files)
      .where(and(eq(files.testRunsCaseId, testRunsCaseId), eq(files.type, 'trace')))
      .limit(1),
    db
      .select({ filePath: testCases.filePath })
      .from(testRunsCases)
      .innerJoin(testCases, eq(testRunsCases.testCaseId, testCases.id))
      .where(eq(testRunsCases.id, testRunsCaseId))
      .limit(1),
  ]);
  return { path: traceRows[0]?.path ?? null, filePath: caseRows[0]?.filePath ?? null };
}

/** GET /api/test-run-cases/:id/trace-stacks — mirrors trace-stacks.get.ts. */
export async function apiGetDemoTraceStacks(testRunsCaseId: number): Promise<unknown> {
  const { path, filePath } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'no-trace' };
  const bundle = await getTraceBundle(path);
  if (!bundle?.parsed) return { status: 'no-trace' };
  return buildTraceCallStack(bundle.parsed, bundle.stacks, bundle.readSource, { knownTestFilePath: filePath });
}

/** The model of a loaded demo trace, built once per trace. */
function demoTraceModelOf(bundle: DemoTraceBundle, parsed: ParsedTraceData): TraceModel {
  bundle.model ??= buildTraceModel(parsed, {
    network: bundle.network,
    stacks: bundle.stacks,
    embedsSources: bundle.embedsSources,
  });
  return bundle.model;
}

/** The trace model listing every action, which the Timeline's join reads (mirrors `fullTraceModelOf`). */
function demoFullTraceModelOf(bundle: DemoTraceBundle, parsed: ParsedTraceData): TraceModel {
  const model = demoTraceModelOf(bundle, parsed);
  if (model.actions.length < MAX_MODEL_ACTIONS) return model;
  bundle.fullModel ??= buildTraceModel(parsed, {
    network: bundle.network,
    stacks: bundle.stacks,
    embedsSources: bundle.embedsSources,
    maxActions: Infinity,
  });
  return bundle.fullModel;
}

/** GET /api/test-run-cases/:id/trace-model — mirrors trace-model.get.ts. */
export async function apiGetDemoTraceModel(testRunsCaseId: number): Promise<TraceModelResponse> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await getTraceBundle(path) : null;
  if (!bundle?.parsed) return { status: 'no-trace' };
  return { status: 'ok', model: demoTraceModelOf(bundle, bundle.parsed) };
}

/** What the failure timeline reads of the trace: its start, its actions and its events (mirrors timeline.get.ts). */
export async function demoTraceTimeline(testRunsCaseId: number): Promise<TimelineTrace | null> {
  const { path, filePath } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await getTraceBundle(path) : null;
  if (!bundle?.parsed) return null;
  return buildTimelineTrace(bundle.parsed, bundle.stacks, demoFullTraceModelOf(bundle, bundle.parsed), {
    knownTestFilePath: filePath,
  });
}

/** GET /api/test-run-cases/:id/trace-action?action= — mirrors trace-action.get.ts. */
export async function apiGetDemoTraceAction(
  testRunsCaseId: number,
  query?: URLSearchParams,
): Promise<TraceActionResponse> {
  const action = query?.get('action') ?? '';
  if (!isTraceActionId(action)) throw demoHttpError(400, 'action must be an action id of the trace');
  const { path, filePath } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await getTraceBundle(path) : null;
  if (!bundle?.parsed) return { status: 'no-trace' };
  const parsed = bundle.parsed;
  return buildTraceActionDetails(parsed, demoTraceModelOf(bundle, parsed), action, {
    stacks: bundle.stacks,
    readSource: bundle.readSource,
    knownTestFilePath: filePath,
  });
}

/** What the call log of each action of an execution's trace says, for the attempt diff (`AttemptDiffPorts`). */
export async function demoTraceCallLogs(testRunsCaseId: number): Promise<AttemptCallLogs | null> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await getTraceBundle(path) : null;
  if (!bundle?.parsed) return null;
  bundle.callLogs ??= traceCallLogs(bundle.parsed, demoTraceModelOf(bundle, bundle.parsed));
  return bundle.callLogs;
}

/** GET /api/test-run-cases/:id/trace-network — mirrors trace-network.get.ts. */
export async function apiGetDemoTraceNetwork(testRunsCaseId: number): Promise<unknown> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'no-trace' };
  const bundle = await getTraceBundle(path);
  if (!bundle) return { status: 'no-trace' };
  const socketMessages = await readSocketMessages(bundle.network, bundle.readResource);
  const captured = await getCapturedRequestEvidence(await getDemoDb(), testRunsCaseId);
  return buildTraceNetwork(bundle.parsed, bundle.network, { socketMessages, captured });
}

/** GET /api/test-run-cases/:id/trace-network-body?sha1= — mirrors trace-network-body.get.ts. */
export async function apiGetDemoTraceNetworkBody(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const sha1 = (query?.get('sha1') ?? '').toLowerCase();
  if (!SHA1_NAME_RE.test(sha1)) return { status: 'not-found' };

  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'not-found' };
  const bundle = await getTraceBundle(path);
  if (!bundle) return { status: 'not-found' };

  const match = matchNetworkBodySha1(bundle.network, sha1);
  if (!match) return { status: 'not-found' };
  const bytes = await bundle.readResource(match.name);
  if (!bytes) return { status: 'not-found' };
  return buildTraceBodyPreview(bytes, match.mimeType);
}

/** Read an `aria/*.json` snapshot entry and convert it to the ARIA text form, or null. */
function readDemoAriaText(bundle: DemoTraceBundle, file: string): string | null {
  const bytes = bundle.readSnapshot(file);
  return bytes ? ariaJsonToText(new TextDecoder().decode(bytes)) : null;
}

/** GET /api/test-run-cases/:id/trace-snapshots — mirrors trace-snapshots.get.ts. */
export async function apiGetDemoTraceSnapshots(testRunsCaseId: number): Promise<unknown> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'no-trace', steps: [], failingCallId: null, hasAria: false, hasScreen: false };
  const bundle = await getTraceBundle(path);
  if (!bundle) return { status: 'no-trace', steps: [], failingCallId: null, hasAria: false, hasScreen: false };
  return buildTraceSnapshots(bundle.parsed, (file) => readDemoAriaText(bundle, file));
}

/** GET /api/test-run-cases/:id/trace-snapshot?callId=&kind=&phase= — mirrors trace-snapshot.get.ts. */
export async function apiGetDemoTraceSnapshot(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const callId = query?.get('callId') ?? '';
  const kind = query?.get('kind');
  const phase = snapshotPhaseOf(query?.get('phase'));
  if (!callId || (kind !== 'aria' && kind !== 'screen') || !phase) return undefined;

  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return undefined;
  const bundle = await getTraceBundle(path);
  const file = resolveSnapshotFile(bundle?.parsed ?? null, callId, kind, phase);
  if (!bundle || !file) return undefined;
  const bytes = bundle.readSnapshot(file);
  if (!bytes) return undefined;
  return binaryResponse(bytes, file, kind === 'aria' ? 'application/json' : 'image/png');
}

/** GET /api/test-run-cases/:id/trace-frames — mirrors trace-frames.get.ts. */
export async function apiGetDemoTraceFrames(testRunsCaseId: number): Promise<unknown> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await getTraceBundle(path) : null;
  if (!bundle) return { status: 'no-trace', pages: [], total: 0, capped: false, startEpochMs: null };
  return buildTraceFrames(bundle.parsed);
}

/** GET /api/test-run-cases/:id/trace-frame?name= — mirrors trace-frame.get.ts. */
export async function apiGetDemoTraceFrame(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const name = query?.get('name') ?? '';
  if (!name) return undefined;
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await getTraceBundle(path) : null;
  const source = traceFrameSource(bundle?.parsed ?? null, name);
  if (!bundle || !source) return undefined;
  const bytes = source.kind === 'resource' ? await bundle.readResource(source.name) : bundle.readSnapshot(source.name);
  const contentType = bytes ? traceImageContentType(bytes) : null;
  if (!bytes || !contentType) return undefined;
  return binaryResponse(bytes, name, contentType);
}
