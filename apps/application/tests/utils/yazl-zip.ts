import { expect } from 'vitest';
import { ZipFile as YazlZipFile } from 'yazl';

/**
 * A ZIP as yazl, the writer of Playwright's traces and blob reports, writes it.
 *
 * yazl looks for the next entry to write from its first entry on, a time quadratic in the entry count. An uncompressed
 * entry is written as soon as it is added, so each one is set aside from yazl's list until `end` writes the central
 * directory: the same bytes, in linear time.
 */
export function yazlZip(
  entries: { name: string; data: Buffer }[],
  { zip64 = false, compress = false } = {},
): Promise<Buffer> {
  const zip = new YazlZipFile();
  const list = zip as unknown as { entries: unknown[] };
  const written: unknown[] = [];
  for (const { name, data } of entries) {
    zip.addBuffer(data, name, { compress, forceZip64Format: zip64 });
    if (!compress) written.push(list.entries.pop());
  }
  if (!compress) list.entries = written;
  zip.end({ forceZip64Format: zip64, comment: '' });
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}

/**
 * Where the ZIP64 locator, the ZIP64 end-of-directory record and the central directory of an archive start, for an
 * archive with no comment, as {@link yazlZip} writes it.
 */
export function zip64Offsets(zip: Buffer) {
  const locator = zip.length - 22 - 20;
  expect(zip.readUInt32LE(locator)).toBe(0x07064b50);
  const record = Number(zip.readBigUInt64LE(locator + 8));
  expect(zip.readUInt32LE(record)).toBe(0x06064b50);
  return { locator, record, directory: Number(zip.readBigUInt64LE(record + 48)) };
}

/** Where the ZIP64 extra field (id 1) of the central directory record at `record` starts. */
export function zip64ExtraField(zip: Buffer, record: number): number {
  let pos = record + 46 + zip.readUInt16LE(record + 28);
  const end = pos + zip.readUInt16LE(record + 30);
  while (pos < end && zip.readUInt16LE(pos) !== 0x0001) pos += 4 + zip.readUInt16LE(pos + 2);
  expect(pos).toBeLessThan(end);
  return pos;
}
