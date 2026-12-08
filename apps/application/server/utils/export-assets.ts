import {
  clampNumber,
  DEFAULT_EXPORT_MAX_BYTES,
  DEFAULT_EXPORT_MAX_CASES,
  DEFAULT_EXPORT_MAX_INLINE_BYTES,
  MAX_EXPORT_MAX_BYTES,
  MAX_EXPORT_MAX_CASES,
  MAX_EXPORT_MAX_INLINE_BYTES,
  MIN_EXPORT_MAX_BYTES,
  MIN_EXPORT_MAX_CASES,
  MIN_EXPORT_MAX_INLINE_BYTES,
} from '#shared/export/limits';
import type { ExportAsset, ExportAssetReader, ExportBudget } from '#shared/export/types';
import { readFileResolvingTrace } from './trace-reconstruct';
import { escapesStorageRoot } from './sanitize-filename';
import { openTraceArchive, type TraceZip } from './trace-archive';
import { renderTracePage, type TracePageOptions } from './trace-page';
import { decompressEntry, parseZipDirectory } from './trace-zip';

function envNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return clampNumber(parsed, min, max);
}

export function resolveExportBudget(): ExportBudget {
  return {
    maxInlineBytes: envNumber(
      'PIWI_EXPORT_MAX_INLINE_BYTES',
      DEFAULT_EXPORT_MAX_INLINE_BYTES,
      MIN_EXPORT_MAX_INLINE_BYTES,
      MAX_EXPORT_MAX_INLINE_BYTES,
    ),
    maxTotalBytes: envNumber(
      'PIWI_EXPORT_MAX_BYTES',
      DEFAULT_EXPORT_MAX_BYTES,
      MIN_EXPORT_MAX_BYTES,
      MAX_EXPORT_MAX_BYTES,
    ),
  };
}

export function resolveExportMaxCases(): number {
  return envNumber('PIWI_EXPORT_MAX_CASES', DEFAULT_EXPORT_MAX_CASES, MIN_EXPORT_MAX_CASES, MAX_EXPORT_MAX_CASES);
}

/**
 * Reads evidence out of the configured storage backend. Trace blobs are
 * rebuilt into complete archives on the way out, so an exported trace opens in
 * a trace viewer instead of failing on missing resources.
 */
export const serverAssetReader: ExportAssetReader = {
  async read(asset: ExportAsset): Promise<Uint8Array | null> {
    // The paths come from `files` rows, but an export is a bulk read of many of
    // them — keep the same traversal guard the file endpoint applies.
    if (escapesStorageRoot(asset.storagePath)) return null;

    const buffer = await readFileResolvingTrace(asset.storagePath);
    if (!buffer) return null;
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  },
};

/** A ZIP held in memory, read by this server's reader: each entry inflated as it is asked for. */
function bufferTraceZip(bytes: Uint8Array): TraceZip {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metas = new Map(parseZipDirectory(data).map((meta) => [meta.name, meta]));
  return {
    entryNames: [...metas.keys()],
    entrySize: (name) => metas.get(name)?.uncompressedSize ?? null,
    async readEntry(name) {
      const meta = metas.get(name);
      if (!meta) return null;
      try {
        return new Uint8Array(await decompressEntry(data, meta));
      } catch {
        return null;
      }
    },
  };
}

/** The trace view of a trace archive an export carries, read on this server (`renderTracePage`). */
export async function serverTracePage(bytes: Uint8Array, options: TracePageOptions): Promise<string | null> {
  let zip: TraceZip;
  try {
    zip = bufferTraceZip(bytes);
  } catch {
    return null;
  }
  return renderTracePage(await openTraceArchive(zip), options);
}
