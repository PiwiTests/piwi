import { describe, test, expect } from 'vitest';
import { openZipBlob, readZipDirectory, readZipEntries } from '../../app/utils/trace-zip';
import { buildBlobReport, buildTraceArchive } from '../utils/blob-report-fixture';
import { yazlZip, zip64ExtraField, zip64Offsets } from '../utils/yazl-zip';

/**
 * The demo imports an archive by slicing the uploaded `File` rather than
 * reading it into memory, so the blob-backed reader has to agree entry for
 * entry with the buffer-backed one the committed demo traces still use.
 */
function toBlob(bytes: Buffer): Blob {
  return new Blob([new Uint8Array(bytes)]);
}

describe('openZipBlob', () => {
  test('lists the same entries as the buffer reader, and reads them identically', async () => {
    const zip = buildBlobReport({
      tests: [{ testId: 't', title: 'checkout works', attempts: [{ status: 'passed', duration: 12 }] }],
    });

    const archive = await openZipBlob(toBlob(zip));
    const viaBuffer = await readZipEntries(new Uint8Array(zip), () => true);

    expect(archive.entryNames.sort()).toEqual(viaBuffer.map((entry) => entry.name).sort());
    expect(archive.entryNames).toContain('report.jsonl');

    for (const entry of viaBuffer) {
      const sliced = await archive.readEntry(entry.name);
      expect(sliced, entry.name).not.toBeNull();
      expect(Array.from(sliced!), entry.name).toEqual(Array.from(entry.data));
    }
  });

  test('reads a trace archive without ever holding it whole', async () => {
    const zip = buildTraceArchive({ title: 'tests/checkout.spec.ts:12:3 › pays' });
    const archive = await openZipBlob(toBlob(zip));

    expect(archive.entryNames.some((name) => name.endsWith('.trace'))).toBe(true);

    const trace = await archive.readEntry('test.trace');
    expect(trace).not.toBeNull();
    expect(new TextDecoder().decode(trace!)).toContain('context-options');
  });

  test('returns null for an entry the archive does not have', async () => {
    const archive = await openZipBlob(toBlob(buildTraceArchive()));
    expect(await archive.readEntry('nope.txt')).toBeNull();
  });

  test('stops inflating an entry once it passes the size its directory declares, and reads none that lies', async () => {
    const declareTen = (zip: Buffer) => {
      const lied = Buffer.from(zip);
      const directory = lied.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      lied.writeUInt32LE(10, directory + 24);
      return lied;
    };
    const deflated = await yazlZip([{ name: 'big.json', data: Buffer.alloc(8 * 1024 * 1024, 'a') }], {
      compress: true,
    });
    expect(deflated.length).toBeLessThan(100_000);
    const archive = await openZipBlob(toBlob(declareTen(deflated)));
    expect(archive.entrySize('big.json')).toBe(10);
    expect(await archive.readEntry('big.json')).toBeNull();
    const stored = await openZipBlob(toBlob(declareTen(await yazlZip([{ name: 'a.txt', data: Buffer.alloc(64) }]))));
    expect(await stored.readEntry('a.txt')).toBeNull();
    const honest = await openZipBlob(toBlob(deflated));
    expect((await honest.readEntry('big.json'))!.byteLength).toBe(8 * 1024 * 1024);
  });

  test('rejects something that is not a ZIP at all', async () => {
    await expect(openZipBlob(new Blob(['not a zip, just some text']))).rejects.toThrow(/EOCD/);
  });

  test('finds the directory when a ZIP comment sits between it and the end', async () => {
    // A trailing comment pushes the EOCD record away from the last 22 bytes,
    // which is exactly what the tail slice has to be sized to survive.
    const zip = buildTraceArchive();
    const withComment = Buffer.concat([zip, Buffer.alloc(0)]);
    const commented = new Uint8Array(withComment);
    // Rewrite the EOCD comment length, then append the comment itself.
    const comment = new TextEncoder().encode('x'.repeat(4096));
    const view = new DataView(commented.buffer, commented.byteOffset, commented.byteLength);
    let eocd = -1;
    for (let i = commented.length - 22; i >= 0; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    expect(eocd).toBeGreaterThan(-1);
    view.setUint16(eocd + 20, comment.length, true);

    const archive = await openZipBlob(new Blob([commented, comment]));
    expect(archive.entryNames).toEqual(readZipDirectory(new Uint8Array(zip)).map((meta) => meta.name));
  });
});

describe('ZIP64 in the demo reader', () => {
  test('reads every entry of an archive of more than 65,535 entries, the last one included', async () => {
    const entries = Array.from({ length: 65_536 }, (_, i) => ({ name: `resources/${i}.txt`, data: Buffer.from('x') }));
    entries.push({ name: 'report.jsonl', data: Buffer.from('{"method":"onEnd"}\n') });
    const zip = await yazlZip(entries);

    const metas = readZipDirectory(new Uint8Array(zip));
    expect(metas).toHaveLength(65_537);
    expect(metas.at(-1)!.name).toBe('report.jsonl');

    const archive = await openZipBlob(toBlob(zip));
    expect(archive.entryNames).toHaveLength(65_537);
    expect(new TextDecoder().decode((await archive.readEntry('report.jsonl'))!)).toBe('{"method":"onEnd"}\n');
  }, 60_000);

  test('reads a ZIP64 archive as zip tools write one, its sizes and offsets in extra fields', async () => {
    const entries = [
      { name: 'test.trace', data: Buffer.from('{"type":"context-options"}\n'.repeat(200)) },
      { name: 'resources/a.bin', data: Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251)) },
    ];
    const zip = await yazlZip(entries, { zip64: true, compress: true });
    const viaBuffer = await readZipEntries(new Uint8Array(zip), () => true);
    expect(viaBuffer.map((entry) => entry.name)).toEqual(entries.map((entry) => entry.name));
    const archive = await openZipBlob(toBlob(zip));
    for (const [i, entry] of entries.entries()) {
      expect(Buffer.from(viaBuffer[i]!.data).equals(entry.data)).toBe(true);
      expect(Buffer.from((await archive.readEntry(entry.name))!).equals(entry.data)).toBe(true);
    }
  });

  test('refuses a malformed ZIP64 record or extra field', async () => {
    const zip = await yazlZip([{ name: 'a.txt', data: Buffer.from('hello') }], { zip64: true });
    const { locator, record, directory } = zip64Offsets(zip);
    const extra = zip64ExtraField(zip, directory);
    const cases: [(copy: Buffer) => void, RegExp][] = [
      [(copy) => copy.writeUInt32LE(0, locator), /ZIP64 end of central directory locator not found/],
      [(copy) => copy.writeUInt32LE(0, record), /Invalid ZIP64 end of central directory record/],
      [(copy) => copy.writeBigUInt64LE(2n ** 60n, record + 40), /Invalid ZIP64 value/],
      [(copy) => copy.writeUInt16LE(8, extra + 2), /Invalid ZIP64 extra field for "a.txt"/],
    ];
    for (const [change, refusal] of cases) {
      const copy = Buffer.from(zip);
      change(copy);
      expect(() => readZipDirectory(new Uint8Array(copy))).toThrow(refusal);
      await expect(openZipBlob(toBlob(copy))).rejects.toThrow(refusal);
    }
  });
});
