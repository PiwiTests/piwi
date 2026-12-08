/**
 * Trace-derived evidence for demo mode: the trace model, an action's details, the call stack, the network, the
 * snapshots and the screencast, read in the browser from a trace the demo holds (committed, or imported by the
 * visitor) through the shared trace archive (`~~/server/utils/trace-archive`). Every stream runs through the exact node-free
 * builders the server uses (`~~/server/utils/trace-insights`, `trace-model`), so the demo behaves like production,
 * source resolution from `src/` and `resources/src@{sha1}.txt` entries included.
 */
import { and, eq } from 'drizzle-orm';
import { files, testCases, testRunsCases } from '~~/server/database/schema.sqlite';
import {
  buildTimelineTrace,
  buildTraceBodyPreview,
  buildTraceCallStack,
  buildTraceFrames,
  buildTraceNetwork,
  buildTraceSnapshots,
  matchNetworkBodySha1,
  readRequestBodies,
  readSocketMessages,
  resolveSnapshotFile,
  snapshotPhaseOf,
  traceFrameSource,
  traceImageContentType,
} from '~~/server/utils/trace-insights';
import { buildTraceActionDetails, isTraceActionId, traceCallLogs } from '~~/server/utils/trace-model';
import type { AttemptCallLogs } from '#shared/attempt-diff';
import type { TimelineTrace } from '#shared/failure-timeline';
import { ariaJsonToText } from '#shared/aria-json';
import { getCapturedRequestEvidence } from '#shared/handlers/test-cases';
import type { TraceActionResponse, TraceModelResponse } from '~~/types/api';
import type { TraceArchive } from '~~/server/utils/trace-archive';
import { demoTraceArchive } from '../trace-archives';
import { getDemoDb } from '../db.client';
import { binaryResponse } from './files';
import {
  MAX_TRACE_ATTACHMENT_BYTES,
  servedTraceAttachmentType,
  traceAttachmentLimit,
} from '~~/server/utils/trace-attachment-type';
import { demoHttpError } from './http-error';

const SHA1_NAME_RE = /^[a-f0-9]{40}(\.[a-z0-9]{1,10})?$/;

/** What the call log of each action of an archive says, once the attempt diff has read it. */
const callLogsOf = new WeakMap<TraceArchive, AttemptCallLogs>();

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
  const bundle = await demoTraceArchive(path);
  if (!bundle?.parsed) return { status: 'no-trace' };
  return buildTraceCallStack(bundle.parsed, bundle.stacks, bundle.readSource, { knownTestFilePath: filePath });
}

/** GET /api/test-run-cases/:id/trace-model — mirrors trace-model.get.ts. */
export async function apiGetDemoTraceModel(testRunsCaseId: number): Promise<TraceModelResponse> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await demoTraceArchive(path) : null;
  if (!bundle?.parsed) return { status: 'no-trace' };
  return { status: 'ok', model: bundle.model()! };
}

/** What the failure timeline reads of the trace: its start, its actions and its events (mirrors timeline.get.ts). */
export async function demoTraceTimeline(testRunsCaseId: number): Promise<TimelineTrace | null> {
  const { path, filePath } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await demoTraceArchive(path) : null;
  if (!bundle?.parsed) return null;
  return buildTimelineTrace(bundle.parsed, bundle.stacks, bundle.fullModel()!, {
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
  const bundle = path ? await demoTraceArchive(path) : null;
  if (!bundle?.parsed) return { status: 'no-trace' };
  return buildTraceActionDetails(bundle.parsed, bundle.model()!, action, {
    stacks: bundle.stacks,
    readSource: bundle.readSource,
    knownTestFilePath: filePath,
  });
}

/** What the call log of each action of an execution's trace says, for the attempt diff (`AttemptDiffPorts`). */
export async function demoTraceCallLogs(testRunsCaseId: number): Promise<AttemptCallLogs | null> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await demoTraceArchive(path) : null;
  if (!bundle?.parsed) return null;
  const known = callLogsOf.get(bundle);
  if (known) return known;
  const logs = traceCallLogs(bundle.parsed, bundle.model()!);
  callLogsOf.set(bundle, logs);
  return logs;
}

/** GET /api/test-run-cases/:id/trace-network — mirrors trace-network.get.ts. */
export async function apiGetDemoTraceNetwork(testRunsCaseId: number): Promise<unknown> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'no-trace' };
  const bundle = await demoTraceArchive(path);
  if (!bundle) return { status: 'no-trace' };
  const socketMessages = await readSocketMessages(bundle.network, bundle.readResource);
  const requestBodies = await readRequestBodies(bundle.network, bundle.readResource);
  const captured = await getCapturedRequestEvidence(await getDemoDb(), testRunsCaseId);
  return buildTraceNetwork(bundle.parsed, bundle.network, { socketMessages, requestBodies, captured });
}

/** GET /api/test-run-cases/:id/trace-network-body?sha1= — mirrors trace-network-body.get.ts. */
export async function apiGetDemoTraceNetworkBody(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const sha1 = (query?.get('sha1') ?? '').toLowerCase();
  if (!SHA1_NAME_RE.test(sha1)) return { status: 'not-found' };

  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'not-found' };
  const bundle = await demoTraceArchive(path);
  if (!bundle) return { status: 'not-found' };

  const match = matchNetworkBodySha1(bundle.network, sha1);
  if (!match) return { status: 'not-found' };
  const bytes = await bundle.readResource(match.name);
  if (!bytes) return { status: 'not-found' };
  return buildTraceBodyPreview(bytes, match.mimeType);
}

/** Every `aria/*.json` snapshot entry of an archive, as ARIA text, by entry name. */
async function readDemoAriaTexts(bundle: TraceArchive): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const name of bundle.entryNames) {
    if (!name.startsWith('aria/')) continue;
    const bytes = await bundle.readEntry(name);
    const text = bytes ? ariaJsonToText(new TextDecoder().decode(bytes)) : null;
    if (text !== null) texts.set(name, text);
  }
  return texts;
}

/** GET /api/test-run-cases/:id/trace-snapshots — mirrors trace-snapshots.get.ts. */
export async function apiGetDemoTraceSnapshots(testRunsCaseId: number): Promise<unknown> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return { status: 'no-trace', steps: [], failingCallId: null, hasAria: false, hasScreen: false };
  const bundle = await demoTraceArchive(path);
  if (!bundle) return { status: 'no-trace', steps: [], failingCallId: null, hasAria: false, hasScreen: false };
  const texts = await readDemoAriaTexts(bundle);
  return buildTraceSnapshots(bundle.parsed, (file) => texts.get(file) ?? null);
}

/** GET /api/test-run-cases/:id/trace-attachment?sha1= — mirrors trace-attachment.get.ts. */
export async function apiGetDemoTraceAttachment(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const sha1 = query?.get('sha1') ?? '';
  const limit = traceAttachmentLimit(query?.get('limit') ?? undefined);
  if (!/^[0-9a-f]{40}$/.test(sha1)) throw demoHttpError(400, 'sha1 must be 40 lowercase hex characters');
  if (limit === undefined) throw demoHttpError(400, 'limit must be a whole number of bytes');
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await demoTraceArchive(path) : null;
  const listed = bundle?.parsed?.actions.flatMap((action) => action.attachments ?? []).find((a) => a.sha1 === sha1);
  const bytes = bundle && listed ? await bundle.readEntry(`attachments/${sha1}`) : null;
  if (!bytes || !listed || bytes.length > MAX_TRACE_ATTACHMENT_BYTES) return undefined;
  if (limit !== null && bytes.length > limit) throw demoHttpError(413, `The attachment is longer than ${limit} bytes`);
  return binaryResponse(bytes, 'attachment', servedTraceAttachmentType(listed.contentType).contentType);
}

/** GET /api/test-run-cases/:id/trace-snapshot?callId=&kind=&phase= — mirrors trace-snapshot.get.ts. */
export async function apiGetDemoTraceSnapshot(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const callId = query?.get('callId') ?? '';
  const kind = query?.get('kind');
  const phase = snapshotPhaseOf(query?.get('phase'));
  if (!callId || (kind !== 'aria' && kind !== 'screen') || !phase) return undefined;

  const { path } = await resolveCaseTrace(testRunsCaseId);
  if (!path) return undefined;
  const bundle = await demoTraceArchive(path);
  const file = resolveSnapshotFile(bundle?.parsed ?? null, callId, kind, phase);
  if (!bundle || !file) return undefined;
  const bytes = await bundle.readEntry(file);
  if (!bytes) return undefined;
  return binaryResponse(bytes, file, kind === 'aria' ? 'application/json' : 'image/png');
}

/** GET /api/test-run-cases/:id/trace-frames — mirrors trace-frames.get.ts. */
export async function apiGetDemoTraceFrames(testRunsCaseId: number): Promise<unknown> {
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await demoTraceArchive(path) : null;
  if (!bundle) return { status: 'no-trace', pages: [], total: 0, capped: false, startEpochMs: null };
  return buildTraceFrames(bundle.parsed);
}

/** GET /api/test-run-cases/:id/trace-frame?name= — mirrors trace-frame.get.ts. */
export async function apiGetDemoTraceFrame(testRunsCaseId: number, query?: URLSearchParams): Promise<unknown> {
  const name = query?.get('name') ?? '';
  if (!name) return undefined;
  const { path } = await resolveCaseTrace(testRunsCaseId);
  const bundle = path ? await demoTraceArchive(path) : null;
  const source = traceFrameSource(bundle?.parsed ?? null, name);
  if (!bundle || !source) return undefined;
  const bytes =
    source.kind === 'resource' ? await bundle.readResource(source.name) : await bundle.readEntry(source.name);
  const contentType = bytes ? traceImageContentType(bytes) : null;
  if (!bytes || !contentType) return undefined;
  return binaryResponse(bytes, name, contentType);
}
