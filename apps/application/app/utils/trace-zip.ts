/**
 * Minimal browser-side ZIP reader, for the trace archives and imports the app reads in the browser: a local trace
 * file, the demo's traces and its imports.
 *
 * Mirrors the server's `trace-zip.ts`, including its split: walk the central
 * directory first, then inflate individual entries on demand. Importing a
 * multi-hundred-megabyte archive in a service worker makes that split matter —
 * inflating every entry up front would hold the whole archive twice.
 *
 * Two front doors onto the same parser. The committed demo traces arrive as
 * bytes, so `readZipDirectory` works over a buffer. An imported archive arrives
 * as the uploaded `File`, and a ZIP is a random-access format — so `openZipBlob`
 * reads the directory out of a slice and then slices each entry as it is asked
 * for, and the archive never has to exist in the JS heap at all.
 *
 * Built on DataView + DecompressionStream('deflate-raw') instead of Buffer +
 * node:zlib so it runs in the worker. An entry whose data is corrupt or uses
 * an unsupported method is skipped rather than crashing (same posture as the
 * server's `parseZip`); a directory that cannot be read, a malformed ZIP64
 * record or extra field included, refuses the archive.
 */

import { locateZipDirectory, locateZipDirectoryAt, zip64EntryValues } from '#shared/zip-directory';

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** Central-directory metadata for one entry — no decompression performed. */
export interface ZipEntryMeta {
  name: string;
  /** Compression method: 0 = stored, 8 = deflated. */
  method: number;
  compressedSize: number;
  /** The size the directory declares once inflated: an entry inflates no further. */
  uncompressedSize: number;
  /** Byte offset in the source buffer where compressed data begins. */
  dataStart: number;
}

/** As recorded in the central directory, before the local header is read. */
interface CentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Offset of the entry's local header, which precedes its data. */
  localOffset: number;
}

const CD_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

/** Fixed size of a local file header, before its name and extra fields. */
const LOCAL_HEADER_SIZE = 30;

/**
 * An entry's deflated bytes inflated, or null once they pass `maxBytes`, the size its directory declares: the stream
 * stops there, so an entry that declares less than it holds never inflates further.
 */
async function inflateRaw(compressed: Blob, maxBytes: number): Promise<Uint8Array | null> {
  const reader = compressed.stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(read.value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** Parse the central directory's own bytes into one record per entry. */
function parseDirectory(cd: Uint8Array, entryCount: number): CentralEntry[] {
  const view = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const decoder = new TextDecoder();
  const entries: CentralEntry[] = [];
  let pos = 0;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cd.length) throw new Error('Truncated central directory');
    if (view.getUint32(pos, true) !== CD_SIGNATURE) throw new Error('Invalid CD entry signature');

    const method = view.getUint16(pos + 10, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const name = decoder.decode(cd.subarray(pos + 46, pos + 46 + nameLen));
    const extraStart = pos + 46 + nameLen;
    const values = {
      compressedSize: view.getUint32(pos + 20, true),
      uncompressedSize: view.getUint32(pos + 24, true),
      localOffset: view.getUint32(pos + 42, true),
    };

    pos += 46 + nameLen + extraLen + commentLen;

    // Directories are never entries we can read.
    if (name.endsWith('/')) continue;
    const { compressedSize, uncompressedSize, localOffset } = zip64EntryValues(
      values,
      cd.subarray(extraStart, extraStart + extraLen),
      name,
    );

    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
  }

  return entries;
}

/**
 * Where an entry's data begins, from its local header — the central directory
 * records the header's offset, and only the header knows how long it is.
 * Returns null when the header is missing or the entry runs past the archive.
 */
function resolveDataStart(header: DataView, entry: CentralEntry, archiveSize: number): number | null {
  if (header.byteLength < LOCAL_HEADER_SIZE) return null;
  if (header.getUint32(0, true) !== LOCAL_SIGNATURE) return null;

  const nameLen = header.getUint16(26, true);
  const extraLen = header.getUint16(28, true);
  const dataStart = entry.localOffset + LOCAL_HEADER_SIZE + nameLen + extraLen;

  return dataStart + entry.compressedSize > archiveSize ? null : dataStart;
}

/**
 * Walk the central directory and return entry metadata, decompressing nothing.
 * Throws when the buffer is not a ZIP at all.
 */
export function readZipDirectory(bytes: Uint8Array<ArrayBuffer>): ZipEntryMeta[] {
  const { entryCount, cdOffset, cdEnd } = locateZipDirectory(bytes);

  const cd = bytes.subarray(cdOffset, cdEnd);
  const metas: ZipEntryMeta[] = [];

  for (const entry of parseDirectory(cd, entryCount)) {
    if (entry.localOffset + LOCAL_HEADER_SIZE > bytes.length) continue;
    const header = new DataView(bytes.buffer, bytes.byteOffset + entry.localOffset, LOCAL_HEADER_SIZE);
    const dataStart = resolveDataStart(header, entry, bytes.length);
    if (dataStart === null) continue;

    const { name, method, compressedSize, uncompressedSize } = entry;
    metas.push({ name, method, compressedSize, uncompressedSize, dataStart });
  }

  return metas;
}

/**
 * Decompress one entry. A stored entry is returned as a view into the archive,
 * so reading it costs nothing until the caller keeps it. Returns null for a
 * corrupt entry or a compression method this reader does not implement.
 */
export async function inflateZipEntry(bytes: Uint8Array<ArrayBuffer>, meta: ZipEntryMeta): Promise<Uint8Array | null> {
  try {
    const compressed = bytes.subarray(meta.dataStart, meta.dataStart + meta.compressedSize);
    if (meta.method === 0) return compressed;
    if (meta.method === 8) {
      return await inflateRaw(new Blob([compressed as Uint8Array<ArrayBuffer>]), meta.uncompressedSize);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Read the entries whose names pass `include`, with their decompressed data.
 * Convenience over the two functions above, for callers reading a small
 * filtered subset — an import reads on demand instead.
 */
export async function readZipEntries(
  bytes: Uint8Array<ArrayBuffer>,
  include: (name: string) => boolean,
): Promise<ZipEntry[]> {
  const entries: ZipEntry[] = [];
  for (const meta of readZipDirectory(bytes)) {
    if (!include(meta.name)) continue;
    const data = await inflateZipEntry(bytes, meta);
    if (data) entries.push({ name: meta.name, data });
  }
  return entries;
}

/** An archive opened for reading, without any of it held in the JS heap. */
export interface ZipArchive {
  entryNames: string[];
  readEntry: (name: string) => Promise<Uint8Array | null>;
  /** An entry's size once inflated, as its directory records it, without reading it; null for no such entry. */
  entrySize: (name: string) => number | null;
}

/**
 * Open a `Blob` — in practice the uploaded `File` — as a ZIP.
 *
 * Reads only the tail and the central directory up front, then slices each
 * entry out of the blob as it is asked for. The browser keeps the blob's bytes
 * where it wants them, so a 400 MB import costs the heap one inflated entry at
 * a time rather than the whole archive.
 */
export async function openZipBlob(blob: Blob): Promise<ZipArchive> {
  const { entryCount, cdOffset, cdEnd } = await locateZipDirectoryAt(
    blob.size,
    async (start, length) => new Uint8Array(await blob.slice(start, start + length).arrayBuffer()),
  );

  const cd = new Uint8Array(await blob.slice(cdOffset, cdEnd).arrayBuffer());
  const byName = new Map(parseDirectory(cd, entryCount).map((entry) => [entry.name, entry]));

  return {
    entryNames: [...byName.keys()],

    entrySize: (name) => byName.get(name)?.uncompressedSize ?? null,

    async readEntry(name) {
      const entry = byName.get(name);
      if (!entry) return null;

      try {
        // Two reads: the local header, which says where the data starts, and
        // then the data itself. Both are slices — neither touches the rest.
        const headerEnd = Math.min(blob.size, entry.localOffset + LOCAL_HEADER_SIZE);
        const header = await blob.slice(entry.localOffset, headerEnd).arrayBuffer();
        const dataStart = resolveDataStart(new DataView(header), entry, blob.size);
        if (dataStart === null) return null;

        const compressed = blob.slice(dataStart, dataStart + entry.compressedSize);
        if (entry.method === 0) {
          return entry.compressedSize === entry.uncompressedSize
            ? new Uint8Array(await compressed.arrayBuffer())
            : null;
        }
        if (entry.method === 8) return await inflateRaw(compressed, entry.uncompressedSize);
        return null;
      } catch {
        return null;
      }
    },
  };
}
