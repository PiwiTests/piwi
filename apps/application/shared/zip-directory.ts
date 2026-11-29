/**
 * Where a ZIP archive's central directory is, and an entry's ZIP64 values: the part of reading a ZIP that the
 * server's reader (`server/utils/trace-zip.ts`) and the demo's (`app/demo/trace-zip.client.ts`) share. Pure, over
 * `Uint8Array`, so the demo's service worker runs it as the server does.
 */

/** The 16-bit and 32-bit values a ZIP writes when the real one is in a ZIP64 record or extra field. */
export const ZIP64_COUNT = 0xffff;
const ZIP64_SIZE = 0xffffffff;

/** The ZIP64 end-of-directory locator's 20 bytes sit right before the end-of-directory record. */
export const ZIP64_LOCATOR_BYTES = 20;
/** The fixed part of a ZIP64 end-of-directory record. */
export const ZIP64_RECORD_BYTES = 56;

/** The archive's last bytes that can hold its end-of-directory record: the record and a comment of 65535 bytes. */
const TAIL_BYTES = 22 + 65535;

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** A 64-bit little-endian value of a ZIP64 record, refused past what a number holds exactly. */
function readUInt64(view: DataView, at: number): number {
  const value = view.getBigUint64(at, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid ZIP64 value');
  return Number(value);
}

/** Where the central directory is: its entry count, its first byte and the byte after its last record. */
interface ZipDirectoryLocation {
  entryCount: number;
  cdOffset: number;
  cdEnd: number;
}

/** The end-of-directory record's view of the directory, and whether a ZIP64 record names it instead (`zip64`). */
interface EndOfDirectory extends ZipDirectoryLocation {
  cdSize: number;
  recordStart: number;
  zip64: boolean;
}

/** The end-of-directory record among the archive's last bytes (`tail`, which starts at `tailStart`). */
function endOfDirectory(tail: Uint8Array, tailStart: number): EndOfDirectory {
  const view = viewOf(tail);
  let eocdOffset = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Not a valid ZIP (EOCD not found)');

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const recordStart = tailStart + eocdOffset;
  const zip64 = entryCount === ZIP64_COUNT || cdSize === ZIP64_SIZE || cdOffset === ZIP64_SIZE;
  if (!zip64 && cdOffset > recordStart) throw new Error('Invalid central directory offset');
  return { entryCount, cdOffset, cdEnd: recordStart, cdSize, recordStart, zip64 };
}

/**
 * Where the ZIP64 end-of-directory record starts, from the locator's bytes (`locator`, read right before the
 * end-of-directory record at `recordStart`), or null when there is no locator there.
 */
function zip64Locator(locator: Uint8Array, recordStart: number): number | null {
  if (locator.length < ZIP64_LOCATOR_BYTES) return null;
  const view = viewOf(locator);
  if (view.getUint32(0, true) !== 0x07064b50) return null;
  const recordOffset = readUInt64(view, 8);
  if (view.getUint32(4, true) !== 0 || view.getUint32(16, true) > 1) {
    throw new Error('Multi-disk ZIP archives are not supported');
  }
  if (recordOffset + ZIP64_RECORD_BYTES > recordStart - ZIP64_LOCATOR_BYTES) {
    throw new Error('Invalid ZIP64 end of central directory offset');
  }
  return recordOffset;
}

/** The directory a ZIP64 end-of-directory record (`record`, read at `recordOffset`) names. */
function zip64Directory(record: Uint8Array, recordOffset: number, locatorStart: number): ZipDirectoryLocation {
  const view = viewOf(record);
  if (record.length < ZIP64_RECORD_BYTES || view.getUint32(0, true) !== 0x06064b50) {
    throw new Error('Invalid ZIP64 end of central directory record');
  }
  const recordSize = readUInt64(view, 4);
  if (recordSize < ZIP64_RECORD_BYTES - 12 || recordOffset + 12 + recordSize > locatorStart) {
    throw new Error('Invalid ZIP64 end of central directory record');
  }
  if (view.getUint32(16, true) !== 0 || view.getUint32(20, true) !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported');
  }
  const entryCount = readUInt64(view, 32);
  const cdSize = readUInt64(view, 40);
  const cdOffset = readUInt64(view, 48);
  if (readUInt64(view, 24) !== entryCount) throw new Error('Multi-disk ZIP archives are not supported');
  if (cdOffset + cdSize > recordOffset) throw new Error('Invalid central directory offset');
  if (entryCount * 46 > cdSize) throw new Error('Truncated central directory');
  return { entryCount, cdOffset, cdEnd: cdOffset + cdSize };
}

/** A span of the archive a step of {@link zip64Location} needs: `length` bytes from `start`. */
interface ZipSpan {
  start: number;
  length: number;
}

/**
 * The directory of an archive whose end-of-directory record says ZIP64. Each step yields the span it needs and is
 * resumed with those bytes (fewer past the archive's end), so a reader of a buffer and a reader of a file share it.
 * Without a locator, a record whose only ZIP64 value is its entry count holds exactly 65535 entries.
 */
function* zip64Location(eocd: EndOfDirectory): Generator<ZipSpan, ZipDirectoryLocation, Uint8Array> {
  const locatorStart = eocd.recordStart - ZIP64_LOCATOR_BYTES;
  const recordOffset =
    locatorStart < 0
      ? null
      : zip64Locator(yield { start: locatorStart, length: ZIP64_LOCATOR_BYTES }, eocd.recordStart);
  if (recordOffset === null) {
    if (eocd.cdSize !== ZIP64_SIZE && eocd.cdOffset !== ZIP64_SIZE && eocd.cdOffset <= eocd.cdEnd) return eocd;
    throw new Error('ZIP64 end of central directory locator not found');
  }
  return zip64Directory(yield { start: recordOffset, length: ZIP64_RECORD_BYTES }, recordOffset, locatorStart);
}

/** The ZIP64 extra field (id 1) among a central directory record's extra fields (`extra`), or null without one. */
function zip64ExtraField(extra: Uint8Array): DataView | null {
  const view = viewOf(extra);
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = view.getUint16(pos, true);
    const size = view.getUint16(pos + 2, true);
    if (pos + 4 + size > extra.length) return null;
    if (id === 0x0001) return new DataView(extra.buffer, extra.byteOffset + pos + 4, size);
    pos += 4 + size;
  }
  return null;
}

/** An entry's sizes and local header offset, as its central directory record holds them. */
interface ZipEntryValues {
  uncompressedSize: number;
  compressedSize: number;
  localOffset: number;
}

/**
 * The entry `name`'s values, those its record writes as 0xFFFFFFFF taken from its ZIP64 extra field (`extra`, the
 * record's extra fields), which holds them in this order.
 */
export function zip64EntryValues(values: ZipEntryValues, extra: Uint8Array, name: string): ZipEntryValues {
  const { uncompressedSize, compressedSize, localOffset } = values;
  if (uncompressedSize !== ZIP64_SIZE && compressedSize !== ZIP64_SIZE && localOffset !== ZIP64_SIZE) return values;
  const field = zip64ExtraField(extra);
  let at = 0;
  const next = () => {
    if (!field || at + 8 > field.byteLength) throw new Error(`Invalid ZIP64 extra field for "${name}"`);
    at += 8;
    return readUInt64(field, at - 8);
  };
  return {
    uncompressedSize: uncompressedSize === ZIP64_SIZE ? next() : uncompressedSize,
    compressedSize: compressedSize === ZIP64_SIZE ? next() : compressedSize,
    localOffset: localOffset === ZIP64_SIZE ? next() : localOffset,
  };
}

/** The directory of an archive held whole in `data`. */
export function locateZipDirectory(data: Uint8Array): ZipDirectoryLocation {
  const tailStart = Math.max(0, data.length - TAIL_BYTES);
  const eocd = endOfDirectory(data.subarray(tailStart), tailStart);
  if (!eocd.zip64) return eocd;
  const steps = zip64Location(eocd);
  let step = steps.next();
  while (!step.done) step = steps.next(data.subarray(step.value.start, step.value.start + step.value.length));
  return step.value;
}

/** The directory of an archive of `size` bytes read through `read` (bytes from a position, fewer past the end). */
export async function locateZipDirectoryAt(
  size: number,
  read: (start: number, length: number) => Promise<Uint8Array>,
): Promise<ZipDirectoryLocation> {
  const tailStart = Math.max(0, size - TAIL_BYTES);
  const eocd = endOfDirectory(await read(tailStart, size - tailStart), tailStart);
  if (!eocd.zip64) return eocd;
  const steps = zip64Location(eocd);
  let step = steps.next();
  while (!step.done) step = steps.next(await read(step.value.start, step.value.length));
  return step.value;
}
