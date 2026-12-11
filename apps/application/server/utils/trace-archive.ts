/**
 * A trace archive read from its ZIP: a local trace file or a trace the demo holds, read in the browser, or a trace an
 * offline export renders. Its event streams are parsed once, its resources, sources, snapshots and frames read from the
 * archive as asked, so a large archive never sits whole in memory. Everything built from it goes through the server's node-free builders, as a stored trace's routes
 * do, so the trace view shows a local file as it shows a stored trace.
 */
import {
  parseResourceSnapshots,
  parseTraceTexts,
  traceFileRank,
  type ParsedTraceData,
  type TraceResource,
} from './trace-events';
import {
  parseNetworkTexts,
  parseStacksTexts,
  screencastImageDataUri,
  traceSourceReader,
  type TraceResourceReader,
  type TraceResourceSnapshot,
  type TraceSourceReader,
  type TraceStacksIndex,
} from './trace-insights';
import { buildTraceModel, MAX_MODEL_ACTIONS } from './trace-model';
import {
  DOM_SNAPSHOT_CAP_CHARS,
  extractDomSnapshot,
  MAX_SCREENCAST_URI_CHARS,
  withCanvasScreencast,
  type DomSnapshotResult,
  type SnapshotMoment,
  withoutFrameUrls,
} from './dom-snapshot-render';
import { inlineSnapshotAssets } from './snapshot-assets';
import type { TraceModel } from '~~/types/api';

/** A ZIP's entries, as a trace archive reads them: the browser's reader (`app/utils/trace-zip.ts`) or the server's. */
export interface TraceZip {
  readonly entryNames: readonly string[];
  /** An entry's bytes, or null when it cannot be read. */
  readEntry(name: string): Promise<Uint8Array | null>;
  /** An entry's size once inflated, as its directory records it, without reading it; null for no such entry. */
  entrySize(name: string): number | null;
}

export interface TraceArchive {
  /** The archive's entries, by name. */
  readonly entryNames: readonly string[];
  /** The trace's events, or null for an archive that holds no `.trace` stream. */
  readonly parsed: ParsedTraceData | null;
  readonly stacks: TraceStacksIndex | null;
  readonly network: TraceResourceSnapshot[];
  /** Each captured resource by the URL it was fetched from, which a snapshot's stylesheets and images name. */
  readonly resourcesByUrl: Map<string, TraceResource>;
  /** A `resources/` entry by its name, with or without its extension. */
  readonly readResource: TraceResourceReader;
  readonly readSource: TraceSourceReader;
  /** Whether the trace embeds any source file, in either layout. */
  readonly embedsSources: boolean;
  /** Any entry's bytes (an `aria/`, `screenshots/` or `screencast/` one), or null when absent or unreadable. */
  readEntry(name: string): Promise<Uint8Array | null>;
  /** The trace model, built once. */
  model(): TraceModel | null;
  /** The trace model listing every action, which the Timeline's join reads, built once. */
  fullModel(): TraceModel | null;
}

/**
 * Opens a ZIP as a trace archive: the `.trace`, `.stacks` and `.network` streams are read and parsed now, everything
 * else when asked for.
 */
export async function openTraceArchive(zip: TraceZip): Promise<TraceArchive> {
  const decoder = new TextDecoder();
  const textsOf = async (suffix: string) => {
    // The streams sit at the archive's root, as Playwright writes them and the server reads them.
    const names = zip.entryNames.filter((name) => !name.includes('/') && name.endsWith(suffix));
    names.sort((a, b) => traceFileRank(a) - traceFileRank(b));
    const texts: string[] = [];
    for (const name of names) {
      // A corrupt stream costs its events, not the whole trace.
      const bytes = await zip.readEntry(name);
      if (bytes) texts.push(decoder.decode(bytes));
    }
    return texts;
  };
  const traceTexts = await textsOf('.trace');
  const networkTexts = await textsOf('.network');
  const stackTexts = await textsOf('.stacks');

  // A body ref (v8 `_sha1` or v9 `_file`) may carry the stored extension or not: the bare hash finds either.
  const resourceEntries = new Map<string, string>();
  const byHash = new Map<string, string>();
  for (const name of zip.entryNames) {
    if (!name.startsWith('resources/')) continue;
    const short = name.slice('resources/'.length);
    resourceEntries.set(short, name);
    byHash.set(short.split('.')[0]!, name);
  }
  const readResource: TraceResourceReader = async (name, maxBytes) => {
    const entry = resourceEntries.get(name) ?? byHash.get(name.split('.')[0]!);
    if (!entry || (maxBytes != null && (zip.entrySize(entry) ?? 0) > maxBytes)) return null;
    const bytes = await zip.readEntry(entry);
    return bytes && (maxBytes == null || bytes.byteLength <= maxBytes) ? bytes : null;
  };
  const sources = zip.entryNames.filter((name) => name.startsWith('src/'));

  const parsed = traceTexts.length > 0 ? parseTraceTexts(traceTexts) : null;
  const network = parseNetworkTexts(networkTexts);
  const stacks = parseStacksTexts(stackTexts);
  const embedsSources = sources.length > 0 || [...resourceEntries.keys()].some((name) => name.startsWith('src@'));
  let model: TraceModel | undefined;
  let fullModel: TraceModel | undefined;
  const build = (maxActions?: number) =>
    buildTraceModel(parsed!, { network, stacks, embedsSources, ...(maxActions ? { maxActions } : {}) });
  const listedModel = (): TraceModel | null => {
    if (!parsed) return null;
    model ??= build();
    return model;
  };

  return {
    entryNames: zip.entryNames,
    parsed,
    stacks,
    network,
    resourcesByUrl: parseResourceSnapshots(networkTexts),
    readResource,
    readSource: traceSourceReader(sources, (name) => zip.readEntry(name), readResource),
    embedsSources,
    readEntry: (name) => (zip.entryNames.includes(name) ? zip.readEntry(name) : Promise.resolve(null)),
    model: listedModel,
    fullModel() {
      const listed = listedModel();
      if (!listed || listed.actions.length < MAX_MODEL_ACTIONS) return listed;
      fullModel ??= build(Infinity);
      return fullModel;
    },
  };
}

/** Options for {@link archivePage}. */
export interface ArchivePageOptions {
  /** The trace's events to render from, when they differ from the archive's (a live page's, its secrets hidden). */
  data?: ParsedTraceData;
}

/**
 * The page a trace archive holds at a moment, rendered as a stored trace's page views render it (`getTraceDomSnapshot`
 * with its styles inlined): child frames rendered in place, stylesheets and images inlined from the archive's
 * resources, canvases drawn from the screencast frame nearest the snapshot. With `exact`, that moment or nothing.
 */
export async function archivePage(
  archive: TraceArchive,
  at?: SnapshotMoment,
  options: ArchivePageOptions = {},
): Promise<DomSnapshotResult> {
  const data = options.data ?? archive.parsed;
  if (!data) return { status: 'no-trace' };
  const view = { keepInlineImages: true, childFrames: true, canvases: true };
  const result = extractDomSnapshot(data, DOM_SNAPSHOT_CAP_CHARS, view, at);
  let inlined = withoutFrameUrls(result);
  try {
    inlined = await inlineSnapshotAssets(result, {
      byUrl: archive.resourcesByUrl,
      read: (resource) => archive.readResource(resource.sha1),
    });
  } catch {
    // Inlining only decorates the page: it is shown without it.
  }
  if (!inlined.screencastFrame) return inlined;
  const frame = await archive.readEntry(inlined.screencastFrame).catch(() => null);
  return withCanvasScreencast(inlined, screencastImageDataUri(frame, MAX_SCREENCAST_URI_CHARS));
}
