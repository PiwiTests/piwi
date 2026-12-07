import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { ArchiveError, openArchive, openArchiveFile } from '../../server/utils/archive-reader';
import {
  buildCompressedZip,
  buildZip,
  tableCrc32,
  decompressEntry,
  decompressFileEntry,
  openZipFile,
  parseZip,
  parseZipDirectory,
  readZipDirectory,
  ZipLimitError,
} from '../../server/utils/trace-zip';
import { parseZipSync } from '../utils/zip';
import { yazlZip, zip64ExtraField, zip64Offsets } from '../utils/yazl-zip';

describe('buildZip / parseZipSync round-trip', () => {
  test('stores and recovers every entry unchanged', () => {
    const entries = [
      { name: 'trace.trace', data: Buffer.from('{"type":"context"}\n') },
      { name: 'trace.network', data: Buffer.from('{"type":"network"}\n') },
      { name: 'resources/abc.bin', data: Buffer.from(Array.from({ length: 256 }, (_, i) => i)) },
    ];
    const parsed = parseZipSync(buildZip(entries));
    expect(parsed).toHaveLength(3);
    for (const orig of entries) {
      const found = parsed.find((e) => e.name === orig.name);
      expect(found?.data.equals(orig.data)).toBe(true);
    }
  });

  test('round-trips several larger entries', () => {
    const large = Buffer.alloc(128 * 1024, 0x42);
    const parsed = parseZipSync(
      buildZip([
        { name: 'big1.dat', data: large },
        { name: 'big2.dat', data: large },
      ]),
    );
    expect(parsed).toHaveLength(2);
    for (const e of parsed) expect(e.data.equals(large)).toBe(true);
  });

  test('produces a valid empty archive', () => {
    expect(parseZipSync(buildZip([]))).toHaveLength(0);
  });
});

describe('the CRC-32 an archive declares', () => {
  const entries = [
    { name: 'trace.trace', data: Buffer.from('{"type":"before"}\n'.repeat(300)) },
    { name: 'resources/shot.png', data: randomBytes(4096) },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ];

  /** The CRC-32 each entry's local header and central directory record declare, by name. */
  function declaredCrcs(zip: Buffer): { local: Map<string, number>; central: Map<string, number> } {
    const local = new Map(
      parseZipDirectory(zip).map((meta) => [
        meta.name,
        zip.readUInt32LE(meta.dataStart - 30 - Buffer.byteLength(meta.name) + 14),
      ]),
    );
    const central = new Map<string, number>();
    const end = zip.length - 22;
    let pos = zip.readUInt32LE(end + 16);
    for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
      const nameLength = zip.readUInt16LE(pos + 28);
      central.set(zip.toString('utf8', pos + 46, pos + 46 + nameLength), zip.readUInt32LE(pos + 16));
      pos += 46 + nameLength;
    }
    return { local, central };
  }

  test("is each entry's data's, stored or deflated", async () => {
    const expected = new Map(entries.map((entry) => [entry.name, crc32(entry.data)]));
    expect(declaredCrcs(buildZip(entries))).toEqual({ local: expected, central: expected });
    const compressed = await buildCompressedZip(entries);
    expect(parseZipDirectory(compressed).find((meta) => meta.name === 'trace.trace')!.method).toBe(8);
    expect(declaredCrcs(compressed)).toEqual({ local: expected, central: expected });
  });

  test("reads the same from the lookup table as from zlib's", () => {
    for (const data of [Buffer.alloc(0), Buffer.from('a'), randomBytes(70_000)]) {
      expect(tableCrc32(data)).toBe(crc32(data));
    }
  });
});

describe('buildCompressedZip', () => {
  const compressibleText = Buffer.from('{"type":"before","callId":"call@1","value":123}\n'.repeat(200), 'utf8');

  test('deflates a compressible entry, shrinks the archive, and round-trips it', async () => {
    const stored = buildZip([{ name: 'trace.trace', data: compressibleText }]);
    const compressed = await buildCompressedZip([{ name: 'trace.trace', data: compressibleText }]);

    expect(compressed.length).toBeLessThan(stored.length);
    expect(parseZipDirectory(compressed)[0]!.method).toBe(8); // deflated
    expect(parseZipSync(compressed)[0]!.data.equals(compressibleText)).toBe(true);
  });

  test('stores an incompressible entry rather than growing it', async () => {
    const highEntropy = randomBytes(8192);
    const zip = await buildCompressedZip([{ name: 'shot.png', data: highEntropy }]);
    expect(parseZipDirectory(zip)[0]!.method).toBe(0); // stored — deflate would not have shrunk it
    expect(parseZipSync(zip)[0]!.data.equals(highEntropy)).toBe(true);
  });

  test('leaves tiny entries stored', async () => {
    const [meta] = parseZipDirectory(await buildCompressedZip([{ name: 'small.txt', data: Buffer.from('short') }]));
    expect(meta!.method).toBe(0);
  });

  test('mixes deflated and stored entries in one archive and recovers all of them', async () => {
    const png = randomBytes(4096);
    const zip = await buildCompressedZip([
      { name: 'trace.trace', data: compressibleText },
      { name: 'resources/shot.png', data: png },
    ]);
    const metas = parseZipDirectory(zip);
    expect(metas.find((m) => m.name === 'trace.trace')!.method).toBe(8);
    expect(metas.find((m) => m.name === 'resources/shot.png')!.method).toBe(0);

    const parsed = parseZipSync(zip);
    expect(parsed.find((e) => e.name === 'trace.trace')!.data.equals(compressibleText)).toBe(true);
    expect(parsed.find((e) => e.name === 'resources/shot.png')!.data.equals(png)).toBe(true);
  });
});

describe('buildZip bounded allocation', () => {
  test('rejects an entry whose size exceeds the cap without allocating it', () => {
    // A length taken from (hostile or corrupt) data that would drive a
    // multi-gigabyte allocation must be refused before any buffer is built.
    const oversized = { name: 'huge.bin', data: { length: 2 * 1024 * 1024 * 1024 } as unknown as Buffer };
    expect(() => buildZip([oversized])).toThrow();
  });

  test('rejects a negative or non-integer entry size', () => {
    expect(() => buildZip([{ name: 'bad.bin', data: { length: -1 } as unknown as Buffer }])).toThrow();
    expect(() => buildZip([{ name: 'bad.bin', data: { length: 1.5 } as unknown as Buffer }])).toThrow();
  });
});

describe('parseZip corrupt / oversized fields', () => {
  test('throws cleanly on data that is not a ZIP', () => {
    expect(() => parseZipSync(Buffer.from('definitely not a zip'))).toThrow();
    expect(() => parseZipSync(Buffer.alloc(0))).toThrow();
  });

  test('throws on a truncated archive rather than reading past the buffer', () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('hello world') }]);
    // Drop the central directory + EOCD so the directory parse cannot complete.
    const truncated = zip.subarray(0, 20);
    expect(() => parseZipDirectory(truncated)).toThrow();
  });

  test('skips an entry whose declared size runs past the buffer, keeping valid entries', () => {
    const zip = buildZip([
      { name: 'corrupt.dat', data: Buffer.from('AAAA') },
      { name: 'good.dat', data: Buffer.from('BBBB') },
    ]);

    // Overwrite the first central-directory entry's compressed-size field with a
    // value far larger than the archive. A naive parser would try to slice that
    // many bytes; the guard must skip the entry instead.
    const eocdOffset = zip.length - 22;
    const cdOffset = zip.readUInt32LE(eocdOffset + 16);
    expect(zip.readUInt32LE(cdOffset)).toBe(0x02014b50); // central-directory signature
    zip.writeUInt32LE(0xfffffff0, cdOffset + 20); // compressed size

    // The directory still parses (the field is not bounds-checked there)…
    const metas = parseZipDirectory(zip);
    expect(metas).toHaveLength(2);
    expect(metas[0]!.compressedSize).toBe(0xfffffff0);

    // …but decompression skips the corrupt entry and returns only the valid one,
    // never allocating the bogus length.
    const parsed = parseZipSync(zip);
    expect(parsed.map((e) => e.name)).toEqual(['good.dat']);
    expect(parsed[0]!.data.toString()).toBe('BBBB');
  });
});

/** A ZIP whose central directory lists `count` entries that all point at one deflated local entry. */
function sharedBytesZip(count: number, inflated: Buffer): Buffer {
  const name = Buffer.from('a.trace');
  const deflated = deflateRawSync(inflated);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(deflated.length, 18);
  local.writeUInt32LE(inflated.length, 22);
  local.writeUInt16LE(name.length, 26);
  const head = Buffer.concat([local, name, deflated]);
  const entries: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(deflated.length, 20);
    cd.writeUInt32LE(inflated.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(0, 42); // every entry at the same local header
    entries.push(cd, name);
  }
  const cd = Buffer.concat(entries);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(head.length, 16);
  return Buffer.concat([head, cd, eocd]);
}

describe('ZIP limits', () => {
  test('refuses entries that share their bytes', () => {
    const zip = sharedBytesZip(3, Buffer.alloc(1024, 0x61));
    expect(() => parseZipDirectory(zip)).toThrow(ZipLimitError);
    return expect(parseZip(zip)).rejects.toThrow(ZipLimitError);
  });

  test('refuses an archive whose entries declare more than its budget', () => {
    const zip = buildZip([
      { name: 'a.trace', data: Buffer.alloc(600, 0x61) },
      { name: 'b.trace', data: Buffer.alloc(600, 0x62) },
    ]);
    expect(() => parseZipDirectory(zip, { maxInflatedBytes: 1000 })).toThrow(ZipLimitError);
    expect(parseZipDirectory(zip, { maxInflatedBytes: 1200 })).toHaveLength(2);
  });

  test('an entry never inflates past the size it declares', async () => {
    const zip = await buildCompressedZip([{ name: 'a.trace', data: Buffer.alloc(64 * 1024, 0x61) }]);
    const [meta] = parseZipDirectory(zip);
    expect(meta!.method).toBe(8);
    await expect(decompressEntry(zip, meta!)).resolves.toHaveLength(64 * 1024);
    await expect(decompressEntry(zip, { ...meta!, uncompressedSize: 1024 })).rejects.toThrow();
  });
});

describe('a ZIP read from a file, by position', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'piwi-zip-file-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let count = 0;
  /** The archive in a file of its own, opened for reading by position. */
  async function onDisk(zip: Buffer) {
    const path = join(dir, `${++count}.zip`);
    writeFileSync(path, zip);
    return openZipFile(path);
  }

  test('reads the directory and every entry as the in-memory reader does', async () => {
    const entries = [
      { name: 'trace.trace', data: Buffer.from('{"type":"context"}\n'.repeat(500)) },
      { name: 'resources/abc.bin', data: randomBytes(70_000) },
      { name: 'empty.txt', data: Buffer.alloc(0) },
    ];
    for (const compress of [false, true]) {
      const zip = compress ? await buildCompressedZip(entries) : buildZip(entries);
      const file = await onDisk(zip);
      try {
        const metas = await readZipDirectory(file);
        expect(metas).toEqual(parseZipDirectory(zip));
        for (const meta of metas) {
          expect((await decompressFileEntry(file, meta)).equals(await decompressEntry(zip, meta))).toBe(true);
        }
      } finally {
        await file.close();
      }
    }
  });

  test('refuses what the in-memory reader refuses', async () => {
    const budget = buildZip([
      { name: 'a.trace', data: Buffer.alloc(600, 0x61) },
      { name: 'b.trace', data: Buffer.alloc(600, 0x62) },
    ]);
    const cases: [Buffer, { maxInflatedBytes?: number }, unknown][] = [
      [sharedBytesZip(3, Buffer.alloc(1024, 0x61)), {}, ZipLimitError],
      [budget, { maxInflatedBytes: 1000 }, ZipLimitError],
      [Buffer.from('definitely not a zip'), {}, /EOCD not found/],
      [buildZip([{ name: 'a.txt', data: Buffer.from('hello world') }]).subarray(0, 20), {}, /EOCD not found/],
    ];
    for (const [zip, options, refusal] of cases) {
      expect(() => parseZipDirectory(zip, options)).toThrow(refusal as never);
      const file = await onDisk(zip);
      await expect(readZipDirectory(file, options)).rejects.toThrow(refusal as never);
      await file.close();
    }
  });

  test('never reads an entry past the file, nor a central directory over 16 MiB', async () => {
    const zip = buildZip([{ name: 'a.txt', data: Buffer.from('AAAA') }]);
    const file = await onDisk(zip);
    const [meta] = await readZipDirectory(file);
    await expect(decompressFileEntry(file, { ...meta!, compressedSize: 0xfffffff0 })).rejects.toThrow(/Truncated/);
    await file.close();

    // An end-of-directory record that says the directory starts at the file's first byte, 17 MiB before it.
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(1, 10);
    const large = await onDisk(Buffer.concat([Buffer.alloc(17 * 1024 * 1024), eocd]));
    await expect(readZipDirectory(large)).rejects.toThrow(/central directory too large/);
    await large.close();
  });
});

describe('the checks both readers make as they read', () => {
  test('refuses an entry over the budget before reading a broken record after it', async () => {
    const zip = buildZip([
      { name: 'a.trace', data: Buffer.alloc(600, 0x61) },
      { name: 'b.trace', data: Buffer.alloc(600, 0x62) },
    ]);
    // Break the second central-directory record's signature.
    const eocd = zip.length - 22;
    const first = zip.readUInt32LE(eocd + 16);
    zip.writeUInt32LE(0, first + 46 + zip.readUInt16LE(first + 28));
    expect(() => parseZipDirectory(zip, { maxInflatedBytes: 500 })).toThrow(ZipLimitError);
    expect(() => parseZipDirectory(zip)).toThrow(/Invalid CD entry signature/);
    const dir = mkdtempSync(join(tmpdir(), 'piwi-zip-order-'));
    try {
      writeFileSync(join(dir, 'a.zip'), zip);
      const file = await openZipFile(join(dir, 'a.zip'));
      await expect(readZipDirectory(file, { maxInflatedBytes: 500 })).rejects.toThrow(ZipLimitError);
      await file.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('never reads more deflated bytes than the size an entry declares allows', async () => {
    // One byte declared, 300 KiB of deflated data claimed for it.
    const zip = await buildCompressedZip([{ name: 'a.trace', data: randomBytes(300 * 1024) }]);
    const [stored] = parseZipDirectory(zip);
    const meta = { ...stored!, method: 8, uncompressedSize: 1 };
    await expect(decompressEntry(zip, meta)).rejects.toThrow(/larger than its declared size allows/);
    const dir = mkdtempSync(join(tmpdir(), 'piwi-zip-bound-'));
    try {
      writeFileSync(join(dir, 'a.zip'), zip);
      const file = await openZipFile(join(dir, 'a.zip'));
      await expect(decompressFileEntry(file, meta)).rejects.toThrow(/larger than its declared size allows/);
      await file.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Incompressible data deflates to a little more than its size, which is allowed.
    const incompressible = randomBytes(200_000);
    const deflated = deflateRawSync(incompressible);
    expect(deflated.length).toBeGreaterThan(incompressible.length);
    const one = buildZip([{ name: 'b.bin', data: incompressible }]);
    const [entry] = parseZipDirectory(one);
    const spliced = Buffer.concat([
      one.subarray(0, entry!.dataStart),
      deflated,
      one.subarray(entry!.dataStart + entry!.compressedSize),
    ]);
    // Rewrite the central directory as a deflated entry of that size.
    const cd = spliced.readUInt32LE(spliced.length - 22 + 16) + (deflated.length - entry!.compressedSize);
    spliced.writeUInt32LE(cd, spliced.length - 22 + 16);
    spliced.writeUInt16LE(8, cd + 10);
    spliced.writeUInt32LE(deflated.length, cd + 20);
    const [rewritten] = parseZipDirectory(spliced);
    expect((await decompressEntry(spliced, rewritten!)).equals(incompressible)).toBe(true);
  });

  test('reads thousands of small entries from a file, each as it is, also at once', async () => {
    const entries = Array.from({ length: 5000 }, (_, i) => ({ name: `screencast/${i}.jpeg`, data: randomBytes(64) }));
    const zip = buildZip(entries);
    const dir = mkdtempSync(join(tmpdir(), 'piwi-zip-ahead-'));
    try {
      writeFileSync(join(dir, 'a.zip'), zip);
      const file = await openZipFile(join(dir, 'a.zip'));
      const metas = await readZipDirectory(file);
      const read = await Promise.all(metas.map((meta) => decompressFileEntry(file, meta)));
      expect(read.map((data) => data.toString('hex'))).toEqual(entries.map((e) => e.data.toString('hex')));
      await file.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ZIP64', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'piwi-zip64-'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  let count = 0;
  async function onDisk(zip: Buffer) {
    const path = join(dir, `${++count}.zip`);
    writeFileSync(path, zip);
    return openZipFile(path);
  }

  /** Both readers refuse the archive with `refusal`, and both import readers with an {@link ArchiveError}. */
  async function refusedByBoth(zip: Buffer, refusal: RegExp | typeof ZipLimitError, options = {}) {
    expect(() => parseZipDirectory(zip, options)).toThrow(refusal);
    expect(() => openArchive(zip)).toThrow(ArchiveError);
    const file = await onDisk(zip);
    try {
      await expect(readZipDirectory(file, options)).rejects.toThrow(refusal);
      await expect(openArchiveFile(file)).rejects.toThrow(ArchiveError);
    } finally {
      await file.close();
    }
  }

  test('reads every entry of an archive of more than 65,535 entries, the last one included', async () => {
    const entries = Array.from({ length: 65_536 }, (_, i) => ({ name: `resources/${i}.txt`, data: Buffer.from('x') }));
    entries.push({ name: 'report.jsonl', data: Buffer.from('{"method":"onEnd"}\n') });
    const zip = await yazlZip(entries);
    expect(zip.readUInt16LE(zip.length - 22 + 10)).toBe(0xffff);

    const metas = parseZipDirectory(zip);
    expect(metas).toHaveLength(65_537);
    expect(metas.at(-1)!.name).toBe('report.jsonl');
    expect((await openArchive(zip).readEntry('report.jsonl'))?.toString()).toBe('{"method":"onEnd"}\n');

    const file = await onDisk(zip);
    try {
      expect(await readZipDirectory(file)).toEqual(metas);
      const archive = await openArchiveFile(file);
      expect(archive.entryNames).toHaveLength(65_537);
      expect((await archive.readEntry('report.jsonl'))?.toString()).toBe('{"method":"onEnd"}\n');
    } finally {
      await file.close();
    }
  });

  test('buildZip writes an archive of more than 65,535 entries that reads back whole', () => {
    const entries = Array.from({ length: 70_000 }, (_, i) => ({ name: `${i}.txt`, data: Buffer.from(String(i)) }));
    const zip = buildZip(entries);
    zip64Offsets(zip);
    const metas = parseZipDirectory(zip);
    expect(metas).toHaveLength(70_000);
    expect(parseZipSync(zip).at(-1)?.data.toString()).toBe('69999');
  });

  test('reads a ZIP64 archive as zip tools write one: ZIP64 records and extra fields', async () => {
    const entries = [
      { name: 'trace.trace', data: Buffer.from('{"type":"context"}\n'.repeat(500)) },
      { name: 'resources/abc.bin', data: randomBytes(70_000) },
      { name: 'empty.txt', data: Buffer.alloc(0) },
    ];
    for (const compress of [false, true]) {
      const zip = await yazlZip(entries, { zip64: true, compress });
      const { directory } = zip64Offsets(zip);
      expect(zip.readUInt32LE(directory + 20)).toBe(0xffffffff); // sizes in the extra field
      expect(zip.readUInt32LE(directory + 42)).toBe(0xffffffff); // local header offset in the extra field

      const parsed = await parseZip(zip);
      expect(parsed.map((entry) => entry.name)).toEqual(entries.map((entry) => entry.name));
      for (const [i, entry] of parsed.entries()) expect(entry.data.equals(entries[i]!.data)).toBe(true);

      const file = await onDisk(zip);
      try {
        const metas = await readZipDirectory(file);
        expect(metas).toEqual(parseZipDirectory(zip));
        for (const [i, meta] of metas.entries()) {
          expect((await decompressFileEntry(file, meta)).equals(entries[i]!.data)).toBe(true);
        }
      } finally {
        await file.close();
      }
    }
  });

  test('reads an archive of exactly 65,535 entries written without ZIP64 records', () => {
    const zip64 = buildZip(Array.from({ length: 65_535 }, (_, i) => ({ name: `${i}.txt`, data: Buffer.from('x') })));
    const { record } = zip64Offsets(zip64);
    // The same archive without its ZIP64 record and locator: its count of 0xFFFF is its real count.
    const zip = Buffer.concat([zip64.subarray(0, record), zip64.subarray(zip64.length - 22)]);
    expect(zip.readUInt16LE(zip.length - 22 + 10)).toBe(0xffff);
    expect(parseZipDirectory(zip)).toHaveLength(65_535);
  });

  test('refuses malformed and truncated ZIP64 records, never reading past them', async () => {
    const zip = await yazlZip([{ name: 'a.txt', data: Buffer.from('hello') }], { zip64: true });
    const { locator, record, directory } = zip64Offsets(zip);
    const broken = (change: (copy: Buffer) => void) => {
      const copy = Buffer.from(zip);
      change(copy);
      return copy;
    };

    await refusedByBoth(
      broken((copy) => copy.writeUInt32LE(0, locator)),
      /ZIP64 end of central directory locator not found/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeBigUInt64LE(BigInt(zip.length), locator + 8)),
      /Invalid ZIP64 end of central directory offset/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeBigUInt64LE(BigInt(locator - 40), locator + 8)),
      /Invalid ZIP64 end of central directory offset/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeBigUInt64LE(2n ** 62n, locator + 8)),
      /Invalid ZIP64 value/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeUInt32LE(0, record)),
      /Invalid ZIP64 end of central directory record/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeBigUInt64LE(1000n, record + 4)),
      /Invalid ZIP64 end of central directory record/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeUInt32LE(1, record + 20)),
      /Multi-disk ZIP archives are not supported/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeBigUInt64LE(BigInt(record), record + 48)),
      /Invalid central directory offset/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeBigUInt64LE(2n ** 60n, record + 40)),
      /Invalid ZIP64 value/,
    );
    await refusedByBoth(
      broken((copy) => {
        copy.writeBigUInt64LE(1000n, record + 24);
        copy.writeBigUInt64LE(1000n, record + 32);
      }),
      /Truncated central directory/,
    );

    // The entry's extra field: its ZIP64 field cut to the uncompressed size alone, then missing.
    const extra = zip64ExtraField(zip, directory);
    await refusedByBoth(
      broken((copy) => copy.writeUInt16LE(8, extra + 2)),
      /Invalid ZIP64 extra field for "a.txt"/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeUInt16LE(0x9999, extra)),
      /Invalid ZIP64 extra field for "a.txt"/,
    );
    await refusedByBoth(
      broken((copy) => copy.writeUInt16LE(0xffff, extra + 2)),
      /Invalid ZIP64 extra field for "a.txt"/,
    );
  });

  test('holds the archive budget against sizes a ZIP64 extra field declares', async () => {
    const zip = await yazlZip([{ name: 'a.trace', data: Buffer.alloc(4096, 0x61) }], { zip64: true, compress: true });
    const { directory } = zip64Offsets(zip);
    const extra = zip64ExtraField(zip, directory);
    zip.writeBigUInt64LE(2n ** 40n, extra + 4); // uncompressed size: 1 TiB
    await refusedByBoth(zip, ZipLimitError);
  });
});
